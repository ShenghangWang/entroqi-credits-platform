import { meteredEstimate, type MeteredCosts } from "./metered-cost.js";
import { saleDurations, termRates, type PrepaidSettings } from "./prepaid.js";
import { randomUUID } from "node:crypto";
import { reviewPrincipalRefund } from "../checkout/principal-refund.js";
import type { Database } from "../db/pool.js";
import { BadRequestError, ConflictError } from "../domain/errors.js";
import { requestHash } from "../http/request-hash.js";
import { moneyMinorUnits } from "../payment/money.js";
import { policyWrite } from "../referrals/policy-write.js";
import { action, decode, finish } from "./bundle-rules.js";
import { reviewMonthlyMembership, type MonthlyMembershipReview } from "./monthly-membership.js";

// Outside the app:product namespace. Generic pricing reads, publication and
// product quotes cannot resolve this key, even if a client knows the version ID.
export const membershipDraftKey = "company-membership-monthly";
// Seed an empty editor only. A saved revision owns its inputs, and neither
// this response nor a draft authorizes a sale, personal eligibility or payout.
export const membershipEditor = {
  defaultView: "membership",
  monthly: "20.00",
  prepaid: { annual: "19.00",
    discountEnabled: true, commissionEnabled: false },
  discountBps: 2000, commissionBps: 1500,
  commissionBasis: "each_paid_month", withdrawalsDefault: false,
  settlementReview: "manual", renewal: "manual", draftOnly: true,
} as const;

const day = 86_400_000;
const scale = 10_000n;

export interface MembershipProposal {
  prepaid?: PrepaidSettings;
  metered?: MeteredCosts;
  expectedRevision: number;
  termsVersion: string;
  evidenceNote: string;
  validUntil: number;
  weights: MonthlyMembershipReview["weights"];
  scenario: MonthlyMembershipReview["scenario"];
  comparison: { commissionBps: number; discountBps: number; paidMonths: number; termDays: number; usedDays: number };
}
export interface SaveMembershipDraft {
  proposal: MembershipProposal;
  fingerprint: string;
  idempotencyKey: string;
}

function fields(value: unknown, keys: string) {
  return value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).sort().join(",") === keys;
}
function integer(value: number, min: number, max: number) {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

/** Test alternative acquisition costs without consulting or changing any actual referral policy. */
export function previewMembership(input: MembershipProposal, now: number) {
  if (!fields(input, input?.metered!==undefined ?
      "comparison,evidenceNote,expectedRevision,metered,prepaid,scenario,termsVersion,validUntil,weights" :
      input?.prepaid !== undefined ?
      "comparison,evidenceNote,expectedRevision,prepaid,scenario,termsVersion,validUntil,weights" :
      "comparison,evidenceNote,expectedRevision,scenario,termsVersion,validUntil,weights") ||
      !integer(input.expectedRevision, 0, Number.MAX_SAFE_INTEGER - 1) ||
      !integer(input.validUntil, now + 1, now + 366 * day) ||
      typeof input.evidenceNote !== "string" || input.evidenceNote.trim().length < 10 || input.evidenceNote.length > 300 ||
      !fields(input.comparison, "commissionBps,discountBps,paidMonths,termDays,usedDays")) {
    throw new BadRequestError("请核对修订、成本依据、有效期和测算条件。");
  }
  if (input.prepaid !== undefined && !fields(input.prepaid,"annual,commissionEnabled,discountEnabled"))
    throw new BadRequestError("请按月付、年付两档重新测算。");
  const { commissionBps, discountBps, paidMonths, termDays, usedDays } = input.comparison;
  if (!integer(commissionBps, 0, input.prepaid ? 9900 : 10000) || !integer(discountBps, 0, 9900) || !integer(paidMonths, 1, 12) ||
      !integer(termDays, 28, 31) || !integer(usedDays, 0, termDays)) {
    throw new BadRequestError("请核对佣金、优惠比例、付费月数与退款示例天数。");
  }
  const revision = input.expectedRevision + 1;
  // A sensitivity input never becomes a contractual award on the base draft.
  const { snapshot, passesFloor, reason } = reviewMonthlyMembership({
    revision, termsVersion: input.termsVersion, costVersion: "membership." + revision,
    validUntil: input.validUntil, scenario: input.scenario, weights: input.weights, commissionBps: 0,
  }, now);
  const { cost } = snapshot;
  const targetBps = snapshot.scenario.targetMarginBps;
  if (cost.revenueReserveBps > 2000 || !integer(targetBps, 6000, 8500) ||
      cost.revenueReserveBps + targetBps > 9500 || moneyMinorUnits(cost.labor) === 0n) {
    throw new BadRequestError("请计入支持人工成本。目标贡献率为 60% 至 85%，预留合计不超过 20%，两者之和不超过 95%。");
  }
  const paid = BigInt(snapshot.amountMinor);
  const direct = [cost.labor, cost.infrastructure, cost.supplier, cost.fixedFees, cost.risk]
    .reduce((total, amount) => total + moneyMinorUnits(amount), 0n);
  const ceilBps = (base: bigint, rate: number) => (base * BigInt(rate) + scale - 1n) / scale;
  const monthly = paid - direct - ceilBps(paid, cost.revenueReserveBps);
  const months = BigInt(paidMonths);
  const coupon = paid * BigInt(discountBps) / scale;
  const renewalCash = paid * BigInt(commissionBps) / scale;
  const cash = input.prepaid ? (paid - coupon) * BigInt(commissionBps) / scale : renewalCash;
  const discounted = paid - coupon;
  const redeemed = discounted - direct - ceilBps(discounted, cost.revenueReserveBps);
  const refund = reviewPrincipalRefund({
    startsAt: 0, endsAt: termDays * day, paidMinor: snapshot.amountMinor, returnedMinor: "0",
  }, { basis: "unused_time", terminatedAt: usedDays * day });
  const retained = paid - BigInt(refund.dueMinor);
  const firstContribution = input.prepaid ? redeemed - cash : monthly - coupon - cash;
  const model = {
    monthlyMinor: String(monthly), discountMinor: String(coupon), commissionMinor: String(cash),
    firstMonthMinor: String(firstContribution), renewalWithCommissionMinor: String(monthly - renewalCash),
    noRewardsMinor: String(months * monthly), discountOnlyMinor: String(months * monthly - coupon),
    firstOnlyMinor: String(months * monthly - coupon - cash), recurringMinor: String(firstContribution + (months-1n)*(monthly-renewalCash)),
    refundMinor: refund.dueMinor, adjustedCommissionMinor: String(retained * BigInt(commissionBps) / scale),
    coversFirstMonthTarget: passesFloor && (input.prepaid ? firstContribution >= ceilBps(discounted,targetBps) : monthly - coupon - ceilBps(paid, commissionBps) >= ceilBps(paid, targetBps)),
    redeemedMinor: String(redeemed), coversRedemptionTarget: redeemed >= ceilBps(discounted, targetBps),
  };
  const proposal = structuredClone(input);
  proposal.weights = snapshot.lines.map(({application, weight}) => ({ application, weight }));
  const rates = input.prepaid !== undefined ? termRates(snapshot.scenario.retailPrice, input.prepaid) : undefined;
  const schedule = rates && saleDurations.map(months => {
    const base = BigInt(rates[months]);
    const actual = base - (input.prepaid?.discountEnabled ? base * BigInt(discountBps) / scale : 0n);
    const commission = input.prepaid?.commissionEnabled ? actual * BigInt(commissionBps) / scale : 0n;
    const first = actual - direct - ceilBps(actual, cost.revenueReserveBps) - commission;
    const recurring = input.prepaid?.commissionEnabled ? base * BigInt(commissionBps) / scale : 0n;
    const later = base - direct - ceilBps(base, cost.revenueReserveBps) - recurring;
    return { months, totalMinor: String(base * BigInt(months)), discountedMonthMinor: String(actual),
      invitedTotalMinor:String(actual + BigInt(months-1)*base), firstCommissionMinor:String(commission),
      laterCommissionMinor:String(recurring), totalCommissionMinor:String(commission+BigInt(months-1)*recurring),
      firstContributionMinor: String(first), coversTarget: first >= ceilBps(actual, targetBps) && later >= ceilBps(base,targetBps) };
  });
  const review = { proposal, snapshot, model, passesFloor, reason, ...(schedule ? {schedule} : {}),
    ...(input.metered!==undefined ? {metered:meteredEstimate(input.metered)} : {}) };
  return { ...review, fingerprint: requestHash(review) };
}

type Preview = ReturnType<typeof previewMembership>;
type Stored = { review: Preview; price: string; evidenceNote: string };
type Version = { id: string; revision: number; created_by: string; payload: Stored | string };

export class MembershipDrafts {
  constructor(private db: Database, private now = Date.now) {}

  async history() {
    const result = await this.db.query<Version>(
      "select id,revision,created_by,payload from pricing_versions where product_code=$1 order by revision desc limit 10",
      [membershipDraftKey]);
    return result.rows.map(row => {
      const {review} = decode<Stored>(row.payload);
      return { versionId: row.id, revision: Number(row.revision), actor: row.created_by, review };
    });
  }

  async save(actor: string, input: SaveMembershipDraft) {
    if (!fields(input, "fingerprint,idempotencyKey,proposal") || typeof input.fingerprint !== "string" ||
        !/^[a-f0-9]{64}$/.test(input.fingerprint) || typeof input.idempotencyKey !== "string" ||
        !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(input.idempotencyKey)) {
      throw new BadRequestError("请先测算并核对全站会员草稿。");
    }
    return policyWrite(this.db, async client => {
      const replay = await action(client, actor, input.idempotencyKey, { kind: "membership-draft", input });
      if (replay) return replay;
      await client.query("insert into pricing_products(product_code,billing_type) values($1,'subscription') on duplicate key update product_code=product_code", [membershipDraftKey]);
      const head = (await client.query<{ revision: number; published_price_id: string | null }>(
        "select revision,published_price_id from pricing_products where product_code=$1 for update", [membershipDraftKey])).rows[0]!;
      const review = previewMembership(input.proposal, this.now());
      if (Number(head.revision) !== review.proposal.expectedRevision || head.published_price_id !== null ||
          review.fingerprint !== input.fingerprint) {
        throw new ConflictError("草稿或测算依据已变更，请重新载入并核对。");
      }
      const { revision } = review.snapshot;
      const versionId = randomUUID();
      const payload: Stored = { review, price: review.snapshot.scenario.retailPrice, evidenceNote: review.proposal.evidenceNote };
      await client.query("insert into pricing_versions(id,product_code,revision,payload,created_by) values($1,$2,$3,$4,$5)",
        [versionId, membershipDraftKey, revision, payload, actor]);
      await client.query("update pricing_products set revision=$1 where product_code=$2", [revision, membershipDraftKey]);
      const response = { revision, versionId, fingerprint: review.fingerprint, published: false };
      await finish(client, actor, input.idempotencyKey, response);
      return response;
    });
  }
}
