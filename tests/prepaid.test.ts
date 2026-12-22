import { expect, it } from "vitest";
import { allocateTerm, awardWindow, durations, rateMinor, termRates, type RewardWindow } from "../src/pricing/prepaid.js";
import { reviewPrepaidRefund } from "../src/checkout/prepaid-refund.js";
import { prepaidNotice } from "../src/checkout/prepaid-notice.js";

const settings = {quarterly:"19",halfYear:"18",annual:"17",discountEnabled:true,commissionEnabled:false};
const prices = termRates("20",settings);
const start = Date.parse("2027-01-31T00:01:00+08:00");
const windows:RewardWindow[] = [];
for (let i=0; i<12; i++) windows.push(awardWindow(String(i),2500,start,undefined,windows.at(-1)));
const annual = allocateTerm(prices,12,start,[]);
const stop = annual.lines[1]!.end;
const cancel = {cause:"customer" as const,requestedAt:stop,terminatedAt:stop,returnedMinor:0};
const review = {decisionRef:"review",ordinaryRateEvidence:"monthly-sales",timeRightExcluded:true,noGreaterRight:true};

it("prices the whole registry once and retains local month ends",()=>{
  expect(durations.map(m=>allocateTerm(prices,m,start,[]).totalMinor)).toEqual([2000,5700,10800,20400]);
  expect(stop).toBe(Date.parse("2027-03-31T00:01:00+08:00"));
  expect([1,3,5,12].map(n=>allocateTerm(prices,12,start,windows.slice(0,n)).totalMinor)).toEqual([19975,19125,18275,15300]);
  expect(rateMinor(annual.lines[0]!.paidMinor,2500)).toBe(425);
  expect(()=>termRates("20",{...settings,annual:"19.01"})).toThrow();
  expect(()=>termRates("20",{...settings,quarterly:"19.001"})).toThrow();
  expect(()=>allocateTerm(prices,2 as 1,start,[])).toThrow();
});
it("keeps unused windows ticking through a lapse and queues new awards after prepaid coverage",()=>{
  const earned=windows.slice(0,5);
  expect(allocateTerm(prices,1,start,earned).totalMinor).toBe(1500);
  expect(allocateTerm(prices,3,earned[2]!.end,earned).totalMinor).toBe(4750);
  expect(allocateTerm(prices,1,earned[4]!.end,earned).totalMinor).toBe(2000);
  const late=awardWindow("A",2500,stop,annual);
  expect(late.start).toBe(annual.end);
  const extra=awardWindow("B",1000,stop,annual,late);
  expect(extra.start).toBe(late.end);
  expect(allocateTerm(prices,3,stop,[late,extra],annual).lines.map(l=>l.paidMinor)).toEqual([1425,1710,1900]);
});
it("keeps the time and allocated remedies unless repricing is independently justified",()=>{
  const estimate=reviewPrepaidRefund(annual,start,cancel);
  expect(estimate).toMatchObject({regularRateMinor:16400,unusedAllocatedMinor:17000,unusedTimeMinor:17103,basis:"protected",dueMinor:17103});
  expect(reviewPrepaidRefund(annual,start,{...cancel,review}).dueMinor).toBe(16400);
  expect(reviewPrepaidRefund(annual,start,{...cancel,review,minimumRefundMinor:18000,returnedMinor:8000}).dueMinor).toBe(10000);
  expect(reviewPrepaidRefund(annual,start,{...cancel,review,cause:"provider"}).dueMinor).toBe(estimate.dueMinor);
  expect(reviewPrepaidRefund(annual,start,{...cancel,review:{...review,ordinaryRateEvidence:""}}).dueMinor).toBe(estimate.dueMinor);
  expect(reviewPrepaidRefund(annual,start,{...cancel,review,serviceStoppedAt:start}).dueMinor).toBe(20400);
  expect(reviewPrepaidRefund(annual,start,{...cancel,review,requestedAt:start+7*86400000}).dueMinor).toBe(20400);
  expect(reviewPrepaidRefund(annual,start,{...cancel,review,requestedAt:start+86400000},false).dueMinor).toBe(16400);
  expect(reviewPrepaidRefund(annual,start,{...cancel,review:{...review,noGreaterRight:false}}).basis).toBe("protected");
  expect(reviewPrepaidRefund(annual,start,{...cancel,review,terminatedAt:annual.end}).dueMinor).toBe(0);
  expect(reviewPrepaidRefund(annual,start,{...cancel,returnedMinor:18000}).dueMinor).toBe(0);
});
it("keeps each percentage on regular-price used months and prorates partial service to the fen",()=>{
  const term=allocateTerm(prices,12,start,windows.slice(0,3));
  const result=reviewPrepaidRefund(term,start,{...cancel,review});
  expect(result).toMatchObject({regularRateMinor:16125,unusedAllocatedMinor:16575,dueMinor:16125});
  expect(result.allocations[0]!.usedRegularMinor).toBe(1500);
  expect(reviewPrepaidRefund(term,start,{...cancel,review,terminatedAt:start+14*86400000}).dueMinor).toBe(18375);
  for(const locale of ["zh","en"] as const){
    const notice=prepaidNotice(term,{discountBps:2500,commissionBps:0,holdDays:7},locale);
    expect(notice.refund).toContain("¥20.00");
    expect(notice.illustration).toContain("¥161.25");
    expect(notice.purchase).toContain("¥191.25");
    expect(notice.reward).toContain("25%");
  }
});

it("applies a verified extended deadline through the last China calendar day",()=>{
  const extension = {through:Date.parse("2027-02-09T00:00:00+08:00"),evidenceRef:"reviewed-calendar"};
  const request = (date:string) => ({...cancel,requestedAt:Date.parse(date),review,extension});
  const last = request("2027-02-09T23:59:59.999+08:00");
  expect(reviewPrepaidRefund(annual,start,last).dueMinor).toBe(20400);
  expect(reviewPrepaidRefund(annual,start,request("2027-02-10T00:00:00+08:00")).dueMinor).toBe(16400);
  expect(reviewPrepaidRefund(annual,start,{...last,returnedMinor:3000}).dueMinor).toBe(17400);
  expect(()=>reviewPrepaidRefund(annual,start,{...last,extension:{...extension,through:start}})).toThrow();
  expect(()=>reviewPrepaidRefund(annual,start,{...last,extension:{...extension,evidenceRef:" "}})).toThrow();
});

it("preserves the service, cancellation and dispute information in both downloadable review languages",()=>{
  for (const locale of ["zh","en"] as const) for (const months of durations) {
    const term = allocateTerm(prices,months,start,windows);
    const copy = prepaidNotice(term,{discountBps:2500,commissionBps:2500,holdDays:30},locale);
    for (const item of Object.values(copy)) expect(item.length).toBeLessThanOrEqual(2000);
    expect(copy.scope).toContain(locale==="zh"?"调价仅影响新订单":"only to future orders");
    expect(copy.cash).toContain(locale==="zh"?"学生":"students");
    for (const fragment of locale==="zh" ? ["法定休假日","首次申请时间","工作日","复核","起诉"] :
      ["statutory holiday","first request time","working day","review it again","court"]) {
      expect(copy.refund).toContain(fragment);
    }
  }
});
