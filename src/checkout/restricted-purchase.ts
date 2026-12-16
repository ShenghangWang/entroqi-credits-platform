import { COMPANY_ISSUER, companyApplications } from '../company/registry.js';
import type { Database, DatabaseClient } from '../db/pool.js';
import { ConflictError, ForbiddenError } from '../domain/errors.js';
import { requestHash } from '../http/request-hash.js';
import { active, CommercialService, json, type CommercialPrincipal, type QuoteSnapshot } from '../pricing/commercial-service.js';
import { calendarPeriodEnd, planDefinition, validateSubscriptionTerms } from '../pricing/subscription-terms.js';
import type { Merchant } from './alipay.js';

export type PurchaseApproval = {
  quoteId: string;
  priceVersionId: string;
  admission: 'open' | 'closed';
};

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const product = companyApplications.find(app => app.application === 'simulation')!.priceProductCode;
const monthly = planDefinition(product, 1);
// One slot for the entire dedicated database, independent of the process,
// configuration, buyer or order status. It must survive refunds and restarts.
const slot = ['restricted-alipay-production', '00000000-0000-0000-0000-000000000001'];
type Reservation = { key: string; snapshotHash: string };
type Row = { request_hash: string; response: string | Reservation | null };

export class RestrictedPurchase {
  readonly approval: Readonly<PurchaseApproval>;
  private readonly fingerprint: string;

  constructor(private db: Database, merchant: Merchant, private subject: string,
    termsRevision: string, approval: PurchaseApproval, private now: () => number) {
    if (!approval || Object.keys(approval).sort().join(',') !== 'admission,priceVersionId,quoteId' ||
        typeof approval.quoteId !== 'string' || !uuid.test(approval.quoteId) ||
        typeof approval.priceVersionId !== 'string' || !uuid.test(approval.priceVersionId) ||
        !['open', 'closed'].includes(approval.admission)) {
      throw new Error('An exact production purchase approval is required');
    }
    this.approval = Object.freeze({...approval});
    this.fingerprint = requestHash({ merchant, subject, termsRevision, quoteId: approval.quoteId,
      priceVersionId: approval.priceVersionId });
  }

  checkRequest(who: CommercialPrincipal, kind: string, quoteId: string) {
    if (this.approval.admission !== 'open' || who.issuer !== COMPANY_ISSUER || who.subject !== this.subject ||
        who.application !== 'simulation' || kind !== 'single' || quoteId !== this.approval.quoteId) {
      throw new ForbiddenError('Only the approved purchase is available');
    }
  }

  private async reservation(client: DatabaseClient) {
    const row = (await client.query<Row>(
      'select request_hash,response from pricing_actions where actor_id=$1 and idempotency_key=$2 for update', slot,
    )).rows[0];
    if (!row || row.request_hash !== this.fingerprint) throw new ConflictError('Purchase approval mismatch');
    return row.response && json(row.response);
  }

  private async validate(client: DatabaseClient, quote: QuoteSnapshot) {
    const terms = validateSubscriptionTerms(quote.terms);
    const start = quote.periodStart;
    if (quote.quoteId !== this.approval.quoteId || quote.priceVersionId !== this.approval.priceVersionId ||
        quote.issuer !== COMPANY_ISSUER || quote.subject !== this.subject || quote.application !== 'simulation' ||
        quote.productCode !== product || quote.planCode !== monthly.planCode || quote.bundleQuoteId !== undefined ||
        quote.amountMinor !== '4900' || quote.currency !== 'CNY' || terms.intervalMonths !== 1 ||
        !terms.available || terms.trial.enabled || !start || start > quote.createdAt ||
        quote.calendarAnchorDay !== new Date(start).getUTCDate() || quote.periodEnd !== calendarPeriodEnd(start, 1) ||
        quote.expiresAt <= this.now()) {
      throw new ConflictError('Only the approved first monthly subscription is available');
    }
    const prior = await client.query(
      `select g.id from commercial_grants g join commercial_quotes q on g.quote_id=q.id
       where q.issuer=$1 and q.subject=$2 and q.application=$3 limit 1 for update`,
      [quote.issuer, quote.subject, quote.application]);
    if (prior.rows.length) throw new ConflictError('Repeat purchases are disabled');
  }

  async accept(who: CommercialPrincipal, version: string, price: string, key: string) {
    this.checkRequest(who, 'single', this.approval.quoteId);
    if (price !== this.approval.priceVersionId || !uuid.test(key)) throw new ForbiddenError('Unapproved offer or request');
    return this.db.withTransaction(async client => {
      await active(client, who);
      await client.query(
        'insert into pricing_actions(actor_id,idempotency_key,request_hash,response) values($1,$2,$3,NULL) on duplicate key update actor_id=actor_id',
        [...slot, this.fingerprint]);
      const prior = await this.reservation(client);
      if (prior && prior.key !== key) throw new ConflictError('Another quote was already accepted');
      const quote = await new CommercialService(this.db, this.now).quoteInTransaction(
        client, who, version, price, key, undefined, this.approval.quoteId);
      await this.validate(client, quote);
      const snapshotHash = requestHash(quote);
      if (prior) {
        if (prior.snapshotHash !== snapshotHash) throw new ConflictError('Accepted quote changed');
      } else {
        await client.query('update pricing_actions set response=$3 where actor_id=$1 and idempotency_key=$2',
          [...slot, { key, snapshotHash }]);
      }
      return quote;
    });
  }

  async verifyOrder(client: DatabaseClient, quote: QuoteSnapshot) {
    const prior = await this.reservation(client);
    if (!prior || prior.snapshotHash !== requestHash(quote)) throw new ConflictError('Approved quote required');
    await this.validate(client, quote);
  }
}
