import { accrue, directInviter, reconcile,customerNumber } from "../referrals/installments.js";
import { statement } from "../referrals/payouts.js";
import { payee as recipient } from "../referrals/program.js";
import { applyFunding } from "./membership-funding.js";
import { COMPANY_ISSUER, companyApplications } from "../company/registry.js";
import { ForbiddenError } from "../domain/errors.js";
import type { Database, DatabaseClient } from "../db/pool.js";
import { BadRequestError, ConflictError } from "../domain/errors.js";
import { requestHash } from "../http/request-hash.js";
import { active, json, type CommercialPrincipal } from "../pricing/commercial-service.js";
import { chinaOffset } from "../pricing/prepaid.js";
import { clearance, eligibility } from "../referrals/decisions.js";
import { policyWrite } from "../referrals/policy-write.js";
import { lockedReview, type Decision, type Offer } from "./prepaid-reviews.js";
import { reviewPrepaidRefund, type Cancellation } from "./prepaid-refund.js";

type QualifiedPayment = {
  id: string; reference: string; paidAt: number; currency: "CNY"; amountMinor: number;
  conflictReview: "clear" | "excluded";
};

async function recordReferral(c: DatabaseClient, who: CommercialPrincipal, quote: Offer, event: QualifiedPayment) {
  const {subject} = who;
  const prior = await c.query(`select buyer from membership_rewards where buyer=$1 for update`,[subject]);
  const direct=await directInviter(c,subject,event.paidAt);
  const payee=event.conflictReview==="clear" ? direct : null;
  const {policy}=quote;
  const day = 86400000;
  const earliestReview = (Math.floor((event.paidAt+chinaOffset)/day) + policy.holdDays + 1)*day - chinaOffset;
  // Keep a tombstone even for a buyer without a qualifying referral. Later
  // attachment, re-subscription and full refund can never recreate a first sale.
  const decision: Decision = { window:null, heldMinor:0, earliestReview, clearance:null };
  if (!prior.rows.length) {
    await c.query(`insert into membership_rewards(buyer,review_id,payee,decision)
      values($1,$2,$3,$4)`,[subject,quote.id,payee??null,decision]);
  } else if(quote.firstPurchase) throw new ConflictError("First purchase already used");
  if(payee && policy.commissionBps && clearance()){
    const member=await eligibility(c,payee);
    // An explicit block prevails. Never derive a reward from a parent or a team.
    if(!member.personalRevision || member.enabled)
      await accrue(c,await recipient(c,payee),quote,earliestReview);
  }
}

// Internal isolated adapter only. No browser, merchant callback or settlement
// route may construct payment evidence from client data.
export class PrepaidLedger {
  constructor(private db: Database, private now = Date.now) {}

  // Return just the current allocation of the one company receipt. Clients
  // retain their original status contract, including for the six-month term.
  access(who: CommercialPrincipal, version: string) {
    return this.db.withTransaction(async c => {
      if (who.issuer !== COMPANY_ISSUER || !companyApplications.some(a=>a.application===who.application))
        throw new ForbiddenError("Company access required");
      const now = this.now();
      const row = (await c.query<{id:string}>(`select r.id from membership_reviews r
        join customer_external_identities e on e.subject=r.subject and e.issuer=$1
        join users u on u.id=e.user_id and u.status='active'
        left join customer_application_memberships m on m.issuer=e.issuer and m.subject=e.subject and m.application=$2
        where r.subject=$3 and r.paid_ms<=$4 and r.starts_ms<=$4 and r.ends_ms>$4 and r.cancelled_ms is null
        and (m.status is null or m.status='active') limit 1 for share`,
        [who.issuer,who.application,who.subject,now])).rows[0];
      if (!row) return null;
      const {quote,proof} = await lockedReview(c,{...who,application:"simulation"},row.id);
      const part = quote.term.lines.find(line=>line.start<=now && now<line.end);
      if (!proof || !part || !quote.applications.includes(who.application)) throw new ForbiddenError("Invalid coverage");
      return {application:who.application, version, basis:"paid" as const, entitled:true, checkoutAvailable:false,
        trial:null, grant:{grantId:row.id,priceVersionId:quote.versionId,periodStart:part.start,periodEnd:part.end,
          terms:{schemaVersion:2 as const, model:"subscription" as const, intervalMonths:1 as const, available:false,
            trial:{enabled:false,days:0},renewal:"manual" as const}}};
    });
  }

  record(who: CommercialPrincipal, event: QualifiedPayment) {
    return policyWrite(this.db, async c => {
      await active(c,who);
      if (who.application !== 'simulation') throw new ForbiddenError('Membership origin required');
      const {row,quote,acceptedAt} = await lockedReview(c,who,event.id);
      if (acceptedAt === null || !Number.isSafeInteger(event.paidAt) || event.paidAt < acceptedAt ||
          event.paidAt > this.now() || event.paidAt >= quote.expiresAt ||
          !/^[A-Za-z0-9_-]{8,160}$/.test(event.reference) || event.currency !== "CNY" ||
          typeof event.reference !== 'string' || event.amountMinor !== (quote.externalMinor??quote.term.totalMinor) || !["clear","excluded"].includes(event.conflictReview))
        throw new BadRequestError("Payment does not match consent");
      if (row.payment_ref !== null) {
        if (row.payment_ref !== event.reference || Number(row.paid_ms) !== event.paidAt) throw new ConflictError("Payment already recorded");
        return {id:quote.id,replay:true};
      }
      if(quote.offsetMinor){
        const number=await customerNumber(c,who.subject);
        const held=(await c.query<{amount_minor:string}>("select amount_minor from membership_offsets where review_id=$1 and payee_id=$2 for update",[quote.id,number??"0"])).rows[0];
        if(!number || !held || Number(held.amount_minor)!==quote.offsetMinor || this.now()>=quote.expiresAt ||
           BigInt((await statement(c,number,this.now())).availableMinor)<0n)throw new ConflictError("Reconfirm balance");
      }
      const overlap = await c.query(`select id from membership_reviews where subject=$1 and paid_ms is not null
        and cancelled_ms is null and starts_ms<$2 and ends_ms>$3 limit 1 for update`,[who.subject,quote.term.end,quote.term.start]);
      if (overlap.rows.length) throw new ConflictError("Coverage changed");
      for (const line of quote.term.lines) {
        if (!line.reward) continue;
        const used = await c.query(`update membership_rewards set used_by=$1 where window_id=$2 and payee=$3
          and used_by is null and reversed_ms is null and starts_ms<=$4 and ends_ms>$4`,
          [quote.id,line.reward,who.subject,line.start]);
        if (used.affectedRows !== 1) throw new ConflictError("Referral month unavailable");
      }
      await c.query("update membership_reviews set payment_ref=$1,paid_ms=$2 where id=$3",[event.reference,event.paidAt,quote.id]);
      await applyFunding(c,who.subject,quote,event.paidAt);
      await recordReferral(c,who,quote,event);
      return {id:quote.id,replay:false};
    });
  }

  // Freeze the affected monthly awards pending resolution, including partial
  // returns. No automatic payout, debit, rescheduling or payment API call.
  cancellation(who: CommercialPrincipal, id: string, reviewId: string, input: Cancellation) {
    return policyWrite(this.db, async c => {
      await active(c,who);
      const {row,quote} = await lockedReview(c,who,id);
      if (row.paid_ms === null || !/^[a-f0-9-]{36}$/.test(reviewId)) throw new ConflictError("Paid review required");
      const at = this.now();
      if (input.requestedAt > at || input.terminatedAt > at || (input.serviceStoppedAt ?? 0) > at)
        throw new BadRequestError("Invalid refund dates");
      const calculation = reviewPrepaidRefund(quote.term,Number(row.paid_ms),input,quote.firstPurchase);
      const result={...calculation,restoreOffsetMinor:0,externalTargetMinor:calculation.targetMinor};
      const evidence = {id,input,result,consent:row.receipt_hash};
      const prior = (await c.query<{evidence:typeof evidence|string}>(`select evidence from membership_refund_reviews
        where id=$1 for update`,[reviewId])).rows[0];
      if (prior) {
        const saved=json(prior.evidence);
        if (saved.id!==id || saved.consent!==row.receipt_hash || requestHash(input)!==requestHash(saved.input)) throw new ConflictError("Review already recorded");
        return saved.result;
      }
      const request = (await c.query<{requested_ms:number}>(
        "select requested_ms from membership_refund_requests where review_id=$1 for share",[id])).rows[0];
      if (request && input.requestedAt > Number(request.requested_ms))
        throw new ConflictError("Preserve the customer's earlier request");
      // The receipt is already locked. Reprocess only against the complete
      // history, including confirmed partial returns from earlier reviews.
      const history = await c.query<{evidence:typeof evidence|string;recorded_ms:number}>(`select evidence,recorded_ms
        from membership_refund_reviews where review_id=$1 for update`,[id]);
      // Order successive reviews of one locked receipt even if the clock repeats.
      // Staff and commission release must agree on the latest amount due.
      let recordedAt=at;
      for (const record of history.rows) {
        recordedAt=Math.max(recordedAt,Number(record.recorded_ms)+1);
        const {input:old,result:previous,consent} = json(record.evidence);
        if (consent !== row.receipt_hash || input.requestedAt > old.requestedAt ||
            input.terminatedAt > old.terminatedAt || input.returnedMinor < old.returnedMinor ||
            (old.serviceStoppedAt !== undefined &&
              (input.serviceStoppedAt === undefined || input.serviceStoppedAt > old.serviceStoppedAt)) ||
            (input.minimumRefundMinor ?? 0) < (old.minimumRefundMinor ?? 0) ||
            (input.extension?.through ?? 0) < (old.extension?.through ?? 0) ||
            (previous.basis === "full" && result.basis !== "full") ||
            (old.cause === "provider" && result.basis === "reviewed_customer"))
          throw new ConflictError("Reconcile the original dates, remedies and prior returns first");
      }
      Object.assign(result,await reconcile(c,quote,result.targetMinor,result.returnedMinor,result.allocations));
      await c.query("insert into membership_refund_reviews(id,review_id,recorded_ms,evidence) values($1,$2,$3,$4)",
        [reviewId,id,recordedAt,evidence]);
      if (row.cancelled_ms === null) await applyFunding(c,who.subject,quote,at,true);
      await c.query("update membership_reviews set cancelled_ms=coalesce(cancelled_ms,$1) where id=$2",[at,id]);
      await c.query("update membership_rewards set reversed_ms=coalesce(reversed_ms,$1) where review_id=$2",[at,id]);
      return result;
    });
  }
}
