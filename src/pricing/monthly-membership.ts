import { companyApplications } from "../company/registry.js";
import { BadRequestError } from "../domain/errors.js";
import { requestHash } from "../http/request-hash.js";
import { moneyMinorUnits, providerAmountCents } from "../payment/money.js";
import { selection } from "./bundle-rules.js";
import { reviewCostScenario, type CostScenario } from "./cost-calculator.js";
import { featurePolicy } from "./feature-policy.js";

export interface MonthlyMembershipReview {
  revision: number;
  termsVersion: string;
  costVersion: string;
  validUntil: number;
  scenario: CostScenario;
  weights: readonly { application: string; weight: number }[];
  commissionBps: number;
}

export function allocateMembership(amount: bigint, weights: MonthlyMembershipReview["weights"]) {
  if (weights.length !== companyApplications.length ||
      Array.from(weights).some(w => !w || Object.keys(w).sort().join(",") !== "application,weight" ||
        !Number.isSafeInteger(w.weight) || w.weight < 1)) {
    throw new BadRequestError("Supply positive allocation weights for the complete application registry");
  }
  const { applications } = selection(weights.map(w => w.application), 1);
  const byApp = new Map(weights.map(w => [w.application, w.weight]));
  const sum = weights.reduce((total, w) => total + BigInt(w.weight), 0n);
  const parts = applications.map(application => {
    const weight = byApp.get(application)!;
    const share = amount * BigInt(weight);
    return { application, weight, value: share / sum, remainder: share % sum };
  });
  let remaining = amount - parts.reduce((total, p) => total + p.value, 0n);
  // Stable sort keeps selection's canonical application order for equal remainders.
  const byRemainder = [...parts].sort((a, b) => a.remainder === b.remainder ? 0 : a.remainder > b.remainder ? -1 : 1);
  for (const part of byRemainder) {
    if (remaining === 0n) break;
    part.value++;
    remaining--;
  }
  return parts.map(({ application, weight, value }) => {
    if (value < 1n) throw new BadRequestError("Membership allocation leaves a zero-price component");
    const app = companyApplications.find(a => a.application === application)!;
    const { schemaVersion, included, subscription } = featurePolicy(application);
    return {
      application, accessKey: app.accessKey, productCode: app.priceProductCode,
      features: { schemaVersion, included, subscription }, weight, amountMinor: value.toString(),
    };
  });
}

/** Internal review only. No published price lookup, checkout, award or entitlement. */
export function reviewMonthlyMembership(input: MonthlyMembershipReview, now: number) {
  if (!input || Object.keys(input).sort().join(",") !== "commissionBps,costVersion,revision,scenario,termsVersion,validUntil,weights" ||
      !Array.isArray(input.weights) || !Number.isSafeInteger(input.revision) || input.revision < 1 ||
      typeof input.termsVersion !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(input.termsVersion) ||
      typeof input.costVersion !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(input.costVersion) ||
      !Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(input.validUntil) || input.validUntil <= now ||
      !Number.isInteger(input.commissionBps) || input.commissionBps < 0 || input.commissionBps > 10000) {
    throw new BadRequestError("Invalid monthly membership review");
  }
  const scenario = structuredClone(input.scenario);
  const assessment = reviewCostScenario(scenario, input.costVersion, input.validUntil, now);
  const paid = BigInt(providerAmountCents(scenario.retailPrice));
  const lines = allocateMembership(paid, input.weights);
  const reserve = (paid * BigInt(input.commissionBps) + 9999n) / 10000n;
  const snapshot = {
    schemaVersion: 1, mode: "fixed_monthly" as const, revision: input.revision, termsVersion: input.termsVersion,
    renewal: "manual" as const, intervalMonths: 1 as const, currency: assessment.cost.currency,
    amountMinor: paid.toString(), lines, scenario, cost: assessment.cost, priceReview: assessment.review,
    commissionBps: input.commissionBps, commissionReserveMinor: reserve.toString(),
  };
  const fingerprint = requestHash(snapshot);
  if (!assessment.eligibleForSale) {
    return { snapshot, fingerprint, passesFloor: false as const, reason: assessment.reviewRequired };
  }
  const contribution = moneyMinorUnits(assessment.review.contribution) - reserve;
  if (contribution * 10000n < paid * BigInt(assessment.review.targetMarginBps)) {
    return { snapshot, fingerprint, passesFloor: false as const, reason: "Commission exceeds the approved margin" };
  }
  return { snapshot, fingerprint, passesFloor: true as const, reason: null };
}
