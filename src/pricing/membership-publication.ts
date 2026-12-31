import { clearance } from "../referrals/decisions.js";
import { COMPANY_ISSUER } from "../company/registry.js";
import { randomUUID } from "node:crypto";
import type { Database, DatabaseClient } from "../db/pool.js";
import { BadRequestError, ConflictError } from "../domain/errors.js";
import { requestHash } from "../http/request-hash.js";
import { policyWrite } from "../referrals/policy-write.js";
import { action, decode, finish } from "./bundle-rules.js";
import { membershipDraftKey, previewMembership } from "./membership-drafts.js";

// This counter covers publication decisions, including withdrawals. Neither
// this key nor the draft key is in the application:product sales namespace.
export const publicationKey = "company-membership-publication";
type Review = ReturnType<typeof previewMembership>;
type Version = {id:string; revision:number; payload:string | {review:Review}};
type Pointer = {revision:number; published_price_id:string|null};
export interface PublicationDecision {
  decision:"publish"|"withdraw";
  expectedSequence:number;
  versionId:string;
  fingerprint:string;
  reason:string;
  confirmed:true;
  idempotencyKey:string;
}
const stale = () => new ConflictError("会员方案已变更或不可用，请重新载入并核对。");
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;

async function pointer(c:DatabaseClient, write=false) {
  const head = (await c.query<Pointer>(
    "select revision,published_price_id from pricing_products where product_code=$1 for "+(write?"update":"share"),
    [publicationKey])).rows[0];
  const sequence = Number(head?.revision ?? 0);
  if (!Number.isSafeInteger(sequence) || sequence < 0) throw stale();
  return {sequence, id:head?.published_price_id ?? null};
}

async function version(c:DatabaseClient, id:string) {
  const row = (await c.query<Version>(
    "select id,revision,payload from pricing_versions where product_code=$1 and id=$2 for share",
    [membershipDraftKey,id])).rows[0];
  if (!row) throw stale();
  const {review} = decode<{review:Review}>(row.payload);
  if (review.snapshot.revision !== Number(row.revision)) throw stale();
  return {versionId:id, revision:Number(row.revision), review};
}

function blocker(review:Review, now:number) {
  const {proposal} = review;
  if (!proposal.prepaid || Object.hasOwn(proposal.prepaid,"quarterly")) return "请先保存新的月付和年付方案。";
  if (proposal.validUntil <= now) return "成本依据已过期，请更新后再审核。";
  if (proposal.prepaid.commissionEnabled && !clearance()) return "逐月佣金（含站内抵扣）须先通过合规审核。";
  const recomputed = previewMembership(proposal,now);
  if (requestHash({review}) !== requestHash({review:recomputed})) return "测算依据已变化，请重新测算。";
  if (!recomputed.passesFloor) return "月付方案未达到成本要求。";
  const failed = recomputed.schedule!.filter(row => !row.coversTarget);
  return failed.length ? failed.map(row=>row.months).join("、")+" 个月方案首月贡献未达标。" : null;
}

const summary = ({versionId,revision,review}:Awaited<ReturnType<typeof version>>) => ({
  versionId, revision, fingerprint:review.fingerprint, termsVersion:review.proposal.termsVersion,
  validUntil:review.proposal.validUntil, discountBps:review.proposal.prepaid?.discountEnabled ? review.proposal.comparison.discountBps : 0,
  commissionBps:review.proposal.prepaid?.commissionEnabled ? review.proposal.comparison.commissionBps : 0,
  totals:review.schedule?.map(({months,totalMinor})=>({months,totalMinor})) ?? [],
});

export async function publishedMembership(c:DatabaseClient, now:number) {
  const {sequence,id} = await pointer(c);
  if (!id) throw stale();
  const item = await version(c,id);
  if (blocker(item.review, now)) throw stale();
  return {...item, sequence};
}

const funded = `from membership_reviews r join membership_funding f on r.id=f.review_id
  join customer_external_identities e on e.issuer=$1 and e.subject=r.subject
  left join membership_refund_requests q on q.review_id=r.id
  where r.paid_ms is not null and r.payment_ref is not null and r.receipt_hash is not null`;
const hasReview = "exists(select 1 from membership_refund_reviews h where h.review_id=r.id)";
const active = "r.cancelled_ms is null and r.starts_ms <= $2 and r.ends_ms > $2";
// The limited staff principal on earlier databases cannot read the migration
// ledger. MySQL exposes only tables visible to this connection. An absent
// table or grant must close publication without breaking draft review.
async function available(c:DatabaseClient) {
  const visible = await c.query(`select table_name from information_schema.tables
    where table_schema=database() and table_name in
    ('schema_migrations','membership_funding','membership_reviews','membership_refund_reviews','membership_refund_requests','membership_commissions','membership_offsets')`);
  if (visible.rows.length !== 7) return false;
  return (await c.query(`select name from schema_migrations
    where name in ('000023_membership_funding','000024_membership_refund_requests','000025_membership_commissions')`)).rows.length === 3;
}
const states = {
  all: "1=1",
  active,
  scheduled: "r.cancelled_ms is null and r.starts_ms > $2",
  expired: "r.cancelled_ms is null and r.ends_ms <= $2",
  stopped: "r.cancelled_ms is not null",
  reviewed: hasReview,
  pending: "q.review_id is not null and not " + hasReview,
};
export type ReceiptFilter = { search?: string; state?: keyof typeof states };

export class MembershipPublication {
  constructor(private db:Database, private now=Date.now) {}

  // Company-wide figures are distinct from the legacy product and wallet reports.
  summary() {
    return this.db.withTransaction(async c => {
      if (!await available(c)) return {available:false};
      const asOf = this.now();
      const midnight = Math.floor((asOf + 28800000) / 86400000) * 86400000 - 28800000;
      const [row] = (await c.query(`select
        count(distinct case when ${active} then r.subject end) activeCustomers,
        count(case when r.paid_ms >= $3 and r.paid_ms <= $2 then 1 end) todayOrders,
        cast(coalesce(sum(case when r.paid_ms >= $3 and r.paid_ms <= $2 then
          cast(json_unquote(coalesce(json_extract(r.snapshot,'$.externalMinor'),json_extract(r.snapshot,'$.term.totalMinor'))) as decimal(38,0)) end),0) as char) grossMinor,
        count(case when ${hasReview} then 1 end) reviewedOrders,
        count(case when ${states.pending} then 1 end) pendingRequests
        ${funded}`, [COMPANY_ISSUER, asOf, midnight])).rows;
      return {available:true, asOf, ...row};
    });
  }

  receipts(page:number, {search = "", state = "all"}:ReceiptFilter = {}) {
    if (!Number.isSafeInteger(page) || page<1 || page>1_000_000) throw new BadRequestError("请核对页码。");
    if (!Object.hasOwn(states,state)) throw new BadRequestError("请核对订单状态。");
    const byId = uuid.test(search);
    if (search && !byId && !/^[1-9][0-9]{0,19}$/.test(search))
      throw new BadRequestError("请输入完整的订单号或数字客户编号。");
    return this.db.withTransaction(async c=>{
      if (!await available(c)) return {available:false};
      const asOf = this.now();
      const values = [COMPANY_ISSUER, asOf, search];
      // Compare exact decimal identifiers as strings. Never coerce large IDs to doubles.
      const match = !search ? "" : byId ? " and r.id=$3" : " and cast(e.user_id as char)=$3";
      const from = funded + " and " + states[state] + match;
      const sort = state==="pending" ? "q.requested_ms,r.id" : "r.paid_ms desc,r.id";
      const rows = await c.query<{id:string; refundReview:number}>(`select r.id,cast(e.user_id as char) customerId,
        r.starts_ms starts,r.ends_ms ends,r.paid_ms paidAt,r.cancelled_ms cancelledAt,
        json_unquote(json_extract(r.snapshot,'$.term.months')) months,
        json_unquote(json_extract(r.snapshot,'$.term.totalMinor')) amountMinor,
        coalesce(json_unquote(json_extract(r.snapshot,'$.offsetMinor')),'0') offsetMinor,
        json_unquote(coalesce(json_extract(r.snapshot,'$.externalMinor'),json_extract(r.snapshot,'$.term.totalMinor'))) externalMinor,
        json_unquote(json_extract(r.snapshot,'$.termsVersion')) termsVersion,
        ${hasReview} as refundReview,q.requested_ms requestedAt,q.reason requestReason
        ${from} order by ${sort} limit 20 offset ${(page-1)*20}`,values);
      const total=await c.query<{n:number}>("select count(*) n "+from,values);
      // Keep each decision separate. Never sum repeated reviews or return raw evidence.
      const ids = rows.rows.filter(r => r.refundReview).map(r => r.id);
      const reviews = ids.length ? (await c.query<{reviewId:string}>(`select review_id reviewId,
        recorded_ms recordedAt, json_unquote(json_extract(evidence,'$.result.basis')) basis,
        json_unquote(json_extract(evidence,'$.input.requestedAt')) requestedAt,
        json_unquote(json_extract(evidence,'$.input.terminatedAt')) terminatedAt,
        json_unquote(json_extract(evidence,'$.result.targetMinor')) targetMinor,
        coalesce(json_unquote(json_extract(evidence,'$.result.restoreOffsetMinor')),'0') restoreOffsetMinor,
        json_unquote(json_extract(evidence,'$.result.returnedMinor')) returnedMinor,
        json_unquote(json_extract(evidence,'$.result.dueMinor')) dueMinor
        from membership_refund_reviews where review_id in (${ids.map((_,i) => "$"+(i+1)).join(",")})
        order by recorded_ms desc,id`,ids)).rows : [];
      return {available:true,rows:rows.rows.map(r=>({...r,reviews:reviews.filter(h=>h.reviewId===r.id)})),
        total:Number(total.rows[0]!.n),page,asOf};
    });
  }

  status() {
    return this.db.withTransaction(async c => {
      const {sequence,id} = await pointer(c);
      const active = id ? await version(c,id) : null;
      const latest = (await c.query<{id:string}>(`select v.id from pricing_products p
        join pricing_versions v on v.product_code=p.product_code and v.revision=p.revision
        where p.product_code=$1 for share`,[membershipDraftKey])).rows[0];
      const candidate = latest ? await version(c,latest.id) : null;
      const now = this.now();
      return {sequence, schemaReady:await available(c), active:active && {...summary(active),blocked:blocker(active.review,now)},
        candidate:candidate && {...summary(candidate),blocked:blocker(candidate.review,now)}};
    });
  }

  decide(actor:string, input:PublicationDecision) {
    if (!input || Object.keys(input).sort().join(",") !==
        "confirmed,decision,expectedSequence,fingerprint,idempotencyKey,reason,versionId" ||
        !["publish","withdraw"].includes(input.decision) || input.confirmed !== true ||
        !Number.isSafeInteger(input.expectedSequence) || input.expectedSequence < 0 ||
        typeof input.reason !== "string" || input.reason.trim().length < 5 || input.reason.length > 300 ||
        typeof input.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(input.fingerprint) ||
        typeof input.idempotencyKey !== "string" || !uuid.test(input.idempotencyKey) ||
        typeof input.versionId !== "string" || !uuid.test(input.versionId)) {
      throw new BadRequestError("请核对修订、原因和确认选项。");
    }
    return policyWrite(this.db, async c => {
      const replay = await action(c,actor,input.idempotencyKey,{kind:"membership-publication",input});
      if (replay) return replay;
      await c.query(`insert into pricing_products(product_code,billing_type) values($1,'subscription')
        on duplicate key update product_code=product_code`, [publicationKey]);
      const head = await pointer(c,true);
      const sequence = head.sequence + 1;
      if (head.sequence !== input.expectedSequence || !Number.isSafeInteger(sequence)) throw stale();
      const publish = input.decision === "publish";
      if (publish ? head.id === input.versionId : head.id !== input.versionId) throw stale();
      const item = await version(c,input.versionId);
      if (item.review.fingerprint !== input.fingerprint) throw stale();
      if (publish) {
        if (!await available(c)) throw new ConflictError("全站会员账务数据表尚未就绪。");
        const draft = (await c.query<Pointer>(
          "select revision,published_price_id from pricing_products where product_code=$1 for update",
          [membershipDraftKey])).rows[0];
        if (!draft || draft.published_price_id !== null || Number(draft.revision) !== item.revision) throw stale();
        const reason = blocker(item.review,this.now());
        if (reason) throw new ConflictError(reason);
      }
      const before = head.id ? summary(await version(c,head.id)) : null;
      const after = publish ? summary(item) : null;
      await c.query("update pricing_products set revision=$1,published_price_id=$2 where product_code=$3",
        [sequence,after?.versionId ?? null,publicationKey]);
      await c.query(`insert into staff_audit_events(event_id,occurred_at,actor_id,action,target_id,reason,details)
        values($1,$2,$3,$4,$5,$6,$7)`,[randomUUID(),this.now(),actor,
        publish ? "pricing.membership_published" : "pricing.membership_withdrawn",
        membershipDraftKey,input.reason.trim(),{before,after,sequence}]);
      const response = {sequence,active:after};
      await finish(c,actor,input.idempotencyKey,response);
      return response;
    });
  }
}
