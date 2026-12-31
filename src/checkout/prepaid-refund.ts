import { BadRequestError } from "../domain/errors.js";
import { chinaOffset, rateMinor, type Allocation } from "../pricing/prepaid.js";
import { reviewPrincipalRefund } from "./principal-refund.js";

export interface Cancellation {
  requestedAt: number;
  terminatedAt: number;
  serviceStoppedAt?: number;
  returnedMinor: number;
  cause: "customer" | "provider" | "full" | "unresolved";
  // A reviewer must establish the applicable remedy separately. The browser
  // cannot provide a classification or treat an acknowledgment as a waiver.
  review?: { decisionRef: string; ordinaryRateEvidence: string; timeRightExcluded: boolean; noGreaterRight: boolean };
  minimumRefundMinor?: number;
  // A reviewer records the last eligible China calendar day from a verified
  // holiday calendar or other applicable extension. Never supplied by a buyer.
  extension?: { through: number; evidenceRef: string };
}
const day = 86_400_000;
const localDate = (stamp: number) => Math.floor((stamp + chinaOffset) / day);

export function reviewPrepaidRefund(term: Allocation, paidAt: number, input: Cancellation, firstPurchase = true) {
  const { requestedAt, terminatedAt, serviceStoppedAt, returnedMinor, cause, review } = input;
  const minimum = input.minimumRefundMinor ?? 0;
  if (![requestedAt, terminatedAt, paidAt, serviceStoppedAt ?? terminatedAt, minimum, returnedMinor]
    .every(n => Number.isSafeInteger(n) && n >= 0) || requestedAt < paidAt || minimum > term.totalMinor ||
      !["customer", "provider", "full", "unresolved"].includes(cause)) throw new BadRequestError("Invalid refund review");
  const guaranteedThrough = localDate(paidAt) + 7;
  const extension = input.extension;
  if (extension !== undefined && (!extension || !Number.isSafeInteger(extension.through) ||
      extension.through > 8_640_000_000_000_000 || localDate(extension.through) < guaranteedThrough ||
      typeof extension.evidenceRef !== "string" || !extension.evidenceRef.trim() || extension.evidenceRef.length > 191))
    throw new BadRequestError("Invalid refund deadline evidence");
  const stop = Math.min(terminatedAt, serviceStoppedAt ?? terminatedAt);
  const time = reviewPrincipalRefund({ startsAt: term.start, endsAt: term.end,
    paidMinor: String(term.totalMinor), returnedMinor: String(returnedMinor) },
  { basis: "unused_time", terminatedAt: stop });
  const allocations = term.lines.map(line => {
    const elapsed = BigInt(Math.max(0, Math.min(stop, line.end) - line.start));
    const used = (minor: number) => Number(BigInt(minor) * elapsed / BigInt(line.end - line.start));
    const regular = term.regularMinor - rateMinor(term.regularMinor, line.bps);
    return { usedPaidMinor: used(line.paidMinor), usedRegularMinor: used(regular) };
  });
  const unused = (key: keyof typeof allocations[number]) =>
    Math.max(0, term.totalMinor - allocations.reduce((sum, line) => sum + line[key], 0));
  const regularRateMinor = unused("usedRegularMinor");
  const unusedAllocatedMinor = unused("usedPaidMinor");
  const unusedTimeMinor = Number(time.targetMinor);
  const full = cause === "full" || stop <= term.start || requestedAt < term.start ||
    (firstPurchase && localDate(requestedAt) <= guaranteedThrough) ||
    (extension !== undefined && localDate(requestedAt) <= localDate(extension.through));
  const canReprice = cause === "customer" && serviceStoppedAt === undefined &&
    review?.timeRightExcluded === true && review.noGreaterRight === true && !!review.decisionRef.trim() && !!review.ordinaryRateEvidence.trim();
  const basis = full ? "full" : canReprice ? "reviewed_customer" : "protected";
  const targetMinor = full ? term.totalMinor : Math.max(minimum, regularRateMinor,
    ...(canReprice ? [] : [unusedAllocatedMinor, unusedTimeMinor]));
  return { basis, allocations, regularRateMinor, unusedAllocatedMinor, unusedTimeMinor, targetMinor,
    dueMinor: Math.max(0, targetMinor - returnedMinor), returnedMinor, reviewRequired: true,
    previouslyReturnedAboveTarget: returnedMinor > targetMinor };
}
