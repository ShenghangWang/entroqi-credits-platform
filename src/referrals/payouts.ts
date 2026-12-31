import type {Database,DatabaseClient} from '../db/pool.js';
import {BadRequestError,ConflictError,ForbiddenError} from '../domain/errors.js';
import { requireWithdrawal } from "./withdrawals.js";
import { frozen } from "./installments.js";
import {logBenefit} from './audit.js';
import {COMPANY_ISSUER} from '../company/registry.js';


// Requests and refund writers serialize on the payee. Staff clearing holds
// the payee stable against those writers and locks the specific request below.
async function lockPayee(c:DatabaseClient,payee:string,operation:'request'|'clear'){
  const lock=operation==='request'?'for update':'for share';
  if(!(await c.query(`select id from users where id=$1 and status='active' `+lock,[payee])).rows.length)
    throw new ForbiddenError('Payee unavailable');
}
export async function statement(c:DatabaseClient,payee:string,now:number){
  const rows=(await c.query<{held:string;release_day:string|null;total:string}>(`select
    case when q.sale_state<>'paid' then 'refund'
      when q.eligible_ms>$2 then 'scheduled'
      when q.final_ms is null or q.final_ms<q.eligible_ms or q.final_reference is null then 'review'
      else 'available' end held,
    if(q.sale_state='paid' and q.eligible_ms>$2,q.eligible_ms,null) release_day,sum(s.amount_minor) total
    from referral_commissions s join referral_quotes q on q.quote_id=s.quote_id where s.payee_id=$1
    group by held,release_day order by release_day`,[payee,now])).rows;
  const paid=(await c.query<{committed:string}>(`select coalesce(sum(amount_minor),0) committed from commission_requests
    where payee_id=$1 and state<>'void'`,[payee])).rows[0]!;
  let net=0n,held=0n,review=0n,refund=0n;
  const schedule:{earliestAt:number;amountMinor:string}[]=[];
  for(const row of rows){
    const amount=BigInt(row.total);
    net+=amount;
    if(row.held==='available'||!amount)continue;
    held+=amount;
    if(row.held==='scheduled')schedule.push({earliestAt:Number(row.release_day),amountMinor:String(amount)});
    else if(row.held==='refund')refund+=amount;
    else review+=amount;
  }
  const requests=(await c.query<{id:string;state:string;amountMinor:string;requestedAt:number;resolvedAt:number|null}>(`select id,state,amount_minor amountMinor,requested_ms requestedAt,resolved_ms resolvedAt
    from commission_requests where payee_id=$1 order by requested_ms desc limit 25`,[payee])).rows.map(r=>({...r,amountMinor:String(r.amountMinor),
      requestedAt:Number(r.requestedAt),resolvedAt:r.resolvedAt===null?null:Number(r.resolvedAt)}));
  const installments=await c.query<{total:string;state:string;day:number}>(`select sum(m.remaining_minor) total,
    case when `+frozen+` then 'refund' when m.eligible_ms>$2 then 'scheduled'
      when m.cleared_ms is null then 'review' else 'available' end state,
    if(m.eligible_ms>$2,m.eligible_ms,null) day
    from membership_commissions m join membership_reviews r on r.id=m.review_id
    left join membership_refund_requests x on x.review_id=m.review_id
    where m.payee_id=$1 and m.remaining_minor>0 group by state,day`,[payee,now]);
  for(const r of installments.rows){
    const n=BigInt(r.total);
    net+=n;
    if(r.state==="available")continue;
    held+=n;
    if(r.state==="scheduled")schedule.push({earliestAt:Number(r.day),amountMinor:String(n)});
    else if(r.state==="refund")refund+=n;
    else review+=n;
  }
  const offsets=(await c.query<{spent:string}>(`select coalesce(sum(o.amount_minor-o.restored_minor),0) spent
    from membership_offsets o join membership_reviews r on r.id=o.review_id
    where o.payee_id=$1 and (r.paid_ms is not null or r.expires_ms>$2)`,[payee,now])).rows[0]!;
  const available=net-held-BigInt(paid.committed)-BigInt(offsets.spent);
  schedule.sort((a,b)=>a.earliestAt-b.earliestAt);
  return {commissionMinor:String(net),heldMinor:String(held),reviewMinor:String(review),refundMinor:String(refund),schedule,availableMinor:String(available),requests};
}
export class Payouts {
  constructor(private db:Database,private now=Date.now){}
  async request(subject:string,id:string){
    if(!/^[a-f0-9-]{36}$/.test(id))throw new BadRequestError('Invalid request ID');
    return this.db.withTransaction(async c=>{
      const payee=(await c.query<{id:string}>(`select cast(e.user_id as char) id from customer_external_identities e
        join referral_members m on m.subject=e.subject where e.subject=$1 and issuer=$2 and m.closed=0 for update`,[subject,COMPANY_ISSUER])).rows[0];
      if(!payee?.id)throw new ForbiddenError('Payee unavailable');
      await lockPayee(c,payee.id,'request');
      const prior=(await c.query('select id from commission_requests where payee_id=$1 and id=$2 for update',[payee.id,id])).rows;
      if(prior.length)return;
      await requireWithdrawal(c,payee.id);
      const now=this.now(), balance=await statement(c,payee.id,now);
      if(BigInt(balance.availableMinor)<=0n||balance.requests.some(r=>r.state==='requested'))throw new ConflictError('No new settlement available');
      await c.query(`insert into commission_requests(id,payee_id,amount_minor,requested_ms,state) values($1,$2,$3,$4,'requested')`,[id,payee.id,balance.availableMinor,now]);
    });
  }
  async clear(actor:string,input:{id:string;payeeId:string;amountMinor:string;reference:string;confirmed:boolean}){
    if(input.confirmed!==true||!/^[a-zA-Z0-9_-]{6,96}$/.test(input.reference))throw new BadRequestError('请确认外部转账凭证。');
    return this.db.withTransaction(async c=>{
      await lockPayee(c,input.payeeId,'clear');
      const r=(await c.query('select * from commission_requests where id=$1 and payee_id=$2 for update',[input.id,input.payeeId])).rows[0];
      if(!r||String(r.amount_minor)!==input.amountMinor||r.state==='void')throw new ConflictError('结算申请已变更，请重新核对。');
      if(r.state==='paid'){
        if(r.reference_id!==input.reference||actor!==r.actor)throw new ConflictError('已登记其他付款凭证。');
        return {id:input.id};
      }
      await requireWithdrawal(c,input.payeeId);
      if(BigInt((await statement(c,input.payeeId,this.now())).availableMinor)<0n)throw new ConflictError('退款后需重新核对。');
      if((await c.query('select id from commission_requests where reference_id=$1 for update',[input.reference])).rows.length)throw new ConflictError('凭证已登记。');
      await c.query(`update commission_requests set state='paid',actor=$1,reference_id=$2,resolved_ms=$3 where id=$4`,[actor,input.reference,this.now(),input.id]);
      await logBenefit(c,actor,'commission.cleared',input.id,'External transfer confirmed',{payee:input.payeeId,amountMinor:input.amountMinor});
      return {id:input.id};
    });
  }
}
