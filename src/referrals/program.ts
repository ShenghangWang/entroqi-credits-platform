import {membershipBenefits} from '../checkout/prepaid-reviews.js';
import {safetyPeriod} from './safety.js';
import {setTimeout as delay} from 'node:timers/promises';
import type { Database, DatabaseClient } from '../db/pool.js';
import {balance as usageBalance} from './meter.js';
import { companyApplications, COMPANY_ISSUER } from '../company/registry.js';
import { BadRequestError, ConflictError, ForbiddenError } from '../domain/errors.js';
import { action, finish } from '../pricing/bundle-rules.js';

import {atRegistration,eligibility} from './decisions.js';
import {createMappedWallet} from '../customer/create-wallet.js';
import {policyWrite} from './policy-write.js';
import {logBenefit} from './audit.js';
import { statement } from './payouts.js';
import { firstPaymentOpen } from './installments.js';
import { withdrawalAllowed } from './withdrawals.js';
export type Registration = {subject:string; code:string; source:string|null; joinedAt:number};
type Setting = {scope:string; bps:number; expectedRevision:number; reason:string; reviewed:boolean; idempotencyKey:string};

export async function rate(db:DatabaseClient, scope:string, at=Number.MAX_SAFE_INTEGER) {
  const r=(await db.query<{bps:number;revision:number}>(`select bps,revision from referral_policies
    where scope_key=$1 and effective_ms<=$2 order by revision desc limit 1 for share`,[scope,at])).rows[0];
  return r ?? {bps:scope==='discount'?3000:scope==='member-rate'?2000:0,revision:0};
}

// A zero overrides the default too. A rate alone can never create eligibility.
export async function earnedRate(db:DatabaseClient,code:string,at=Number.MAX_SAFE_INTEGER){
  const own=await rate(db,'member-'+code,at);
  return own.revision?own:rate(db,'member-rate',at);
}

// Financial identity is shared across applications. No staff login is provisioned.
export async function payee(c:DatabaseClient,subject:string){
  await c.query('insert into customer_external_identities(issuer,subject) values($1,$2) on duplicate key update issuer=issuer',[COMPANY_ISSUER,subject]);
  const mapping=(await c.query<{user_id:number|null}>('select user_id from customer_external_identities where issuer=$1 and subject=$2 for update',[COMPANY_ISSUER,subject])).rows[0]!;
  const id=String(mapping.user_id??(await createMappedWallet(c,COMPANY_ISSUER,subject)).user_id);
  if(!(await c.query("select id from users where id=$1 and status='active' for update",[id])).rows.length)throw new ConflictError('账号不可用。');
  return id;
}

export class ReferralProgram {
  constructor(private db:Database,private now=Date.now,private prepaid=false,private published=false) {}

  async settings(){
    const history=(await this.db.query(`select scope_key scope,revision,bps,actor,reason,effective_ms changedAt
      from referral_policies where scope_key<>'members' and scope_key not like 'code-%' order by effective_ms desc,revision desc limit 50`)).rows;
    const memberRate=await rate(this.db,'member-rate');
    const members=(await this.db.query(`select m.code,coalesce(p.bps,$1) bps,coalesce(p.revision,0) revision
      from referral_members m
      left join referral_policies p on p.scope_key=concat('member-',m.code)
      and p.revision=(select max(revision) from referral_policies where scope_key=concat('member-',m.code))
      where m.closed=0 and if(m.personal_revision>0,m.personal_clearance,m.member_clearance) is not null order by m.code`,[memberRate.bps])).rows;
    const requests=await this.db.withTransaction(async c=>{
      const rows=await c.query<{id:string;code:string|null;state:string;payeeId:string}>(`select r.id,cast(r.payee_id as char) payeeId,
        r.amount_minor amountMinor,r.state,r.requested_ms requestedAt,r.resolved_ms resolvedAt,r.actor,r.reference_id reference,
        m.code from commission_requests r
        left join customer_external_identities e on e.user_id=r.payee_id and e.issuer=$1
        left join referral_members m on m.subject=e.subject and m.closed=0
        order by (r.state='requested') desc,r.requested_ms desc limit 100`,[COMPANY_ISSUER]);
      const result=[];
      for (const {code,...r} of rows.rows) {
        const canSettle=r.state==='requested' && !!code && await withdrawalAllowed(c,code) &&
          BigInt((await statement(c,r.payeeId,this.now())).availableMinor)>=0n;
        result.push({...r,canSettle});
      }
      return result;
    });
    return {requests,safety:await safetyPeriod(this.db),memberRate,discount:await rate(this.db,'discount'), members, history,
      entries:(await this.db.query(`select quote_id quoteId,entry_type kind,cast(payee_id as char) payeeId,paid_minor paidMinor,
        commission_bps bps,amount_minor amountMinor,recorded_ms recordedAt from referral_commissions order by recorded_ms desc limit 50`)).rows};
  }

  async update(actor:string,change:Setting){
    const {scope,bps,reason,expectedRevision,idempotencyKey,reviewed}=change;
    if(!/^(discount|member-rate|member-[0-9A-F]{16})$/.test(scope)||!Number.isInteger(bps)||bps<0||bps>9900||
       !Number.isSafeInteger(expectedRevision)||expectedRevision<0||typeof reason!=='string'||reason.trim().length<5||
       reason.length>400||reviewed!==true) throw new BadRequestError('请核对费率、变更原因和利益冲突声明。');
    return policyWrite(this.db,async c=>{
      const prior=await action(c,actor,idempotencyKey,{kind:'referral-policy',change});
      if(prior)return prior;
      if(scope==='member-rate'&&bps===0)throw new BadRequestError('默认佣金比例必须大于零。');
      if(scope.startsWith('member-')&&scope!=='member-rate'){
        const rows=await c.query('select code from referral_members where code=$1 and closed=0 and if(personal_revision>0,personal_clearance,member_clearance) is not null for update',[scope.slice(7)]);
        if(!rows.rows.length)throw new ForbiddenError('仅可为有佣金资格的用户单独设置费率。');
      }
      const revision=expectedRevision+1;
      const current=(await c.query<{revision:number}>('select revision from referral_policies where scope_key=$1 order by revision desc limit 1 for share',[scope])).rows[0];
      if((current?.revision??0)!==expectedRevision)throw new ConflictError('费率已变更，请刷新后核对。');
      await c.query('insert into referral_policies(scope_key,revision,bps,actor,reason,effective_ms) values($1,$2,$3,$4,$5,$6)',[scope,revision,bps,actor,reason.trim(),this.now()]);
      const result={scope,bps,revision};
      await logBenefit(c,actor,'referral.rate',scope,reason,result);
      await finish(c,actor,idempotencyKey,result);
      return result;
    });
  }

  async register(event:Registration){
    const {subject,code,source,joinedAt}=event;
    if(!/^[A-Za-z0-9_-]{1,191}$/.test(subject)||!/^[0-9A-F]{16}$/.test(code)||
       source!==null&&(!/^[0-9A-F]{16}$/.test(source)||source===code)||
       !Number.isSafeInteger(joinedAt)||joinedAt<1||joinedAt>this.now()+60000) throw new BadRequestError('Invalid registration');
    // Signup dispatch and the first profile read may deliver the same event
    // concurrently. Avoid two gap locks on a missing subject. The unique keys
    // choose a winner and a rolled-back duplicate must match all original fields.
    for(let attempt=0;;attempt++){
      try{return await this.recordRegistration(event)}
      catch(error){
        const reason=(error as {code?:string})?.code;
        if(attempt>=3||(reason!=='ER_LOCK_DEADLOCK'&&reason!=='ER_DUP_ENTRY'))throw error;
        await delay(8*(2**attempt));
      }
    }
  }
  private async recordRegistration({subject,code,source,joinedAt}:Registration){
    return this.db.withTransaction(async c=>{
      const existing=(await c.query<{code:string;source_code:string|null;closed:number;joined_ms:string;claimed_ms:string|null}>(`select code,source_code,closed,joined_ms,claimed_ms
        from referral_members where subject=$1`,[subject])).rows[0];
      if(existing){
        if(existing.closed||existing.code!==code||(existing.claimed_ms===null?existing.source_code:null)!==source||Number(existing.joined_ms)!==joinedAt)
          throw new ConflictError('Referral attribution is immutable');
        return;
      }
      const identity=(await c.query<{status:string}>(`select u.status from customer_external_identities e
        join users u on u.id=e.user_id where e.issuer=$1 and e.subject=$2 for share`,[COMPANY_ISSUER,subject])).rows[0];
      if(identity && (identity.status!=='active'||source))throw new ConflictError('Existing identity cannot claim a code');
      let discount=0;
      if(source){
        const owner=(await c.query<{subject:string}>(`select subject from referral_members where code=$1 and closed=0 and joined_ms<=$2 for update`,[source,joinedAt])).rows[0];
        if(!owner||owner.subject===subject)throw new BadRequestError('Invalid referral code');
        if (!this.prepaid) discount=(await rate(c,'discount',joinedAt)).bps;
      }
      const earned=source?await atRegistration(c,source,joinedAt):null;
      await c.query(`insert into referral_members(subject,code,joined_ms,source_code,discount_bps,member_epoch,member_version,member_clearance)
        values($1,$2,$3,$4,$5,$6,$7,$8)`,[subject,code,joinedAt,source,discount,earned?.epoch??0,earned?.version??0,earned?.approval??null]);
    });
  }

  // Only trusted identity can submit a customer's first missing code. Lock the
  // path to reject cycles, including concurrent A -> B and B -> A. Never pay
  // or expose anyone on that path. The quote writer locks the same buyer.
  async claim(subject:string, code:string) {
    if (typeof code!=='string'||!/^[0-9A-F]{16}$/.test(code)) throw new BadRequestError('Invalid invitation');
    return policyWrite(this.db, async c => {
      type Link = { code:string; source_code:string|null; closed:number; detached_ms:string|null };
      const customer=(await c.query<Link>(`select code,source_code,closed,detached_ms
        from referral_members where subject=$1 for update`,[subject])).rows[0];
      if (!customer || customer.closed || customer.detached_ms!==null || customer.code===code ||
          (customer.source_code!==null && customer.source_code!==code)) {
        throw new ConflictError('Invitation unavailable');
      }
      const visited = new Set([customer.code]);
      let next: string|null = code;
      while (next!==null) {
        if (visited.has(next)) throw new ConflictError('Invitation unavailable');
        visited.add(next);
        const inviter: Link|undefined = (await c.query<Link>(`select code,source_code,closed,detached_ms
          from referral_members where code=$1 for share`,[next])).rows[0];
        if (!inviter || (next===code && inviter.closed)) throw new ConflictError('Invitation unavailable');
        if (customer.source_code===code) return;
        next = inviter.source_code;
      }
      if (this.prepaid && !await firstPaymentOpen(c,subject))
        throw new ConflictError('Invitation unavailable after payment');
      // Capture only future benefits. A personal owner decision takes precedence.
      const at=this.now();
      const earned=await atRegistration(c,code,at);
      const discount=this.prepaid?{bps:0}:await rate(c,'discount',at);
      await c.query(`update referral_members set source_code=$1, claimed_ms=$2, discount_bps=$3,
        member_epoch=$4, member_version=$5, member_clearance=$6
        where subject=$7 and source_code is null and detached_ms is null and closed=0`,
        [code,at,discount.bps,earned.epoch,earned.version,earned.approval,subject]);
    });
  }

  async profile(subject:string, includeInvitation=false){
    const owner=(await this.db.query<{code:string;source_code:string|null;active:number}>(`select m.code,m.source_code,
      (m.detached_ms is null and inviter.closed=0) active from referral_members m
      left join referral_members inviter on inviter.code=m.source_code
      where m.subject=$1 and m.closed=0`,[subject])).rows[0];
    if(!owner)throw new ForbiddenError('Account unavailable');
    const usage=await Promise.all(companyApplications.map(a=>usageBalance(this.db,subject,a.application,this.now())));
    const invitation={code:owner.source_code,active:!!owner.active};
    if (this.prepaid) return {...(includeInvitation?{invitation}:{}),usage,code:owner.code,
      ...await membershipBenefits(this.db,subject,this.now(),this.published)};
    const rewards=(await this.db.query<{bps:number}>(`select discount_bps bps from referral_members
      where source_code=$1 and discount_bps>0 and consumed=0 and (reservation is null or
      (reserved_until<=$2 and not exists (select 1 from alipay_subscription_orders o where o.quote_id=reservation and o.status<>'closed')))
      order by coalesce(claimed_ms,joined_ms),subject`,[owner.code,this.now()])).rows;
    const commissionBps=(await eligibility(this.db,subject)).enabled?(await earnedRate(this.db,owner.code)).bps:0;
    const recipient=(await this.db.query<{id:string}>(`select cast(e.user_id as char) id from customer_external_identities e
      join users u on u.id=e.user_id where e.subject=$1 and e.issuer=$2 and u.status='active'`,[subject,COMPANY_ISSUER])).rows[0]?.id;
    const balance=recipient?await statement(this.db,recipient,this.now()):{commissionMinor:'0',heldMinor:'0',availableMinor:'0',reviewMinor:'0',refundMinor:'0',schedule:[],requests:[]};
    const paid=(await this.db.query<{n:string}>(`select count(distinct buyer) n from referral_quotes
      where referrer_code=$1 and sale_state='paid'`,[owner.code])).rows[0]!;
    return {...(includeInvitation?{invitation}:{}),paidInvitees:Number(paid.n),safetyDays:(await safetyPeriod(this.db)).days,usage,code:owner.code,available:rewards.length,nextBps:rewards[0]?.bps??0,discountBps:(await rate(this.db,'discount')).bps,
      commissionBps,...balance};
  }
}
