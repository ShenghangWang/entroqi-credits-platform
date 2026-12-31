import type { Database,DatabaseClient } from "../db/pool.js";
import type { Offer } from "../checkout/prepaid-reviews.js";
import { COMPANY_ISSUER } from "../company/registry.js";
import { BadRequestError,ConflictError } from "../domain/errors.js";
import { rateMinor } from "../pricing/prepaid.js";
import { logBenefit } from "./audit.js";
import { clearance } from "./decisions.js";
import { policyWrite } from "./policy-write.js";

const mismatch=()=>new ConflictError("请核对佣金、退款和审核状态。");
export async function firstPaymentOpen(c:DatabaseClient,subject:string) {
  const paid=await c.query(`select buyer from membership_rewards where buyer=$1
    union all select q.subject from commercial_quotes q join commercial_grants g on g.quote_id=q.id
    where q.issuer=$2 and q.subject=$1 limit 1`,[subject,COMPANY_ISSUER]);
  return !paid.rows.length;
}
export async function directInviter(c:DatabaseClient,subject:string,at:number){
  return (await c.query<{subject:string}>(`select p.subject from referral_members b
    join referral_members p on p.code=b.source_code where b.subject=$1 and b.closed=0 and p.closed=0
    and b.detached_ms is null and p.subject<>b.subject and b.joined_ms<=$2
    and (b.claimed_ms is null or b.claimed_ms<=$2) for update`,[subject,at])).rows[0]?.subject;
}
export async function customerNumber(c:DatabaseClient,subject:string){
  return (await c.query<{id:string}>(`select cast(e.user_id as char) id from customer_external_identities e
    join users u on u.id=e.user_id and u.status='active' where issuer=$1 and subject=$2 for share`,
    [COMPANY_ISSUER,subject])).rows[0]?.id;
}
// Cumulative integer allocation assigns every fen exactly once across the term.
export function share(part:number,whole:number,amount:number){
  if(![part,whole,amount].every(v=>Number.isSafeInteger(v)&&v>=0)||!whole||amount>whole||part>whole)
    throw mismatch();
  return Number(BigInt(part)*BigInt(amount)/BigInt(whole));
}
export function installments(quote:Pick<Offer,"term"|"policy"|"offsetMinor">,holdUntil:number){
  const {term,policy,offsetMinor}=quote;
  let prior=0;
  return term.lines.map((line,i)=>{
    const used=share(prior+line.paidMinor,term.totalMinor,offsetMinor)-share(prior,term.totalMinor,offsetMinor);
    prior+=line.paidMinor;
    const base=line.paidMinor-used;
    return {month:i+1,base,bps:policy.commissionBps,amount:rateMinor(base,policy.commissionBps),
      earliest:Math.max(line.end,holdUntil)};
  });
}
export async function accrue(c:DatabaseClient,payee:string,quote:Offer,holdUntil:number){
  const approval=clearance();
  if(!approval)throw mismatch();
  for(const row of installments(quote,holdUntil)){
    if(!row.amount)continue;
    await c.query(`insert into membership_commissions(review_id,installment,payee_id,base_minor,bps,amount_minor,
      remaining_minor,eligible_ms,clearance) values($1,$2,$3,$4,$5,$6,$6,$7,$8)`,
      [quote.id,row.month,payee,row.base,row.bps,row.amount,row.earliest,approval]);
  }
}
export async function lockRecipient(c:DatabaseClient,id:string){
  const row=(await c.query<{id:string}>(`select cast(payee_id as char) id from membership_commissions
    where review_id=$1 limit 1 for update`,[id])).rows[0];
  if(row)await c.query("select id from users where id=$1 for update",[row.id]);
}
export async function reconcile(c:DatabaseClient,quote:Offer,refund:number,returned:number,used:{usedPaidMinor:number}[]){
  await lockRecipient(c,quote.id);
  const {totalMinor}=quote.term;
  const offset=quote.offsetMinor??0;
  if(returned>totalMinor-offset)throw mismatch();
  // Never convert a refunded on-site offset to an external cash payment.
  const restored=offset-share(totalMinor-refund,totalMinor,offset);
  if(offset)await c.query("update membership_offsets set restored_minor=$1 where review_id=$2",[restored,quote.id]);
  const externalTargetMinor=refund-restored;
  let retained=totalMinor-offset-Math.max(externalTargetMinor,returned);
  const rows=await c.query<{installment:number;base_minor:number;bps:number;remaining_minor:number}>(
    "select * from membership_commissions where review_id=$1 order by installment for update",[quote.id]);
  for(const row of rows.rows){
    const i=row.installment-1,base=Number(row.base_minor);
    const earned=Math.min(retained,share(used[i]!.usedPaidMinor,quote.term.lines[i]!.paidMinor,base));
    retained-=earned;
    const remainder=Math.min(Number(row.remaining_minor),rateMinor(earned,row.bps));
    // No adjustment increases an award. An outstanding return keeps every affected entry frozen.
    await c.query(`update membership_commissions set remaining_minor=$1,cleared_ms=null,evidence_ref=null,actor=null
      where review_id=$2 and installment=$3`,[remainder,quote.id,row.installment]);
  }
  return {restoreOffsetMinor:restored,externalTargetMinor,dueMinor:Math.max(0,externalTargetMinor-returned),
    previouslyReturnedAboveTarget:returned>externalTargetMinor};
}

const pending=` from membership_commissions m join membership_reviews r on r.id=m.review_id
  left join membership_refund_requests x on x.review_id=r.id `;
// Cancellation ends access immediately. Keep any retained award on refund
// hold until the latest review confirms the external amount due is zero.
// Use the same predicate in the owner's queue, customer's balance and approval.
export const frozen=`(case when r.cancelled_ms is null then x.review_id is not null
  else coalesce((select json_unquote(json_extract(h.evidence,'$.result.dueMinor'))
    from membership_refund_reviews h where h.review_id=r.id
    order by h.recorded_ms desc,h.id desc limit 1),'pending')<>'0' end)`;
export class InstallmentReview {
  constructor(private db:Database,private now=Date.now){}
  async list(){
    const now=this.now();
    const rows=await this.db.query(`select m.review_id id,m.installment month,cast(m.payee_id as char) payeeId,
      cast(m.remaining_minor as char) amountMinor,m.eligible_ms eligibleAt,`+frozen+` frozen
      `+pending+` where m.cleared_ms is null and m.remaining_minor>0
      order by frozen,m.eligible_ms,m.review_id,m.installment limit 100`);
    return {rows:rows.rows,now,reviewed:!!clearance()};
  }
  approve(actor:string,input:{id:string;month:number;amountMinor:string;reference:string;confirmed:true}){
    if(input.confirmed!==true||!clearance()||!/^[A-Za-z0-9_-]{6,96}$/.test(input.reference))
      throw new BadRequestError("请确认服务完成、冲突排除及退款结案凭证。");
    return policyWrite(this.db,async c=>{
      await c.query("select id from membership_reviews where id=$1 for update",[input.id]);
      await lockRecipient(c,input.id);
      const row=(await c.query<{payee_id:string;remaining_minor:string;eligible_ms:number;cleared_ms:number|null;
          frozen:number;clearance:string}>(`select m.*,`+frozen+` frozen `+
          pending+` where m.review_id=$1 and m.installment=$2 for update`,[input.id,input.month])).rows[0];
      if(!row||row.clearance!==clearance()||row.frozen||row.cleared_ms!==null||Number(row.eligible_ms)>this.now()||
          String(row.remaining_minor)!==input.amountMinor||BigInt(input.amountMinor)<=0n)throw mismatch();
      await c.query(`update membership_commissions set cleared_ms=$1,actor=$2,evidence_ref=$3
        where review_id=$4 and installment=$5`,[this.now(),actor,input.reference,input.id,input.month]);
      await logBenefit(c,actor,"commission.installment",input.id,"Refund and conflict review completed",input);
      return {id:input.id,month:input.month};
    });
  }
}
