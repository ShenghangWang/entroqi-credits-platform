import { Decimal } from "decimal.js";
import type { DatabaseClient } from "../db/pool.js";
import { ConflictError } from "../domain/errors.js";
import { requestHash } from "../http/request-hash.js";
import { moneyMinorUnits } from "../payment/money.js";
import { decode } from "../pricing/bundle-rules.js";
import { membershipDraftKey, type previewMembership } from "../pricing/membership-drafts.js";
import { allocateMembership } from "../pricing/monthly-membership.js";
import type { Allocation } from "../pricing/prepaid.js";
import { usageBudget } from "../referrals/benefits.js";
import type { Offer } from "./prepaid-reviews.js";

type Review = ReturnType<typeof previewMembership>;
const scale = 10000n;
const reserve = (amount:bigint,bps:number) => (amount*BigInt(bps)+scale-1n)/scale;
const mismatch = () => new ConflictError("Membership allocation needs reconciliation");

// Keep one cost envelope for the whole site. Costs and marketing reserves
// must never be subtracted independently from each product's full sale price.
export async function fundingFor(c:DatabaseClient,review:Review,sequence:number,term:Allocation,first:boolean) {
  const {scenario,cost} = review.snapshot;
  const direct = [cost.labor,cost.infrastructure,cost.supplier,cost.fixedFees,cost.risk]
    .reduce((sum,value)=>sum+moneyMinorUnits(value),0n);
  const fixed = new Decimal(scenario.monthlyFixedCost);
  const fixedShare = fixed.isZero() ? 0n : new Decimal(scenario.salesVolume).isZero() ? null :
    BigInt(fixed.mul(100).div(scenario.salesVolume).ceil().toFixed());
  const reward = review.proposal.prepaid?.discountEnabled && first ?
    BigInt(review.model.discountMinor) : 0n;
  if (review.proposal.prepaid?.commissionEnabled || fixedShare === null) throw mismatch();
  const budgets = await Promise.all(review.snapshot.lines.map(line=>usageBudget(c,line.application)));
  const lines = term.lines.map((month,index)=>{
    const amount = BigInt(month.paidMinor);
    const margin = reserve(amount,scenario.targetMarginBps);
    const available = amount-direct-reserve(amount,cost.revenueReserveBps)-(fixedShare>margin?fixedShare:margin)-
      (index===0 ? reward : 0n);
    if (available<0n) throw mismatch();
    const items = allocateMembership(amount,review.proposal.weights).map((part,i)=>{
      const {revision,value} = budgets[i]!;
      const share = BigInt(part.amountMinor);
      // Round available budget down. Residual fen remain unissued.
      const credits = Math.min(value.monthly,Number(share*BigInt(value.shareBps)/scale),Number(available*share/amount));
      return {application:part.application,productCode:part.productCode,amountMinor:part.amountMinor,
        revision,credits,storageMiB:value.storageMiB,storageRate:value.storageRate};
    });
    if (items.reduce((sum,item)=>sum+BigInt(item.amountMinor),0n)!==amount) throw mismatch();
    return {start:month.start,end:month.end,items};
  });
  return {sequence,reviewFingerprint:review.fingerprint,lines};
}
type Funding=Awaited<ReturnType<typeof fundingFor>>;

export async function attachFunding(c:DatabaseClient,quote:Offer,funding:Funding) {
  if (requestHash(funding)!==quote.fingerprint) throw mismatch();
  await c.query("insert into membership_funding(review_id,allocation) values($1,$2)",[quote.id,funding]);
}

export async function applyFunding(c:DatabaseClient,subject:string,quote:Offer,at:number,revoke=false) {
  const row=(await c.query<{allocation:Funding|string}>(
    "select allocation from membership_funding where review_id=$1 for share",[quote.id])).rows[0];
  if (!row) {
    // Older draft rehearsals predate funded receipts. Never silently treat
    // a published review with lost funding evidence as one of those drafts.
    const old=(await c.query<{payload:string|{review:Review}}>(
      "select payload from pricing_versions where product_code=$1 and id=$2",[membershipDraftKey,quote.versionId])).rows[0];
    if (!old || decode<{review:Review}>(old.payload).review.fingerprint!==quote.fingerprint) throw mismatch();
    return;
  }
  const plan=decode<Funding>(row.allocation);
  if (requestHash(plan)!==quote.fingerprint) throw mismatch();
  if (!revoke) {
    const overlap=await c.query(`select id from benefit_terms
      where subject=$1 and revoked=0 and starts<$2 and ends>$3 limit 1 for update`,[subject,quote.term.end,quote.term.start]);
    if (overlap.rows.length) throw mismatch();
  }
  for (const {start,end,items} of plan.lines) {
    for (const item of items) {
      const id="mbr_"+requestHash({review:quote.id,start,application:item.application}).slice(0,32);
      if (revoke) {
        await c.query("update benefit_terms set revoked=1 where id=$1 and subject=$2 and kind='paid'",[id,subject]);
      } else {
        await c.query(`insert into benefit_terms(id,subject,application,kind,starts,ends,anchor_day,months,
          credits,storage_mib,storage_rate,recorded_ms) values($1,$2,$3,'paid',$4,$5,$6,1,$7,$8,$9,$10)`,
          [id,subject,item.application,start,end,quote.term.anchor,item.credits,item.storageMiB,item.storageRate,at]);
      }
    }
  }
}
