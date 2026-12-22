import { BadRequestError } from "../domain/errors.js";

interface PaidTerm {
  paidMinor: string;
  returnedMinor: string;
  startsAt: number;
  endsAt: number;
}

type Relief = { basis: "full" } | {
  basis: "unused_time";
  terminatedAt: number;
  serviceStoppedAt?: number;
};

function instant(value: number) {
  if (!Number.isSafeInteger(value) || value < 0) throw new BadRequestError("Invalid refund timestamp");
  return BigInt(value);
}

function principal(value: string) {
  if (typeof value !== "string" || !/^(0|[1-9]\d{0,15})$/.test(value) || BigInt(value) > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new BadRequestError("Invalid principal in minor units");
  }
  return BigInt(value);
}

/** Estimate only. The caller determines entitlement to relief and locks payment and refund records. */
export function reviewPrincipalRefund(term: PaidTerm, relief: Relief) {
  const paid = principal(term.paidMinor), returned = principal(term.returnedMinor);
  const start = instant(term.startsAt), end = instant(term.endsAt);
  if (end <= start || paid === 0n || returned > paid) throw new BadRequestError("Inconsistent paid term");
  let target: bigint;
  if (relief?.basis === "full") {
    target = paid;
  } else if (relief?.basis === "unused_time") {
    let stop = instant(relief.terminatedAt);
    if (relief.serviceStoppedAt !== undefined) {
      const interrupted = instant(relief.serviceStoppedAt);
      if (interrupted < stop) stop = interrupted;
    }
    const duration = end - start;
    const unused = stop <= start ? duration : stop >= end ? 0n : end - stop;
    // Round once on total principal. Replaying after a confirmed return only
    // computes the remainder, even if the review later allows full relief.
    target = (paid * unused + duration - 1n) / duration;
  } else {
    throw new BadRequestError("Choose a refund basis");
  }
  return {
    targetMinor: target.toString(),
    dueMinor: (target > returned ? target - returned : 0n).toString(),
    previouslyReturnedAboveTarget: returned > target,
  };
}
