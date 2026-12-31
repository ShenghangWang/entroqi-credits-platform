import {policyWrite} from './policy-write.js';
import {logBenefit} from './audit.js';
import {randomUUID} from 'node:crypto';
import {Decimal} from 'decimal.js';
import type {Database,DatabaseClient} from '../db/pool.js';
import type {PlatformOperator} from '../back-office/operators.js';
import {companyApplications,COMPANY_ISSUER} from '../company/registry.js';
import {BadRequestError,ConflictError,ForbiddenError} from '../domain/errors.js';
import {action,decode,finish} from '../pricing/bundle-rules.js';
import {calendarPeriodEnd} from '../pricing/subscription-terms.js';
import type {QuoteSnapshot} from '../pricing/commercial-service.js';
import type {DraftPrice} from '../pricing/catalog.js';
import {calculateCostScenario} from '../pricing/cost-calculator.js';

export type Limits={monthly:number;shareBps:number;demo:number;storageMiB:number;storageRate:number};
// Revision zero is historical. Publish later defaults as new product revisions.
const defaults:Limits={monthly:100,shareBps:500,demo:0,storageMiB:0,storageRate:0};
type Command={application:string;reason:string;idempotencyKey:string}&(
  {kind:'delegate';admin:string;enabled:boolean;revision:number}|
  {kind:'limits';limits:Limits;revision:number}|
  {kind:'gift';code:string;months:number;revision:number}
);
export const isOwner=(op:PlatformOperator)=>(op.role??'developer')==='developer'&&!op.readOnlyReviewer;
const permission=(application:string,id:string)=>'gift/'+application+'/'+id;
const policy=(application:string)=>'budget/'+application;
const valid=(n:number,max:number)=>Number.isSafeInteger(n)&&n>=0&&n<=max;
async function control<T>(c:DatabaseClient,scope:string,fallback:T,at=Number.MAX_SAFE_INTEGER){
  const r=(await c.query<{payload:T|string;revision:number}>(`select payload,revision from benefit_controls
    where scope_key=$1 and recorded_ms<=$2 order by revision desc limit 1 for share`,[scope,at])).rows[0];
  return {revision:r?.revision??0,value:r?decode<T>(r.payload):fallback};
}
async function canGrant(c:DatabaseClient,op:PlatformOperator,application:string){
  if(op.readOnlyReviewer||!op.applications.includes(application))return false;
  if(isOwner(op))return true;
  return op.role==='admin'&&(await control(c,permission(application,op.id),false)).value===true;
}
export async function giftTerm(c:DatabaseClient,subject:string,application:string,at:number,current=false){
  const row=(await c.query<{starts:number;ends:number;anchor_day:number}>(`select starts,ends,anchor_day from benefit_terms
    where subject=$1 and application=$2 and kind='complimentary' and revoked=0 and ends>$3`+(current?' and starts<=$3':'')+
    ' order by ends desc limit 1 for share',[subject,application,at])).rows[0];
  return row?{periodStart:Number(row.starts),periodEnd:Number(row.ends),anchor:Number(row.anchor_day)}:null;
}

export class Benefits {
  constructor(private db:Database,private now=Date.now){}
  async dashboard(op:PlatformOperator,staff:PlatformOperator[]){
    if(op.readOnlyReviewer||!['developer','admin'].includes(op.role??'developer'))throw new ForbiddenError('无赠送权限。');
    const products=[];
    for(const application of op.applications){
      if(!await canGrant(this.db,op,application))continue;
      const admins=[];
      if(isOwner(op))for(const a of staff){
        if(a.role==='admin'&&!a.readOnlyReviewer&&a.applications.includes(application)){
          const setting=await control(this.db,permission(application,a.id),false);
          admins.push({id:a.id,label:a.displayName??a.id,enabled:setting.value,revision:setting.revision});
        }
      }
      const history=(await this.db.query(`select t.id,m.code,t.months,t.starts,t.ends,t.credits,t.actor,t.reason,t.recorded_ms recordedAt
        from benefit_terms t join referral_members m on m.subject=t.subject where t.kind='complimentary' and t.application=$1
        order by t.recorded_ms desc limit 50`,[application])).rows;
      const changes=isOwner(op)?(await this.db.query(`select scope_key scope,revision,actor,reason,payload,recorded_ms recordedAt
        from benefit_controls where scope_key=$1 or scope_key like $2 order by recorded_ms desc limit 50`,[policy(application),'gift/'+application+'/%'])).rows:[];
      const limits=await control(this.db,policy(application),defaults);
      products.push({application,admins,history,changes,revision:limits.revision,demo:limits.value.demo,...(isOwner(op)?{limits:limits.value}:{})});
    }
    return {owner:isOwner(op),manageCodes:companyApplications.every(a=>op.applications.includes(a.application)),products};
  }
  async change(op:PlatformOperator,staff:PlatformOperator[],input:Command){
    const {application,reason,revision,idempotencyKey}=input;
    if(!op.applications.includes(application)||!companyApplications.some(a=>a.application===application)||op.readOnlyReviewer||
       (!isOwner(op)&&input.kind!=='gift'))throw new ForbiddenError('无此权限。');
    if(!valid(revision,2147483646)||typeof reason!=='string'||reason.trim().length<5||reason.length>400)throw new BadRequestError('请填写操作依据。');
    return policyWrite(this.db,async c=>{
      if(!await canGrant(c,op,application))throw new ForbiddenError('无赠送权限。');
      const replay=await action(c,op.id,idempotencyKey,{feature:'benefits',input});
      if(replay)return replay;
      const now=this.now();
      if(input.kind==='gift'){
        if(!valid(input.months,24)||input.months<1||!/^[0-9A-F]{16}$/.test(input.code))throw new BadRequestError('请核对推荐码与月数。');
        const limits=await control(c,policy(application),defaults);
        if(revision!==limits.revision)throw new ConflictError('赠送预算已更改。');
        const subject=(await c.query<{subject:string}>('select subject from referral_members where code=$1 and closed=0 for update',[input.code])).rows[0]?.subject;
        if(!subject)throw new BadRequestError('找不到有效账号。');
        // Gifts serialize on the member row above. Hold payment and identity
        // rows for reading until the grant commits without taking write rights.
        const customer=(await c.query<{status:string}>('select u.status from customer_external_identities e join users u on u.id=e.user_id where e.issuer=$1 and e.subject=$2 for share',[COMPANY_ISSUER,subject])).rows[0];
        if(customer&&customer.status!=='active')throw new ConflictError('账号不可用。');
        const paid=(await c.query<{period_end:number;calendar_anchor_day:number}>(`select s.period_end,s.calendar_anchor_day from commercial_subscription_terms s
          join commercial_grants g on g.id=s.grant_id where s.application=$1 and s.issuer=$2 and s.subject=$3
          and g.status='active' and s.period_end>$4 order by s.period_end desc limit 1 for share`,[application,COMPANY_ISSUER,subject,now])).rows[0];
        const gift=await giftTerm(c,subject,application,now);
        const funded=(await c.query<{ends:number}>(`select ends from benefit_terms
          where subject=$1 and application=$2 and kind='paid' and revoked=0 and ends>$3
          order by ends desc limit 1 for share`,[subject,application,now])).rows[0];
        const start=Math.max(now,Number(paid?.period_end??0),Number(funded?.ends??0),gift?.periodEnd??0);
        const anchor=gift?.periodEnd===start?gift.anchor:paid&&Number(paid.period_end)===start?Number(paid.calendar_anchor_day):new Date(start).getUTCDate();
        let end=start;
        for(let i=0;i<input.months;i++)end=calendarPeriodEnd(end,1,anchor);
        const pending=await c.query(`select q.id from commercial_quotes q left join commercial_grants g on g.quote_id=q.id
          left join alipay_subscription_orders o on o.quote_id=coalesce(convert(json_unquote(json_extract(q.snapshot,'$.bundleQuoteId')) using ascii) collate ascii_bin,q.id)
          where q.issuer=$1 and q.subject=$2 and q.application=$3 and g.id is null and (q.expires_at>$4 or o.status<>'closed') limit 1 for share`,[COMPANY_ISSUER,subject,application,now]);
        if(pending.rows.length)throw new ConflictError('请先核对待支付订单或等待报价到期。');
        const result={id:randomUUID(),start,end,credits:limits.value.demo};
        await c.query(`insert into benefit_terms(id,subject,application,kind,starts,ends,anchor_day,months,credits,storage_mib,storage_rate,actor,reason,recorded_ms)
          values($1,$2,$3,'complimentary',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
          [result.id,subject,application,start,end,anchor,input.months,limits.value.demo,limits.value.storageMiB,limits.value.storageRate,op.id,reason.trim(),now]);
        await logBenefit(c,op.id,'subscription.gift',result.id,reason,{application,code:input.code,months:input.months,...result});
        await finish(c,op.id,idempotencyKey,result);
        return result;
      }
      let scope:string,value:Limits|boolean;
      if(input.kind==='delegate'){
        if(typeof input.enabled!=='boolean'||!staff.some(a=>a.id===input.admin&&a.role==='admin'&&!a.readOnlyReviewer&&a.applications.includes(application)))throw new ForbiddenError('请选择本产品的管理员。');
        scope=permission(application,input.admin);value=input.enabled;
      }else if(input.kind==='limits'){
        const v=input.limits;
        if(!v||!valid(v.monthly,100000)||!valid(v.demo,100000)||!valid(v.storageMiB,1048576)||!valid(v.storageRate,100000)||!valid(v.shareBps,5000))throw new BadRequestError('预算超出允许范围。');
        scope=policy(application);value=v;
      }else throw new BadRequestError('未知操作。');
      if((await control(c,scope,null)).revision!==revision)throw new ConflictError('设置已更改，请刷新核对。');
      await c.query('insert into benefit_controls(scope_key,revision,actor,reason,payload,recorded_ms) values($1,$2,$3,$4,$5,$6)',[scope,revision+1,op.id,reason.trim(),JSON.stringify(value),now]);
      await logBenefit(c,op.id,'subscription.'+input.kind,input.kind==='delegate'?input.admin:application,reason,{application,value,revision:revision+1});
      const result={revision:revision+1};await finish(c,op.id,idempotencyKey,result);
      return result;
    });
  }
}

// Immutable paid term. A credit budgets at most one fen and cannot be cashed out.
// Freeze the append-only revision while the quote transaction holds its shared lock.
// Two decisions may have the same millisecond timestamp, even in commit order.
export function usageBudget(c:DatabaseClient, application:string) {
  return control(c,policy(application),defaults);
}
export async function usagePolicyRevision(c:DatabaseClient,application:string){
  return (await control(c,policy(application),defaults)).revision;
}

async function acceptedLimits(c:DatabaseClient,q:QuoteSnapshot):Promise<Limits>{
  const revision=q.usagePolicyRevision;
  if(revision===undefined)return (await control(c,policy(q.application),defaults,q.createdAt)).value;
  if(revision===0)return defaults;
  if(!valid(revision,2147483647))throw new ConflictError('Invalid usage policy revision');
  const row=(await c.query<{payload:Limits|string}>(
    'select payload from benefit_controls where scope_key=$1 and revision=$2 for share',
    [policy(q.application),revision])).rows[0];
  if(!row)throw new ConflictError('Accepted usage policy needs reconciliation');
  return decode(row.payload);
}

export async function recordBudget(c:DatabaseClient,q:QuoteSnapshot,id:string,status:string,existing:boolean){
  if(status==='refunded'){await c.query('update benefit_terms set revoked=1 where id=$1',[id]);return}
  if(existing||q.terms.schemaVersion!==2)return;
  const limits=await acceptedLimits(c,q);
  const row=(await c.query<{payload:DraftPrice|string}>('select payload from pricing_versions where id=$1',[q.priceVersionId])).rows[0];
  const commission=(await c.query<{commission_bps:number}>('select commission_bps from referral_quotes where quote_id=$1',[q.bundleQuoteId??q.quoteId])).rows[0];
  const months=q.terms.intervalMonths;
  let credits=0;
  if(row){
    const amount=BigInt(q.amountMinor),net=amount*(10000n-BigInt(commission?.commission_bps??0))/10000n;
    const scenario=decode(row.payload).scenario;
    const costs=calculateCostScenario({...scenario,retailPrice:String(amount/100n)+'.'+String(amount%100n).padStart(2,'0')});
    // Zero forecast volume is a valid draft. Unallocated fixed costs cannot
    // justify any metered allowance and must never block a paid entitlement.
    const fixedCost=new Decimal(scenario.monthlyFixedCost);
    const fixed=fixedCost.isZero()?0n:new Decimal(scenario.salesVolume).isZero()?net:
      BigInt(fixedCost.mul(100).div(scenario.salesVolume).ceil().toFixed());
    const margin=(amount*BigInt(costs.targetMarginBps)+9999n)/10000n;
    const cost=BigInt(costs.costRoundedUp.replace('.',''))+(amount*BigInt(costs.revenueReserveBps)+9999n)/10000n;
    const surplus=net-cost-(fixed>margin?fixed:margin);
    credits=Math.max(0,Math.min(limits.monthly,Number(net*BigInt(limits.shareBps)/10000n/BigInt(months)),Number(surplus/BigInt(months))));
  }
  await c.query(`insert into benefit_terms(id,subject,application,kind,starts,ends,anchor_day,months,credits,storage_mib,storage_rate,recorded_ms)
    values($1,$2,$3,'paid',$4,$5,$6,$7,$8,$9,$10,$11)`,[id,q.subject,q.application,q.periodStart,q.periodEnd,q.calendarAnchorDay,months,credits,limits.storageMiB,limits.storageRate,Date.now()]);
}
