import { randomUUID } from "node:crypto";
import { COMPANY_ISSUER, companyApplications } from "../company/registry.js";
import type { Database, DatabaseClient } from "../db/pool.js";
import { ConflictError, ForbiddenError } from "../domain/errors.js";
import { requestHash } from "../http/request-hash.js";
import { active, json, type CommercialPrincipal } from "../pricing/commercial-service.js";
import { tradeNumberPattern, type CheckoutProvider, type PaymentOrder, type VerifiedPaymentNotice } from "./alipay.js";
import { PrepaidLedger } from "./prepaid-ledger.js";
import { lockedReview, verifyCurrentOffer } from "./prepaid-reviews.js";

// No public handler. Admission is an operator decision over one existing consent,
// never a quote, amount, principal or permission supplied in a callback.
export interface MembershipApproval {
  subject: string;
  quoteId: string;
  versionId: string;
  termsVersion: string;
  proof: string;
  admission: "open" | "closed";
}
type PostedFee = { minor: number; posting: "withheld" | "debited"; debitRef?: string };
export interface DepositEvidence {
  statement: {
    currency: "CNY"; status: "posted"; sellerId: string; orderNo: string; tradeNo: string; amountMinor: number;
    payoutRef: string; lines: number; processingFee: PostedFee; payoutFee: PostedFee; payoutMinor: number;
  };
  credit: {
    currency: "CNY"; status: "cleared"; sameCompany: true; payoutRef: string; bankRef: string;
    valueAt: number; amountMinor: number;
  };
  feeDebits: {ref: string; minor: number; status: "posted"}[];
}
type Order = PaymentOrder & { createdAt: number; notice?: VerifiedPaymentNotice };
type Slot = { request_hash: string; response: Order | string | null };
const key = ["restricted-membership-sandbox", "00000000-0000-0000-0000-000000000001"];
const mismatch = () => new ConflictError("The approved membership payment requires review");
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export class RestrictedMembershipOrder {
  private readonly approval: Readonly<MembershipApproval>;
  private readonly buyer: CommercialPrincipal;
  private readonly fingerprint: string;

  constructor(private db: Database, private provider: CheckoutProvider, input: MembershipApproval,
    private now: () => number = Date.now) {
    const { subject, quoteId, versionId, termsVersion, proof, admission } = input;
    if (provider.merchant.mode !== "sandbox" || !["open", "closed"].includes(admission) ||
        ![subject, quoteId, versionId, termsVersion, proof].every(v => typeof v === "string" && v.length > 0) ||
        !uuid.test(quoteId) || !uuid.test(versionId) || !/^[0-9a-f]{64}$/.test(proof)) throw mismatch();
    this.approval = Object.freeze({...input});
    this.buyer = {issuer: COMPANY_ISSUER, application: "simulation", subject};
    this.fingerprint = this.binding();
  }

  private binding() {
    const {subject, quoteId, versionId, termsVersion, proof} = this.approval;
    return requestHash({subject, quoteId, versionId, termsVersion, proof, merchant: this.provider.merchant});
  }

  private async lock(c: DatabaseClient, opening: boolean): Promise<Order> {
    if (this.binding() !== this.fingerprint) throw mismatch();
    if (opening) {
      await active(c, this.buyer);
      await c.query(`insert into pricing_actions(actor_id,idempotency_key,request_hash,response)
        values($1,$2,$3,NULL) on duplicate key update actor_id=actor_id`, [...key, this.fingerprint]);
    }
    const slot = (await c.query<Slot>(
      "select request_hash,response from pricing_actions where actor_id=$1 and idempotency_key=$2 for update", key)).rows[0];
    if (!slot || slot.request_hash !== this.fingerprint) throw mismatch();
    const approval = this.approval;
    const {quote, proof, row, acceptedAt} = await lockedReview(c, this.buyer, approval.quoteId);
    const line = quote.term.lines[0];
    if (acceptedAt === null || proof !== approval.proof || quote.versionId !== approval.versionId ||
        quote.termsVersion !== approval.termsVersion || !quote.firstPurchase || quote.currency !== "CNY" ||
        quote.term.months !== 1 || quote.term.lines.length !== 1 || quote.term.start !== quote.offeredAt ||
        quote.offsetMinor !== 0 || quote.term.totalMinor !== 2000 || line?.baseMinor !== 2000 || line.paidMinor !== 2000 || line.reward !== null ||
        quote.policy.commissionBps !== 0 || quote.applications.length !== companyApplications.length ||
        companyApplications.some(p => !quote.applications.includes(p.application))) throw mismatch();
    const now = this.now();
    const expiresAt = Math.floor(quote.expiresAt / 1000) * 1000;
    if (opening) {
      if (row.payment_ref || row.cancelled_ms || acceptedAt > now || now + 1000 >= expiresAt) throw mismatch();
      await verifyCurrentOffer(c, this.buyer, quote, now, true);
      const allocation = (await c.query<{allocation: object | string}>(
        "select allocation from membership_funding where review_id=$1 for share", [quote.id])).rows[0];
      if (!allocation || requestHash(json(allocation.allocation)) !== quote.fingerprint) throw mismatch();
    }
    const products = companyApplications.map(p => p.name);
    if (slot.response !== null) {
      const saved = json<Order>(slot.response);
      if (!/^EQST[0-9a-f]{32}$/.test(saved.orderNo) || saved.amountMinor !== "2000" ||
          !Number.isSafeInteger(saved.createdAt) || saved.createdAt < acceptedAt || saved.createdAt >= expiresAt ||
          saved.expiresAt !== expiresAt || requestHash(saved.products) !== requestHash(products)) throw mismatch();
      return saved;
    }
    if (!opening) throw mismatch();
    const order = {orderNo:"EQST" + randomUUID().replaceAll("-", ""), createdAt:now, expiresAt, amountMinor:"2000", products};
    await c.query("update pricing_actions set response=$3 where actor_id=$1 and idempotency_key=$2", [...key, order]);
    return order;
  }

  async open(who: CommercialPrincipal, quoteId: string) {
    if (this.approval.admission !== "open" || quoteId !== this.approval.quoteId || who.subject !== this.buyer.subject ||
        who.issuer !== this.buyer.issuer || who.application !== this.buyer.application) throw new ForbiddenError("Unapproved membership order");
    const order = await this.db.withTransaction(c => this.lock(c, true));
    if (order.notice) throw mismatch();
    return {orderNo:order.orderNo, cashier:this.provider.cashier(order)};
  }

  async notify(fields: Readonly<Record<string, string>>) {
    const notice = this.provider.notification(fields);
    if (!notice) return "ignored";
    return this.confirm(notice);
  }

  async recover() { return this.confirm(null); }

  // Match protected, operator-verified extracts only. Arithmetic does not
  // authenticate bank records, authorize a payout or advance a release flag.
  async reconcile({statement, credit, feeDebits}: DepositEvidence) {
    return this.db.withTransaction(async c => {
      const order = await this.lock(c, false);
      const {row} = await lockedReview(c, this.buyer, this.approval.quoteId);
      const validRef = (ref:unknown) => typeof ref === "string" && ref.length <= 160 && ref.trim().length > 0;
      if (!row.paid_ms || row.cancelled_ms || !order.notice || order.notice.tradeNo !== statement.tradeNo ||
          row.payment_ref !== "alipay-sandbox-" + statement.tradeNo || order.orderNo !== statement.orderNo ||
          statement.sellerId !== this.provider.merchant.sellerId || statement.status !== "posted" || statement.lines !== 1 ||
          statement.currency !== "CNY" || credit.currency !== "CNY" || statement.amountMinor !== Number(order.amountMinor) ||
          credit.status !== "cleared" || credit.sameCompany !== true || !validRef(credit.bankRef) ||
          !validRef(credit.payoutRef) || credit.payoutRef !== statement.payoutRef ||
          !Number.isSafeInteger(credit.valueAt) || credit.valueAt < Number(row.paid_ms) || credit.valueAt > this.now()) throw mismatch();
      const used = new Set<string>();
      let withheld = 0, separatelyDebited = 0;
      for (const fee of [statement.processingFee, statement.payoutFee]) {
        if (!Number.isSafeInteger(fee.minor) || fee.minor < 0 || fee.minor >= statement.amountMinor) throw mismatch();
        if (fee.posting === "withheld" && fee.debitRef === undefined) {
          withheld += fee.minor;
        } else if (fee.posting === "debited" && fee.minor && fee.debitRef && validRef(fee.debitRef) && !used.has(fee.debitRef) &&
          fee.debitRef !== credit.bankRef && feeDebits.some(d => d.ref === fee.debitRef && d.minor === fee.minor && d.status === "posted")) {
          used.add(fee.debitRef);
          separatelyDebited += fee.minor;
        } else throw mismatch();
      }
      const deposit = statement.amountMinor - withheld;
      if (used.size !== feeDebits.length || deposit <= separatelyDebited || deposit !== statement.payoutMinor ||
          deposit !== credit.amountMinor) throw mismatch();
      return {grossMinor:statement.amountMinor, withheldMinor:withheld, bankCreditMinor:deposit,
        separateDebitsMinor:separatelyDebited, netMinor:deposit-separatelyDebited};
    });
  }

  private async confirm(incoming: VerifiedPaymentNotice | null) {
    // Persist only verified correlation before the network query. A later
    // recovery can still identify the merchant if the query omits seller_id.
    const order = await this.db.withTransaction(async c => {
      const saved = await this.lock(c, false);
      if (!incoming) return saved;
      if (incoming.orderNo !== saved.orderNo || incoming.amountMinor !== saved.amountMinor ||
          !tradeNumberPattern.test(incoming.tradeNo) || (saved.notice && saved.notice.tradeNo !== incoming.tradeNo) ||
          (incoming.paidAt !== null && (!Number.isSafeInteger(incoming.paidAt) ||
           incoming.paidAt < Math.floor(saved.createdAt / 1000) * 1000 || incoming.paidAt >= saved.expiresAt ||
           incoming.paidAt > this.now() || (saved.notice?.paidAt != null && incoming.paidAt !== saved.notice.paidAt)))) throw mismatch();
      if (!saved.notice || (saved.notice.paidAt === null && incoming.paidAt !== null)) {
        saved.notice = incoming;
        await c.query("update pricing_actions set response=$3 where actor_id=$1 and idempotency_key=$2", [...key, saved]);
      }
      return saved;
    });
    const notice = order.notice;
    // Do not hold a database transaction during the signed provider query.
    const result = await this.provider.trade(order, notice?.tradeNo ?? null);
    if (result.state !== "paid") {
      if (notice) throw mismatch();
      return result.state;
    }
    const {trade} = result;
    if (trade.orderNo !== order.orderNo || trade.amountMinor !== order.amountMinor ||
        (!trade.merchantConfirmed && !notice) || (notice && (trade.tradeNo !== notice.tradeNo ||
        (trade.paidAt !== null && notice.paidAt !== null && trade.paidAt !== notice.paidAt)))) throw mismatch();
    const paid = trade.paidAt ?? notice?.paidAt;
    if (paid == null || !Number.isSafeInteger(paid) || paid < Math.floor(order.createdAt / 1000) * 1000 ||
        paid >= order.expiresAt || !tradeNumberPattern.test(trade.tradeNo)) throw mismatch();
    const resultReceipt = await new PrepaidLedger(this.db, this.now).record(this.buyer, {
      id:this.approval.quoteId, currency:"CNY", reference:"alipay-sandbox-" + trade.tradeNo,
      amountMinor:2000, paidAt:Math.max(paid, order.createdAt), conflictReview:"excluded",
    });
    return resultReceipt.replay ? "already_recorded" : "recorded";
  }
}
