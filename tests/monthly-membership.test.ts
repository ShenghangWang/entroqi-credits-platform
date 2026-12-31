import { describe, expect, it } from "vitest";
import { companyApplications } from "../src/company/registry.js";
import { requestHash } from "../src/http/request-hash.js";
import { reviewMonthlyMembership, type MonthlyMembershipReview } from "../src/pricing/monthly-membership.js";
import { previewMembership, type MembershipProposal } from "../src/pricing/membership-drafts.js";
import { scenario } from "./pricing-fixtures.js";

const now = Date.UTC(2026, 0, 31);
const draft = (price = "23.00"): MonthlyMembershipReview => ({
  revision: 1, termsVersion: "terms-v1", costVersion: "cost-v1", validUntil: now + 1000,
  scenario: scenario({ retailPrice: price }), commissionBps: 0,
  weights: companyApplications.map(({ application }) => ({ application, weight: 1 })),
});

describe("one aggregate monthly price", () => {
  it("uses one shared cost, pins the paid features and never adds three retail prices", () => {
    const input = draft();
    const { passesFloor, snapshot, fingerprint } = reviewMonthlyMembership(input, now);
    expect(passesFloor).toBe(true);
    expect(snapshot).toMatchObject({ intervalMonths: 1, renewal: "manual", amountMinor: "2300",
      priceReview: { cost: "6.00", revenueReserve: "0.23", contribution: "16.77" } });
    expect(snapshot.lines.map(l => [l.application, l.amountMinor, l.features.subscription])).toEqual([
      ["atlas-ai", "767", ["concept-details", "research-download"]],
      ["atlas-simulation", "767", ["concept-details", "research-download"]],
      ["simulation", "766", ["scenario-comparison-zip"]],
    ]);
    input.scenario.retailPrice = "99";
    input.weights[0]!.weight = 5;
    expect(requestHash(snapshot)).toBe(fingerprint);
    expect(snapshot.scenario.retailPrice).toBe("23.00");
  });

  it("conserves fen and stays independent of input order, including large products of integers", () => {
    for (const price of ["1.99", "102.05", "90071992547409.91"]) {
      const input = draft(price);
      const weights = input.weights.map((w, i) => ({ ...w, weight: Number.MAX_SAFE_INTEGER - i }));
      const left = reviewMonthlyMembership({ ...input, weights }, now);
      const right = reviewMonthlyMembership({ ...input, weights: [...weights].reverse() }, now);
      expect(left).toEqual(right);
      expect(left.snapshot.lines.reduce((sum, l) => sum + BigInt(l.amountMinor), 0n)).toBe(BigInt(left.snapshot.amountMinor));
    }
    const weighted = draft("27.36");
    weighted.weights[0]!.weight = 2;
    expect(reviewMonthlyMembership(weighted, now).snapshot.lines.map(l => l.amountMinor)).toEqual(["684", "684", "1368"]);
  });

  it("changes the fingerprint with revisions, costs, price, weight or reserve", () => {
    const input = draft();
    const base = reviewMonthlyMembership(input, now).fingerprint;
    const changes = [
      { revision: 2 }, { termsVersion: "terms-v2" }, { costVersion: "cost-v2" },
      { validUntil: input.validUntil + 1 }, { scenario: scenario({ retailPrice: "23.01" }) },
      { scenario: scenario({ retailPrice: "23.00", supportMinutes: "7" }) }, { commissionBps: 1 },
      { weights: input.weights.map(w => ({ ...w, weight: 2 })) },
    ];
    for (const change of changes) {
      expect(reviewMonthlyMembership({ ...input, ...change }, now).fingerprint).not.toBe(base);
    }
  });

  it("blocks an underfunded offer, reserving commissions up once on the actual paid amount", () => {
    expect(reviewMonthlyMembership(draft("14.00"), now).passesFloor).toBe(false);
    // 2500 - 25 - 600 - 1500 leaves exactly 375 fen above target.
    const input = draft("25.00");
    expect(reviewMonthlyMembership({ ...input, commissionBps: 1500 }, now)).toMatchObject({
      passesFloor: true, snapshot: { commissionReserveMinor: "375" },
    });
    expect(reviewMonthlyMembership({ ...input, commissionBps: 1501 }, now)).toMatchObject({
      passesFloor: false, snapshot: { commissionReserveMinor: "376" },
    });
  });

  it("rejects stale evidence, invalid weights, different scopes and conflicting pricing inputs", () => {
    const input = draft(), weights = input.weights;
    const cases = [
      { weights: weights.slice(1) }, { weights: [...weights, weights[0]!] },
      { weights: [weights[1]!, ...weights.slice(1)] },
      { weights: [{ application: "unknown", weight: 1 }, ...weights.slice(1)] },
      ...[0, -1, 0.5, 999999, Number.NaN].map(weight => ({ weights: [{ ...weights[0]!, weight }, ...weights.slice(1)] })),
      { revision: 0 }, { validUntil: now }, { termsVersion: "" }, { costVersion: "" },
      { intervalMonths: 12 }, { renewal: "automatic" }, { commissionBps: 10001 },
      { commissionBps: -1 }, { commissionBps: 0.1 }, { discountBps: 0 },
      ...["0.00", "0.01", "2.451", "90071992547409.92"].map(retailPrice => ({ scenario: scenario({ retailPrice }) })),
    ];
    for (const patch of cases) expect(() => reviewMonthlyMembership({ ...input, ...patch }, now)).toThrow();
  });
});

describe("owner sensitivity review", () => {
  const proposal = ():MembershipProposal => ({
    expectedRevision:0, termsVersion:"v1", validUntil:now+10000, evidenceNote:"Shared costs and support reviewed",
    weights:draft().weights, scenario:scenario({retailPrice:"24.00", paymentFeeBps:0,
      expenses:[{category:"infrastructure",label:"Shared",unitSize:"1",quantity:"1",unitRate:"4",currency:"CNY",fxToCny:"1"}]}),
    comparison:{paidMonths:3, commissionBps:5000, discountBps:2500, usedDays:10, termDays:30},
  });
  it("aggregates fractional CNY usage once and binds a proposed gross margin to the saved revision",()=>{
    const metered={marginBps:2000,ai:"89.999999999",storage:"10",compute:"0.000000001"};
    const data={...proposal(),prepaid:{annual:"19",discountEnabled:true,commissionEnabled:true},metered};
    const result=previewMembership(data,now);
    expect(result.metered).toMatchObject({priceMinor:"12500",chargeEnabled:false});
    const next=previewMembership({...data,metered:{...metered,ai:"90"}},now);
    expect(next.metered?.priceMinor).toBe("12501");
    expect(next.fingerprint).not.toBe(result.fingerprint);
    expect(next.schedule).toEqual(result.schedule);
    for(const invalid of [{marginBps:10000},{ai:"1e6"},{storage:"-0.01"},{extra:1}])
      expect(()=>previewMembership({...data,metered:{...metered,...invalid}},now)).toThrow();
  });
  it("charges one future discount at face value once and shows renewal exposure separately", () => {
    const input=proposal();
    expect(previewMembership(input, now)).toMatchObject({
      passesFloor:false, snapshot:{commissionBps:0, commissionReserveMinor:"0"},
      model:{monthlyMinor:"1400", discountMinor:"600", commissionMinor:"1200", firstMonthMinor:"-400",
        renewalWithCommissionMinor:"200", noRewardsMinor:"4200", discountOnlyMinor:"3600",
        firstOnlyMinor:"2400", recurringMinor:"0", coversFirstMonthTarget:false,
        redeemedMinor:"800", coversRedemptionTarget:false, refundMinor:"1600", adjustedCommissionMinor:"400"},
    });
    input.comparison.paidMonths=1;
    const {model}=previewMembership(input,now);
    expect(model.firstOnlyMinor).toBe(model.recurringMinor);
    input.comparison.commissionBps=0;
    expect(previewMembership(input,now).model.firstOnlyMinor).toBe(model.discountOnlyMinor);
  });

  it("checks the base price, acquisition cost and discounted month independently",()=>{
    const input=proposal();
    input.scenario.supportMinutes="4";
    const review=previewMembership(input,now);
    expect(review).toMatchObject({passesFloor:true,model:{coversFirstMonthTarget:false,coversRedemptionTarget:false}});
    input.comparison.discountBps=0;
    input.comparison.commissionBps=0;
    const free=previewMembership(input,now);
    expect(free.model).toMatchObject({coversFirstMonthTarget:true,coversRedemptionTarget:true});
    expect(free.fingerprint).not.toBe(review.fingerprint);
    expect(free.snapshot).toEqual(review.snapshot);
    expect(previewMembership(free.proposal,now+1)).toEqual(free);
  });

  it("rounds down on retained principal, including full and fractional returns",()=>{
    const input=proposal();
    input.scenario.retailPrice="24.03";
    for(const days of [28,29,30,31]){
      input.comparison.termDays=days;
      for(let used=0;used<=days;used++){
        input.comparison.usedDays=used;
        const {model}=previewMembership(input,now);
        const kept=Math.floor(2403*used/days);
        expect(model.refundMinor).toBe(String(2403-kept));
        expect(model.adjustedCommissionMinor).toBe(String(Math.floor(kept/2)));
      }
    }
  });

  it("rejects edits that would bypass approved input constraints",()=>{
    const input=proposal();
    for(const c of [{commissionBps:-1},{commissionBps:10001},{discountBps:10000},{discountBps:0.2},
      {termDays:32},{usedDays:31},{paidMonths:0},{paidMonths:13},{publish:true}]){
      expect(()=>previewMembership({...input,comparison:{...input.comparison,...c}},now)).toThrow();
    }
    for(const s of [{supportMinutes:"0"},{targetMarginBps:5999},{paymentFeeBps:2001},{refundReserveBps:1600,targetMarginBps:8500}]){
      expect(()=>previewMembership({...input,scenario:{...input.scenario,...s}},now)).toThrow();
    }
    for (const patch of [{expectedRevision:-1},{evidenceNote:" "},{validUntil:now},{validUntil:now+367*86400000},{published:true}]) {
      expect(()=>previewMembership({...input,...patch},now)).toThrow();
    }
  });
});
