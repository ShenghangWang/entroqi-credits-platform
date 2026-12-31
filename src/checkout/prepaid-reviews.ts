import { firstPaymentOpen, directInviter,customerNumber,lockRecipient } from "../referrals/installments.js";
import { withdrawalAllowed } from "../referrals/withdrawals.js";
import { statement } from "../referrals/payouts.js";
import { attachFunding, fundingFor } from "./membership-funding.js";
import { publishedMembership } from "../pricing/membership-publication.js";
import { randomUUID } from "node:crypto";
import type { Database, DatabaseClient } from "../db/pool.js";
import { BadRequestError, ConflictError } from "../domain/errors.js";
import { requestHash } from "../http/request-hash.js";
import { active, json, type CommercialPrincipal } from "../pricing/commercial-service.js";
import { membershipDraftKey, previewMembership } from "../pricing/membership-drafts.js";
import { allocateTerm, saleDurations, termRates, type Duration, type RewardWindow } from "../pricing/prepaid.js";
import { policyWrite } from "../referrals/policy-write.js";
import { clearance, eligibility } from "../referrals/decisions.js";
import { safetyPeriod } from "../referrals/safety.js";
import { prepaidNotice } from "./prepaid-notice.js";

type OwnerDraft = { review: ReturnType<typeof previewMembership> };
type Version = { id: string; payload: OwnerDraft | string };
export type ReviewChoice = {action: "review"; months: Duration; useCommission?:true; locale: "zh" | "en"};
export type Consent = {action: "confirm"; id: string; digest: string; agreed: true};
export const refundReasons = ["change", "service", "billing", "other"] as const;
export type RefundRequest = {action:"request_refund"; id:string; reason:typeof refundReasons[number]; confirmed:true};
export type Decision = { window: RewardWindow | null; heldMinor: number; earliestReview: number; clearance: string | null };
type Stored = { subject: string; snapshot: Offer | string; digest: string; accepted_ms: number | null;
  receipt_hash: string | null; payment_ref: string | null; paid_ms: number | null; cancelled_ms: number | null };

const stale = () => new ConflictError("Review the current price, dates and terms again");

async function draft(c: DatabaseClient) {
  const row = (await c.query<Version>(`select v.id,v.payload from pricing_products p
    join pricing_versions v on v.product_code=p.product_code and v.revision=p.revision
    where p.product_code=$1 and p.published_price_id is null for share`, [membershipDraftKey])).rows[0];
  if (!row) throw stale();
  return {review:json(row.payload).review,versionId:row.id,sequence:undefined};
}

async function catalog(c: DatabaseClient, now: number, published:boolean) {
  const {review,versionId,sequence} = published ? await publishedMembership(c,now) : await draft(c);
  const {proposal, fingerprint} = review;
  if (!proposal.prepaid || proposal.validUntil <= now || fingerprint !== previewMembership(proposal, now).fingerprint)
    throw stale();
  const rates = termRates(proposal.scenario.retailPrice, proposal.prepaid);
  const policy = {
    discountBps: proposal.prepaid.discountEnabled ? proposal.comparison.discountBps : 0,
    commissionBps: proposal.prepaid.commissionEnabled ? proposal.comparison.commissionBps : 0,
    holdDays: (await safetyPeriod(c,now)).days,
  };
  return { rates, policy, versionId, review, sequence, validUntil: proposal.validUntil,
    termsVersion: proposal.termsVersion, applications: review.snapshot.lines.map(l => l.application) };
}

export async function paidCoverage(c: DatabaseClient, subject: string, now: number) {
  const row = (await c.query<{snapshot: Offer | string}>(`select snapshot from membership_reviews
    where subject=$1 and paid_ms is not null and cancelled_ms is null and ends_ms>$2
    order by ends_ms desc limit 1 for update`, [subject, now])).rows[0];
  if (!row) return;
  const {end, anchor} = json(row.snapshot).term;
  return { end, anchor };
}

async function offer(c: DatabaseClient, who: CommercialPrincipal, choice: ReviewChoice, now: number,
  id: string, checkAt: number, published:boolean) {
  const { subject } = who;
  if(choice.months!==1 && choice.months!==12)throw new BadRequestError("Invalid membership term");
  const current = await catalog(c,checkAt,published);
  const legacy = await c.query(`select t.grant_id from commercial_subscription_terms t join commercial_grants g
    on g.id=t.grant_id where t.issuer=$1 and t.subject=$2 and g.status='active' and t.period_end>$3 limit 1 for share`,
    [who.issuer, subject, now]);
  if (legacy.rows.length) throw new ConflictError("Review existing product coverage before converting");
  const firstPurchase=await firstPaymentOpen(c,subject);
  const coverage = await paidCoverage(c, subject, now);
  const windows = (await c.query<{decision: Decision | string}>(`select decision from membership_rewards
    where payee=$1 and reversed_ms is null and used_by is null and ends_ms>$2 order by starts_ms limit 13 for update`,
    [subject,now])).rows.map(row => json(row.decision).window!);
  const invited=firstPurchase && !!await directInviter(c,subject,now);
  const term = allocateTerm(current.rates, choice.months, now, windows, coverage, invited ? current.policy.discountBps : 0);
  const account=clearance() && await customerNumber(c,subject);
  const balance=account ? BigInt((await statement(c,account,checkAt)).availableMinor) : 0n;
  const spendableMinor=balance>0n?Number(balance>BigInt(term.totalMinor)?BigInt(term.totalMinor):balance):0;
  if(choice.useCommission && !spendableMinor)throw stale();
  const offsetMinor=choice.useCommission?spendableMinor:0;
  const {policy,applications,versionId,termsVersion,review,sequence} = current;
  if (published) {
    const overlap = await c.query(`select id from benefit_terms where subject=$1 and revoked=0
      and starts<$2 and ends>$3 limit 1 for share`,[subject,term.end,term.start]);
    if (overlap.rows.length) throw new ConflictError("Review existing coverage before buying");
  }
  const funding = sequence===undefined ? null : await fundingFor(c,review,sequence,term);
  // Keep the strict browser contract. The fingerprint binds internal costs,
  // publication sequence, policy revisions and all monthly product allocations.
  const fingerprint = funding ? requestHash(funding) : review.fingerprint;
  const prices = saleDurations.map(months => ({months, unitMinor: current.rates[months], totalMinor: current.rates[months]*months}));
  // Never disclose another member's identifier. Random reward IDs identify
  // reservations for the server. Confirmation re-checks the same allocation.
  const expiresAt = Math.min(current.validUntil, now + 15 * 60000,
    ...windows.filter(w => term.lines.some(l => l.reward === w.id)).map(w => w.end));
  const quote = { id, offeredAt: now, expiresAt, locale: choice.locale, currency: "CNY" as const,
    versionId, termsVersion, fingerprint, applications, prices, policy, term,
    spendableMinor,offsetMinor,externalMinor:term.totalMinor-offsetMinor,firstPurchase, notice: prepaidNotice(term, policy, choice.locale, firstPurchase), checkoutAvailable: false as const };
  return {quote,funding};
}
export type Offer = Awaited<ReturnType<typeof offer>>['quote'];

export async function verifyCurrentOffer(c: DatabaseClient, who: CommercialPrincipal, quote: Offer, now: number, published: boolean) {
  if (quote.expiresAt <= now || quote.offeredAt > now) throw stale();
  const verified = await offer(c, who, {action:"review", months:quote.term.months, locale:quote.locale,...(quote.offsetMinor?{useCommission:true as const}:{})},
    quote.offeredAt, quote.id, now, published);
  if (requestHash(verified.quote) !== requestHash(quote)) throw stale();
}
const binding = ({subject, issuer, application}: CommercialPrincipal) => ({subject, issuer, application});

export async function lockedReview(c: DatabaseClient, who: CommercialPrincipal, id: string) {
  const row = (await c.query<Stored>(`select * from membership_reviews where id=$1 and subject=$2 for update`,
    [id, who.subject])).rows[0];
  if (!row) throw stale();
  const quote = json(row.snapshot);
  const digest = requestHash({ identity: binding(who), quote });
  if (digest !== row.digest || quote.id !== id) throw stale();
  const acceptedAt = row.accepted_ms === null ? null : Number(row.accepted_ms);
  const proof = acceptedAt === null ? null : requestHash({digest, acceptedAt, agreed: true, button: quote.notice.button});
  if (proof !== row.receipt_hash) throw stale();
  return { row, quote, digest, acceptedAt, proof };
}

// A customer sees totals and timing only. Neither the buyer list nor the
// internal approval decision belongs in the profile response.
export async function membershipBenefits(db: Database, subject: string, now: number, published=false) {
  return policyWrite(db, async c => {
    // Checkout takes the account lock before the catalog and referral locks.
    // Billing and the invitation panel load together. Take them in the same order.
    const number=await customerNumber(c,subject);
    // Withdrawal stops new offers. Keep the customer's existing reward history visible.
    const {policy} = await catalog(c,now,published).catch(async error=>{
      if (!published || !(error instanceof ConflictError)) throw error;
      return {policy:{discountBps:0,commissionBps:0,holdDays:(await safetyPeriod(c,now)).days}};
    });
    const member = await eligibility(c,subject);
    const rows = (await c.query<{decision:Decision|string;used_by:string|null}>(`select decision,used_by
      from membership_rewards where payee=$1 and reversed_ms is null order by starts_ms`,[subject])).rows;
    let held = 0n, review = 0n, available = 0;
    let next: RewardWindow | null = null;
    const schedule = new Map<number,bigint>();
    for (const row of rows) {
      const {window,heldMinor,earliestReview} = json(row.decision);
      if (window && !row.used_by && window.end>now) {
        available++;
        next ??= window;
      }
      if (heldMinor && earliestReview>now) {
        held += BigInt(heldMinor);
        schedule.set(earliestReview,(schedule.get(earliestReview) ?? 0n)+BigInt(heldMinor));
      } else review += BigInt(heldMinor);
    }
    const wallet=number ? await statement(c,number,now):null;
    for(const r of wallet?.schedule??[])schedule.set(r.earliestAt,(schedule.get(r.earliestAt)??0n)+BigInt(r.amountMinor));
    const owner=(await c.query<{code:string}>("select code from referral_members where subject=$1 and closed=0 for share",[subject])).rows[0];
    const canWithdraw=!!owner && published && await withdrawalAllowed(c,owner.code);
    const count=owner ? (await c.query<{n:number}>(`select count(distinct r.subject) n from membership_reviews r
      join referral_members m on m.subject=r.subject where m.source_code=$1 and r.paid_ms is not null
      and coalesce(json_unquote(json_extract(r.snapshot,'$.externalMinor')),'1')<>'0'
      and (r.cancelled_ms is null or exists(select 1 from membership_refund_reviews h where h.review_id=r.id
      group by h.review_id having max(cast(json_unquote(json_extract(h.evidence,'$.result.targetMinor')) as unsigned)) <
      cast(json_unquote(json_extract(r.snapshot,'$.term.totalMinor')) as unsigned)))`,[owner.code])).rows[0]!.n:0;
    const canInvite=await firstPaymentOpen(c,subject);
    return { paidInvitees:Number(count), safetyDays:policy.holdDays, available, nextBps:next?.bps ?? 0,
      discountBps:policy.discountBps, commissionBps:clearance() && (!member.personalRevision || member.enabled) ? policy.commissionBps : 0,
      prepaid:{canWithdraw,firstPaymentOpen:canInvite,nextStart:next?.start ?? null,nextEnd:next?.end ?? null},
      commissionMinor:String(held+review+BigInt(wallet?.commissionMinor??0)),
      heldMinor:String(held+review+BigInt(wallet?.heldMinor??0)),reviewMinor:String(review+BigInt(wallet?.reviewMinor??0)),
      refundMinor:wallet?.refundMinor??"0",availableMinor:wallet?.availableMinor??"0",requests:wallet?.requests??[],
      schedule:[...schedule].sort(([a],[b])=>a-b).slice(0,365).map(([earliestAt,value])=>({earliestAt,amountMinor:String(value)})) };
  });
}

export class PrepaidReviews {
  constructor(private db: Database, private now = Date.now, private published=false) {}

  // This read stays available after withdrawal. Never provision a customer or
  // infer payment from a consent record.
  orders(who: CommercialPrincipal, page: number) {
    if (!Number.isSafeInteger(page) || page<1 || page>1000000) throw new BadRequestError("Invalid page");
    return this.db.withTransaction(async c=>{
      await active(c,who);
      const {rows}=await c.query<{id:string; months:string; amountMinor:string; offsetMinor:string; starts:number; ends:number;
        paidAt:number; requestedAt:number|null; stoppedAt:number|null}>(`select r.id,
        json_unquote(json_extract(r.snapshot,'$.term.months')) months,
        json_unquote(json_extract(r.snapshot,'$.term.totalMinor')) amountMinor,
        coalesce(json_unquote(json_extract(r.snapshot,'$.offsetMinor')),'0') offsetMinor,
        r.starts_ms starts,r.ends_ms ends,r.paid_ms paidAt,r.cancelled_ms stoppedAt,q.requested_ms requestedAt
        from membership_reviews r join membership_funding f on f.review_id=r.id
        left join membership_refund_requests q on q.review_id=r.id
        where r.subject=$1 and r.paid_ms is not null and r.receipt_hash is not null and r.payment_ref is not null
        order by r.paid_ms desc,r.id limit 11 offset ${(page-1)*10}`,[who.subject]);
      return {page,more:rows.length>10,orders:rows.slice(0,10).map(row=>({
        id:row.id,months:Number(row.months),amountMinor:Number(row.amountMinor),offsetMinor:Number(row.offsetMinor),
        starts:Number(row.starts),ends:Number(row.ends),paidAt:Number(row.paidAt),
        requestedAt:row.requestedAt===null?null:Number(row.requestedAt),
        stoppedAt:row.stoppedAt===null?null:Number(row.stoppedAt),
      }))};
    });
  }

  requestRefund(who: CommercialPrincipal, request: RefundRequest) {
    if (request.confirmed!==true || !refundReasons.includes(request.reason))
      throw new BadRequestError("Confirm the request");
    return this.db.withTransaction(async c=>{
      await active(c,who);
      const {id,reason}=request;
      const {row,proof}=await lockedReview(c,who,id);
      if (!proof || !row.payment_ref || row.paid_ms===null ||
        !(await c.query("select review_id from membership_funding where review_id=$1 for share",[id])).rows.length)
        throw stale();
      const prior=(await c.query<{requested_ms:number;reason:string}>(
        "select requested_ms,reason from membership_refund_requests where review_id=$1 for update",[id])).rows[0];
      if (prior) {
        if (prior.reason!==reason) throw new ConflictError("Request already received");
        return {id,requestedAt:Number(prior.requested_ms)};
      }
      const requestedAt=this.now();
      if (row.cancelled_ms!==null || requestedAt<Number(row.paid_ms)) throw stale();
      await lockRecipient(c,id);
      await c.query("insert into membership_refund_requests(review_id,requested_ms,reason) values($1,$2,$3)",
        [id,requestedAt,reason]);
      return {id,requestedAt};
    });
  }

  // A refreshed browser may recover its last acknowledgment without accepting
  // another offer, even after the pricing evidence or the previous quote expired.
  lastConfirmation(who: CommercialPrincipal) {
    return this.db.withTransaction(async c => {
      await active(c,who);
      const last = (await c.query<{id:string}>(`select id from membership_reviews
        where subject=$1 and accepted_ms is not null order by accepted_ms desc,id desc limit 1 for share`,
        [who.subject])).rows[0];
      if (!last) return null;
      const {quote,digest,acceptedAt,proof} = await lockedReview(c,who,last.id);
      if (!proof || acceptedAt === null) throw stale();
      return {quote,digest,acceptedAt,proof};
    });
  }

  run(who: CommercialPrincipal, input: ReviewChoice | Consent) {
    return policyWrite(this.db, async c => {
      await active(c, who);
      const now = this.now();
      if (input.action === "review") {
        if (!["zh","en"].includes(input.locale)) throw new BadRequestError("Invalid locale");
        const {quote,funding} = await offer(c,who,input,now,randomUUID(),now,this.published);
        const digest = requestHash({identity: binding(who), quote});
        await c.query(`insert into membership_reviews(id,subject,snapshot,digest,expires_ms,starts_ms,ends_ms)
          values($1,$2,$3,$4,$5,$6,$7)`,[quote.id,who.subject,quote,digest,quote.expiresAt,quote.term.start,quote.term.end]);
        if (funding) await attachFunding(c,quote,funding);
        return { quote, digest, acceptedAt: null, proof: null };
      }
      if (input.action !== "confirm" || input.agreed !== true) throw new BadRequestError("Explicit agreement required");
      const saved = await lockedReview(c,who,input.id);
      const {quote, digest} = saved;
      if (input.digest !== digest) throw stale();
      if (saved.acceptedAt !== null) return { quote, digest, acceptedAt: saved.acceptedAt, proof: saved.proof };
      const pending = await c.query(`select id from membership_reviews where subject=$1 and accepted_ms is not null
        and payment_ref is null and expires_ms>$2 limit 1 for update`,[who.subject, now]);
      if (pending.rows.length) throw stale();
      await verifyCurrentOffer(c, who, quote, now, this.published);
      if(quote.offsetMinor){
        const number=await customerNumber(c,who.subject);
        if(!number)throw stale();
        await c.query("insert into membership_offsets(review_id,payee_id,amount_minor) values($1,$2,$3)",
          [quote.id,number,quote.offsetMinor]);
      }
      const proof = requestHash({digest, acceptedAt: now, agreed: true, button: quote.notice.button});
      await c.query("update membership_reviews set accepted_ms=$1,receipt_hash=$2 where id=$3",[now,proof,input.id]);
      return { quote, digest, acceptedAt: now, proof };
    });
  }
}
