import { BadRequestError } from "../domain/errors.js";
import { providerAmountCents } from "../payment/money.js";
import { calendarPeriodEnd } from "./subscription-terms.js";

export const saleDurations = [1, 12] as const;
// Historical allocations and paid receipts may include retired periods.
export const durations = [1, 3, 6, 12] as const;
export type Duration = typeof durations[number];
export interface PrepaidSettings {
  annual: string;
  discountEnabled: boolean;
  commissionEnabled: boolean;
}
export interface RewardWindow {
  id: string;
  start: number;
  end: number;
  anchor: number;
  bps: number;
}
export interface Coverage { end: number; anchor: number }
export const chinaOffset = 8 * 3600000;
export const dayOfMonth = (at: number) => new Date(at + chinaOffset).getUTCDate();
export const nextMonth = (at: number, anchor: number) =>
  calendarPeriodEnd(at + chinaOffset, 1, anchor) - chinaOffset;

export function rateMinor(minor: number, bps: number) {
  if (!Number.isSafeInteger(minor) || minor < 0 || !Number.isInteger(bps) || bps < 0 || bps > 10000)
    throw new BadRequestError("Invalid allocation");
  return Number(BigInt(minor) * BigInt(bps) / 10000n);
}

export function termRates(monthly: string, settings: PrepaidSettings & { quarterly?: string; halfYear?: string }) {
  const legacy = settings && Object.hasOwn(settings,"quarterly");
  if (!settings || Object.keys(settings).sort().join(",") !== (legacy ? "annual,commissionEnabled,discountEnabled,halfYear,quarterly" : "annual,commissionEnabled,discountEnabled") ||
      typeof settings.discountEnabled !== "boolean" || typeof settings.commissionEnabled !== "boolean")
    throw new BadRequestError("Invalid prepaid terms");
  const prices = { 1: providerAmountCents(monthly), 3: legacy ? providerAmountCents(settings.quarterly!) : 0,
    6: legacy ? providerAmountCents(settings.halfYear!) : 0, 12: providerAmountCents(settings.annual) };
  let previous = Number.MAX_SAFE_INTEGER;
  for (const term of legacy ? durations : saleDurations) {
    const unit = prices[term];
    if (!unit || unit > previous || !Number.isSafeInteger(unit * 12))
      throw new BadRequestError("月均价必须大于零，且不能随期限延长而增加。");
    previous = unit;
  }
  return prices;
}

export function awardWindow(id: string, bps: number, qualifiedAt: number, covered?: Coverage, tail?: Coverage): RewardWindow {
  if (!id || !Number.isSafeInteger(qualifiedAt) || qualifiedAt < 0 || !Number.isInteger(bps) || bps <= 0 || bps >= 10000)
    throw new BadRequestError("Invalid reward");
  const start = Math.max(qualifiedAt, covered?.end ?? 0, tail?.end ?? 0);
  const anchor = tail?.end === start ? tail.anchor : covered?.end === start ? covered.anchor : dayOfMonth(start);
  return { id, bps, start, anchor, end: nextMonth(start, anchor) };
}

export function allocateTerm(rates: ReturnType<typeof termRates>, months: Duration, now: number,
  windows: RewardWindow[], covered?: Coverage, welcomeBps = 0) {
  if (!rates[months] || !durations.includes(months) || !Number.isSafeInteger(now) || now < 0) throw new BadRequestError("Invalid duration or start");
  const start = Math.max(now, covered?.end ?? 0);
  // A renewal on a clamped anniversary (e.g. April 30 for a Jan 31
  // sequence) resumes that original day instead of losing the next window.
  const anchor = covered?.end === start ? covered.anchor : windows.find(w => w.start === start)?.anchor ?? dayOfMonth(start);
  let cursor = start;
  const used = new Set<string>();
  const lines = Array.from({length: months}, () => {
    const from = cursor;
    cursor = nextMonth(from, anchor);
    // A late renewal may fall inside a window. A single interval can never fund
    // two lines, even across the shorter February billing boundary.
    const window = windows.find(w => !used.has(w.id) && w.start <= from && from < w.end);
    if (window) used.add(window.id);
    // Preserve earned legacy benefits. Do not stack percentages.
    const bps = window?.bps ?? (from === start ? welcomeBps : 0);
    const baseMinor = rates[months];
    const paidMinor = baseMinor - rateMinor(baseMinor, bps);
    if (paidMinor < 1) throw new BadRequestError("Invalid discounted month");
    return { start: from, end: cursor, bps, baseMinor, paidMinor, reward: window?.id ?? null };
  });
  return { start, end: cursor, months, anchor, regularMinor: rates[1], lines,
    totalMinor: lines.reduce((total, line) => total + line.paidMinor, 0) };
}
export type Allocation = ReturnType<typeof allocateTerm>;
