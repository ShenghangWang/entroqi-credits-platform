import type { DatabaseClient } from '../db/pool.js';
import { calendarPeriodEnd } from '../pricing/subscription-terms.js';
import { ConflictError } from '../domain/errors.js';
import { allocateDiscount, decode, discountedLineEligible } from '../pricing/bundle-rules.js';
import type { DraftPrice } from '../pricing/catalog.js';
import {safetyPeriod} from './safety.js';
import {clearance,eligibility} from './decisions.js';
import { earnedRate, payee } from './program.js';

type Line = {application:string;priceVersionId:string;amountMinor:string};
type Reward = {subject:string;discount_bps:number};
type Purchase = {buyer:string;earning_clearance:string|null;referrer_code:string|null;safety_days:number;sale_state:string;reward_subject:string|null;payee_id:string|null;commission_bps:number;member_revision:number|null;invite_revision:number|null;invite_source:string|null};

// Called inside acceptance, after locking the company customer and current prices.
// Never accept discount amounts from the product or release an outstanding cashier.
export async function applyReferrals(c:DatabaseClient, subject:string, id:string, at:number, until:number, months:number, lines:Line[],start:number,anchor:number){
  const member=(await c.query<{code:string;source_code:string|null;detached_ms:number|null}>(`select code,source_code,detached_ms
    from referral_members where subject=$1 and closed=0 for update`,[subject])).rows[0];
  if(!member)return;
  const rewards=(await c.query<Reward>(`select subject,discount_bps from referral_members
    where source_code=$1 and discount_bps>0 and consumed=0 and (reservation is null or
      (reserved_until<=$2 and not exists (select 1 from alipay_subscription_orders o where o.quote_id=reservation and o.status<>'closed')))
    order by joined_ms,subject limit $3 for update`,[member.code,at,String(months)])).rows;
  const occupied=(await c.query<{slot_start:number;slot_end:number}>(`select slot_start,slot_end from referral_members
    where source_code=$1 and reservation is not null and slot_end>$2 and (consumed=1 or reserved_until>$3 or
    exists (select 1 from alipay_subscription_orders o where o.quote_id=reservation and o.status<>'closed')) for update`,
    [member.code,start,at])).rows;
  const applied:Reward[]=[],monthlyBps:number[]=[];
  for(let i=0;i<months;i++){
    const end=calendarPeriodEnd(start,1,anchor);
    const item=occupied.some(row=>Number(row.slot_start)<end&&Number(row.slot_end)>start)?undefined:rewards[applied.length];
    monthlyBps.push(item?.discount_bps??0);
    if(item){
      await c.query('update referral_members set reservation=$1,reserved_until=$2,slot_start=$3,slot_end=$4 where subject=$5',[id,until,start,end,item.subject]);
      applied.push(item);
    }
    start=end;
  }
  const reward=applied[0];

  let personalRevision:number|null=null;
  let bps=0,recipient:string|null=null,revision:number|null=null,source:string|null=null,version:number|null=null;
  if(member.source_code&&member.detached_ms===null){
    const direct=(await c.query<{subject:string}>('select subject from referral_members where code=$1 and closed=0 for share',[member.source_code])).rows[0];
    if(direct){
      const policy=await eligibility(c,direct.subject);
      if(policy.enabled){
        bps=(await earnedRate(c,member.source_code,at)).bps;
        if(bps)recipient=await payee(c,direct.subject);
        personalRevision=policy.personalRevision;
        revision=policy.revision;source=policy.source;version=policy.version;
      }
    }
  }
  const directCode=member.detached_ms===null?member.source_code:null;
  if(!reward&&!bps&&!directCode)return;
  const allocation=allocateDiscount(lines,monthlyBps.reduce((a,b)=>a+b,0),months);
  if(reward && allocation.discountMinor==='0')throw new ConflictError('Discount below the minimum currency unit');
  if(reward||bps)for(const line of lines){
    const price=allocation.lines.find(l=>l.application===line.application)!;
    const net=BigInt(price.amountMinor)*(10000n-BigInt(bps))/10000n;
    const draft=(await c.query<{payload:DraftPrice|string}>('select payload from pricing_versions where id=$1 for share',[line.priceVersionId])).rows[0];
    if(!draft||net<=0n||!discountedLineEligible(decode(draft.payload),line.priceVersionId,String(net),at))
      throw new ConflictError('Referral terms need a new cost review');
  }
  await c.query(`insert into referral_quotes(quote_id,buyer,reward_subject,payee_id,commission_bps,reward_count,member_revision,invite_source,invite_revision,referrer_code,safety_days,earning_clearance,personal_revision)
    values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,[id,subject,reward?.subject,recipient,bps,applied.length,revision,source,version,directCode,(await safetyPeriod(c,at)).days,bps?clearance():null,personalRevision]);
  if(!reward)return;
  return {allocation,referral:{monthlyBps,bps:reward.discount_bps,beforeMinor:allocation.subtotalMinor,discountMinor:allocation.discountMinor}};
}

// Only the verified single/aggregate writer calls this, never the generated bundle lines.
export async function postReferrals(c:DatabaseClient, quoteId:string, amount:string, status:'active'|'refunded',paidAt:number,provider:string){
  const row=(await c.query<Purchase>('select * from referral_quotes where quote_id=$1 for update',[quoteId])).rows[0];
  if(!row)return;
  if(row.reward_subject){
    const award=(await c.query<{reservation:string}>('select reservation from referral_members where subject=$1 for update',[row.reward_subject])).rows[0];
    if(award?.reservation!==quoteId)throw new ConflictError('Expired referral reservation needs reconciliation');
    const expected=(await c.query<{n:number}>('select reward_count n from referral_quotes where quote_id=$1',[quoteId])).rows[0]!;
    const locked=await c.query('select subject from referral_members where reservation=$1 for update',[quoteId]);
    if(locked.rows.length!==Number(expected.n))throw new ConflictError('Incomplete reward reservation');
    await c.query('update referral_members set consumed=1 where reservation=$1',[quoteId]);
  }
  if(status==='refunded'){
    await c.query("update referral_quotes set sale_state='refunded' where quote_id=$1",[quoteId]);
  }else {
    if(row.sale_state!=='pending')return;
    if(row.referrer_code){
      const link=await c.query(`select b.subject from referral_members b join referral_members s on s.code=b.source_code
        where b.subject=$1 and s.code=$2 and b.detached_ms is null and b.closed=0 and s.closed=0 for share`,[row.buyer,row.referrer_code]);
      if(!link.rows.length)return;
    }
    // The payment day is excluded. Midnight after N full China calendar days is the earliest release.
    const day=86400000,offset=8*3600000;
    const eligible=(Math.floor((paidAt+offset)/day)+1+row.safety_days)*day-offset;
    await c.query("update referral_quotes set sale_state='paid',eligible_ms=$2,provider=$3 where quote_id=$1",[quoteId,eligible,provider]);
  }
  if(!row.payee_id||!row.commission_bps)return;
  // Ineligible commission never blocks the customer's access. A refund can
  // reverse an earlier accrual even if the relationship is no longer active.
  const account=(await c.query<{status:string}>('select status from users where id=$1 for update',[row.payee_id])).rows[0];
  if(status==='active'){
    if(account?.status!=='active')return;
    // The direct link was checked above. A later personal edit cannot rewrite this quote.
    if(!row.earning_clearance||row.earning_clearance!==clearance()||!row.referrer_code)return;
  }
  const prior=(await c.query<{quote_id:string;entry_type:string;amount_minor:string}>(`select quote_id,entry_type,amount_minor
    from referral_commissions where quote_id=$1 for update`,[quoteId])).rows;
  const accrual=prior.find(p=>p.entry_type==='accrual');
  if(status==='refunded' && (!accrual || accrual.quote_id!==quoteId || prior.length!==1))return;
  if(status==='active' && accrual)return;
  const value=accrual?-BigInt(accrual.amount_minor):BigInt(amount)*BigInt(row.commission_bps)/10000n;
  await c.query(`insert into referral_commissions(quote_id,entry_type,buyer,payee_id,paid_minor,commission_bps,amount_minor,recorded_ms)
    values($1,$2,$3,$4,$5,$6,$7,$8)`,[quoteId,accrual?'reversal':'accrual',row.buyer,row.payee_id,amount,row.commission_bps,String(value),Date.now()]);
  if(accrual)await c.query("update commission_requests set state='void',resolved_ms=$1 where payee_id=$2 and state='requested'",[Date.now(),row.payee_id]);
}
