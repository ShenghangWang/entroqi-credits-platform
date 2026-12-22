import {freezeRefund} from '../referrals/safety.js';
import { RestrictedPurchase, type PurchaseApproval } from './restricted-purchase.js';
import { randomUUID } from 'node:crypto';
import { companyApplications } from '../company/registry.js';
import type { Database, DatabaseClient } from '../db/pool.js';
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../domain/errors.js';
import { VerifiedBundleSettlementWriter } from '../pricing/bundle-service.js';
import { active, json, VerifiedSettlementWriter, type CommercialPrincipal, type QuoteSnapshot, type VerifiedSettlement } from '../pricing/commercial-service.js';
import { orderNumberPattern, type CheckoutProvider, type PaymentOrder, type RefundOrder, type VerifiedPaymentNotice } from './alipay.js';

type QuoteKind = 'single' | 'bundle';
type State = 'awaiting' | 'closed' | 'paid' | 'refund_pending' | 'refunded';
type StoredOrder = Record<string, unknown> & {
  order_no: string; payment_mode: string; app_id: string; seller_id: string;
  quote_kind: QuoteKind; quote_id: string; issuer: string; subject: string; application: string;
  applications: string[] | string; terms_revision: string; amount_minor: string; quoted_at: number; created_at: number; expires_at: number;
  period_start: number; period_end: number; trade_no: string | null;
  notified_paid_at: number | null; paid_at: number | null; refund_ack: number; status: State;
};
type Quote = QuoteSnapshot & { applications?: string[]; periodStart: number; periodEnd: number };
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const reservedOrder = 'Active payment already covers one of the selected products';

function providerOrder(row: StoredOrder): PaymentOrder {
  return {
    orderNo: row.order_no, amountMinor: row.amount_minor, expiresAt: Number(row.expires_at),
    products: json(row.applications).map(app => companyApplications.find(entry => entry.application === app)!.name),
  };
}

function checkEvidence(row: StoredOrder, evidence: VerifiedPaymentNotice) {
  if (row.order_no !== evidence.orderNo || row.amount_minor !== evidence.amountMinor ||
      (row.trade_no !== null && row.trade_no !== evidence.tradeNo)) throw new ConflictError('Payment does not match the order');
}

export class AlipayOrders {
  private readonly single: VerifiedSettlementWriter;
  private readonly bundle: VerifiedBundleSettlementWriter;
  readonly restriction?: RestrictedPurchase;
  private readonly subjects: ReadonlySet<string>;

  constructor(private readonly db: Database, private readonly provider: CheckoutProvider,
    subjects: readonly string[], private readonly termsRevision: string, private readonly now = Date.now,
    approval?: PurchaseApproval) {
    if (!subjects.length || subjects.length > 32 ||
        subjects.some(subject => typeof subject !== 'string' || !/^[A-Za-z0-9_-]{1,191}$/.test(subject))) {
      throw new Error('A restricted checkout needs an explicit customer allowlist');
    }
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(termsRevision)) throw new Error('Checkout requires versioned service and refund terms');
    if (provider.merchant.mode === 'production') {
      if (subjects.length !== 1 || !approval) throw new Error('A single approved production purchase is required');
      this.restriction = new RestrictedPurchase(db, provider.merchant, subjects[0]!, termsRevision, approval, now);
    } else if (approval !== undefined) throw new Error('Production approval is invalid in the sandbox');
    this.subjects = new Set(subjects);
    const verify = () => Promise.reject(new Error('Use the trusted payment coordinator'));
    this.single = new VerifiedSettlementWriter(db, verify);
    this.bundle = new VerifiedBundleSettlementWriter(db, verify);
  }

  get mode() { return this.provider.merchant.mode; }

  private checkMerchant(row: StoredOrder) {
    const { mode, appId, sellerId } = this.provider.merchant;
    if (row.payment_mode !== mode || row.app_id !== appId || row.seller_id !== sellerId) {
      throw new ConflictError('Checkout order belongs to another merchant environment');
    }
    return row;
  }

  private async load(client: DatabaseClient, orderNo: string, lock = false) {
    if (!orderNumberPattern.test(orderNo)) throw new BadRequestError('Invalid checkout order reference');
    const row = (await client.query<StoredOrder>(
      'select * from alipay_subscription_orders where order_no=$1' + (lock ? ' for update' : ''), [orderNo],
    )).rows[0];
    if (!row) throw new NotFoundError('Checkout order unavailable');
    return this.checkMerchant(row);
  }

  private async quote(client: DatabaseClient, who: CommercialPrincipal, kind: QuoteKind, quoteId: string) {
    // The table comes from the trusted operation selector, never SQL input.
    const table = kind === 'single' ? 'commercial_quotes' : 'bundle_quotes';
    const record = (await client.query<{ snapshot: Quote | string }>(
      'select snapshot from ' + table + ' where id=$1 and issuer=$2 and subject=$3 for update', [quoteId, who.issuer, who.subject],
    )).rows[0];
    if (!record) throw new NotFoundError('Checkout quote unavailable');
    const quote = json(record.snapshot);
    if (kind === 'single' && (quote.application !== who.application || quote.bundleQuoteId || quote.terms?.schemaVersion !== 2)) {
      throw new NotFoundError('Checkout quote unavailable');
    }
    const applications = kind === 'single' ? [who.application] : quote.applications;
    if (!applications?.length || quote.currency !== 'CNY' || !/^[1-9]\d{0,12}$/.test(quote.amountMinor) ||
        applications.some(app => !companyApplications.some(entry => entry.application === app))) {
      throw new BadRequestError('Invalid subscription quote');
    }
    return { quote, applications };
  }

  async open(who: CommercialPrincipal, kind: QuoteKind, quoteId: string, termsRevision: string) {
    if (!this.subjects.has(who.subject)) throw new ForbiddenError('Checkout is restricted');
    if (!uuid.test(quoteId)) throw new BadRequestError('Invalid checkout quote');
    if (termsRevision !== this.termsRevision) throw new ConflictError('Read and accept the current checkout terms');
    this.restriction?.checkRequest(who, kind, quoteId);
    const { mode, appId, sellerId } = this.provider.merchant;
    const row = await this.db.withTransaction(async client => {
      // Serialize restricted retries on the same customer lock used during acceptance.
      if (this.restriction) await active(client, who);
      const { quote, applications } = await this.quote(client, who, kind, quoteId);
      if (this.restriction) await this.restriction.verifyOrder(client, quote);
      else await active(client, who);
      const now = this.now();
      const expiresAt = Math.floor(quote.expiresAt / 1000) * 1000;
      if (expiresAt <= now + 1000) throw new ConflictError('Checkout quote has expired');
      const previous = (await client.query<StoredOrder>(`select * from alipay_subscription_orders
        where payment_mode=$1 and quote_kind=$2 and quote_id=$3 for update`, [mode, kind, quoteId])).rows[0];
      if (previous) {
        this.checkMerchant(previous);
        if (previous.application !== who.application || previous.status !== 'awaiting' || previous.trade_no ||
            previous.terms_revision !== termsRevision) {
          throw new ConflictError('This checkout is already being processed');
        }
        return previous;
      }
      const overlap = await client.query(`select order_no from alipay_subscription_orders
        where issuer=$1 and subject=$2 and payment_mode=$3 and period_start<$4 and $5<period_end
        and json_overlaps(applications,cast($6 as JSON)) and status in ('awaiting','paid','refund_pending')
        limit 1 for update`, [who.issuer, who.subject, mode, quote.periodEnd, quote.periodStart, applications]);
      if (overlap.rows.length) throw new ConflictError(reservedOrder);
      const prefix = mode === 'sandbox' ? 'EQST' : 'EQPR';
      const orderNo = prefix + randomUUID().replaceAll('-', '');
      await client.query(`insert into alipay_subscription_orders
        (order_no,payment_mode,app_id,seller_id,quote_kind,quote_id,issuer,subject,application,applications,terms_revision,
         amount_minor,quoted_at,created_at,expires_at,period_start,period_end,status)
        values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'awaiting')`,
      [orderNo, mode, appId, sellerId, kind, quoteId, who.issuer, who.subject, who.application, applications, termsRevision,
        quote.amountMinor, quote.createdAt, now, expiresAt, quote.periodStart, quote.periodEnd]);
      return this.load(client, orderNo);
    });
    return { orderNo: row.order_no, url: this.provider.cashier(providerOrder(row)), mode };
  }

  async notify(fields: Readonly<Record<string, string>>) {
    const notice = this.provider.notification(fields);
    if (!notice) return;
    const pending = await this.db.withTransaction(async client => {
      const row = await this.load(client, notice.orderNo, true);
      checkEvidence(row, notice);
      if (row.status === 'closed') throw new ConflictError('Payment on a closed order requires reconciliation');
      if (row.status !== 'awaiting') return false;
      await client.query(`update alipay_subscription_orders set trade_no=$1,
        notified_paid_at=coalesce(notified_paid_at,$2) where order_no=$3`, [notice.tradeNo, notice.paidAt, row.order_no]);
      return true;
    });
    if (pending && await this.recover(notice.orderNo) === 'awaiting') throw new Error('Alipay payment needs a successful query');
  }

  async recover(orderNo: string): Promise<State> {
    const order = await this.load(this.db, orderNo);
    if (order.status === 'refund_pending') return this.refund(orderNo);
    if (order.status !== 'awaiting') return order.status;
    const lookup = await this.provider.trade(providerOrder(order), order.trade_no);
    if (lookup.state !== 'paid') {
      // A missing trade may be an unused cashier link. Fence it only after its
      // provider expiry. A received paid notice always takes precedence.
      if (lookup.state === 'waiting' || this.now() < Number(order.expires_at) + 60_000) return 'awaiting';
      return this.db.withTransaction<State>(async client => {
        const row = await this.load(client, orderNo, true);
        if (row.status !== 'awaiting' || row.trade_no) return row.status;
        await client.query("update alipay_subscription_orders set status='closed' where order_no=$1", [orderNo]);
        return 'closed';
      });
    }
    const trade = lookup.trade;
    return this.db.withTransaction(async client => {
      const row = await this.load(client, orderNo, true);
      checkEvidence(row, trade);
      if (row.status !== 'awaiting') return row.status;
      if (!row.trade_no && !trade.merchantConfirmed) throw new ConflictError('Signed merchant notification is required');
      const paidAt = row.notified_paid_at === null ? trade.paidAt : Number(row.notified_paid_at);
      if (paidAt === null || paidAt < Math.floor(Number(row.created_at) / 1000) * 1000 || paidAt >= Number(row.expires_at)) {
        throw new ConflictError('Alipay payment time needs reconciliation');
      }
      // Alipay records seconds. Two events in the opening second have no
      // observable millisecond ordering, so use the local order creation floor.
      await this.apply(client, row, trade.tradeNo, Math.max(paidAt, Number(row.created_at)), 'paid');
      return 'paid';
    });
  }

  // Private reconciliation only. Require evidence of closed refund/dispute
  // rights as well as a signed terminal trade. A paid callback cannot do this.
  async confirmFinality(orderNo:string,reference:string){
    if(!/^[a-zA-Z0-9_-]{8,96}$/.test(reference))throw new BadRequestError('Finality evidence required');
    const order=await this.load(this.db,orderNo);
    if(order.status!=='paid'||!order.trade_no||order.refund_ack)throw new ConflictError('Order unavailable');
    const lookup=await this.provider.trade(providerOrder(order),order.trade_no);
    if(lookup.state!=='paid'||!lookup.trade.finished)throw new ConflictError('Trade is not final');
    checkEvidence(order,lookup.trade);
    return this.db.withTransaction(async c=>{
      const latest=await this.load(c,orderNo,true);
      checkEvidence(latest,lookup.trade);
      const now=this.now();
      if(latest.status!=='paid'||latest.refund_ack||latest.trade_no!==order.trade_no||
        (!lookup.trade.merchantConfirmed&&latest.notified_paid_at===null))throw new ConflictError('Cannot confirm finality');
      const row=(await c.query<{final_reference:string|null}>(`select q.final_reference from referral_quotes q
        join referral_commissions s on s.quote_id=q.quote_id and s.entry_type='accrual'
        where q.quote_id=$1 and q.buyer=$2 and q.provider=$3 and q.sale_state='paid'
        and q.eligible_ms<=$4 and s.paid_minor=$5 for update`,
        [latest.quote_id,latest.subject,'alipay-'+this.mode,now,latest.amount_minor])).rows[0];
      if(!row||row.final_reference&&row.final_reference!==reference)throw new ConflictError('Commission ineligible for release');
      if(!row.final_reference)await c.query('update referral_quotes set final_ms=$1,final_reference=$2 where quote_id=$3',[now,reference,latest.quote_id]);
      return 'confirmed';
    });
  }

  async inspect(orderNo: string) {
    const row = await this.load(this.db, orderNo);
    return {orderNo: row.order_no, quoteId: row.quote_id, kind: row.quote_kind, mode: this.mode,
      applications: json(row.applications), currency: 'CNY', amountMinor: row.amount_minor,
      termsRevision: row.terms_revision, status: row.status, tradeNo: row.trade_no,
      paidAt: row.paid_at === null ? null : Number(row.paid_at)};
  }

  async refund(orderNo: string): Promise<State> {
    const row = await this.db.withTransaction(async client => {
      const order = await this.load(client, orderNo, true);
      if (order.status === 'awaiting' || order.status === 'closed') throw new ConflictError('Only a verified paid order can be refunded here');
      if (order.status === 'paid') {
        await freezeRefund(client,order.quote_id,this.now());
        await client.query("update alipay_subscription_orders set status='refund_pending' where order_no=$1", [orderNo]);
      }
      return order;
    });
    if (row.status === 'refunded') return row.status;
    const order: RefundOrder = { ...providerOrder(row), tradeNo: row.trade_no!, refundNo: row.order_no + 'R' };
    const acknowledged = Boolean(row.refund_ack);
    const alreadyRefunded = await this.provider.refundExists(order, acknowledged);
    if (!alreadyRefunded) {
      const changed = await this.provider.requestRefund(order);
      if (changed) await this.db.query('update alipay_subscription_orders set refund_ack=1 where order_no=$1', [row.order_no]);
      if (!await this.provider.refundExists(order, acknowledged || changed)) {
        throw new Error('Alipay refund awaits signed confirmation');
      }
    }
    return this.db.withTransaction<State>(async client => {
      const latest = await this.load(client, orderNo, true);
      if (latest.status !== 'refunded') {
        await this.apply(client, latest, order.tradeNo, Number(latest.paid_at), 'refunded');
      }
      return 'refunded';
    });
  }

  private async apply(client: DatabaseClient, row: StoredOrder, tradeNo: string, paidAt: number, state: VerifiedSettlement['state']) {
    const proof: VerifiedSettlement = {
      provider: 'alipay-' + row.payment_mode, eventId: state + ':' + tradeNo, paymentId: tradeNo,
      quoteId: row.quote_id, state, currency: 'CNY', amountMinor: row.amount_minor,
      paidAt, periodStart: Number(row.period_start), periodEnd: Number(row.period_end),
    };
    const writer = row.quote_kind === 'single' ? this.single : this.bundle;
    await writer.applyVerified(client, proof);
    await client.query('update alipay_subscription_orders set status=$1,trade_no=$2,paid_at=$3 where order_no=$4',
      [state, tradeNo, paidAt, row.order_no]);
  }
}
