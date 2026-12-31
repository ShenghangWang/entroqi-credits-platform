import { describe, expect, it } from "vitest";
import { reviewPrincipalRefund } from "../src/checkout/principal-refund.js";
import { calendarPeriodEnd } from "../src/pricing/subscription-terms.js";

const day = 86_400_000;
const startsAt = Date.UTC(2028, 3, 1);
const term = { startsAt, endsAt: calendarPeriodEnd(startsAt, 1), paidMinor: "2000", returnedMinor: "0" };
const after = (days: number) => ({ basis: "unused_time" as const, terminatedAt: startsAt + days * day });
const full = { basis: "full" } as const;

describe("principal review", () => {
  it("rounds unused principal once, using the actual amount and the earlier service interruption", () => {
    expect(reviewPrincipalRefund(term, after(10)).dueMinor).toBe("1334");
    expect(reviewPrincipalRefund(term, { ...after(25), serviceStoppedAt: startsAt + 10 * day }).dueMinor).toBe("1334");
    expect(reviewPrincipalRefund({ ...term, paidMinor: "1400" }, { ...after(10), serviceStoppedAt: term.endsAt }).dueMinor).toBe("934");
  });

  it("bounds early, expired and guaranteed refunds and never adds a negative adjustment", () => {
    for (const d of [-2, 0]) expect(reviewPrincipalRefund(term, after(d)).dueMinor).toBe("2000");
    for (const d of [30, 60]) expect(reviewPrincipalRefund(term, after(d)).dueMinor).toBe("0");
    expect(reviewPrincipalRefund(term, full).dueMinor).toBe("2000");
    const partial = { ...term, returnedMinor: "1334" };
    expect(reviewPrincipalRefund(partial, after(10))).toEqual({
      targetMinor: "1334", dueMinor: "0", previouslyReturnedAboveTarget: false,
    });
    expect(reviewPrincipalRefund(partial, after(15))).toMatchObject({ dueMinor: "0", previouslyReturnedAboveTarget: true });
    expect(reviewPrincipalRefund(partial, full).dueMinor).toBe("666");
    expect(reviewPrincipalRefund({ ...partial, returnedMinor: "2000" }, full).dueMinor).toBe("0");
  });

  it("uses actual February lengths, supports one remaining millisecond and never loses precision", () => {
    for (const [year, days] of [[2027, 28], [2028, 29]] as const) {
      const start = Date.UTC(year, 0, 31), end = calendarPeriodEnd(start, 1);
      const period = { ...term, startsAt: start, endsAt: end, paidMinor: "9007199254740991" };
      expect(end - start).toBe(days * day);
      expect(reviewPrincipalRefund(period, { basis: "unused_time", terminatedAt: end - day }).dueMinor)
        .toBe(((BigInt(period.paidMinor) - 1n) / BigInt(days) + 1n).toString());
      expect(reviewPrincipalRefund({ ...period, paidMinor: "1" }, { basis: "unused_time", terminatedAt: end - 1 }).dueMinor).toBe("1");
    }
  });

  it("rejects inconsistent amounts and times, even where relief would be full", () => {
    for (const patch of [
      { returnedMinor: "2001" }, { returnedMinor: "-1" }, { returnedMinor: "0.00" },
      { paidMinor: "0" }, { paidMinor: "01" }, { paidMinor: "9007199254740992" },
      { startsAt: 1.5 }, { startsAt: -1 }, { endsAt: startsAt }, { endsAt: startsAt - 1 },
    ]) expect(() => reviewPrincipalRefund({ ...term, ...patch }, full)).toThrow();
    expect(() => reviewPrincipalRefund(term, after(Number.NaN))).toThrow();
    expect(() => reviewPrincipalRefund(term, { ...after(2), serviceStoppedAt: -1 })).toThrow();
  });
});
