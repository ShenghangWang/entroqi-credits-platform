import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import mysql, { type Connection } from 'mysql2/promise';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { CheckoutProvider, PaymentOrder } from '../src/checkout/alipay.js';
import { AlipayOrders } from '../src/checkout/orders.js';
import { buildAlipayCallback } from '../src/checkout/runtime.js';
import { companyApplications, COMPANY_ISSUER } from '../src/company/registry.js';
import { loadEnv } from '../src/config/env.js';
import { createDatabase } from '../src/db/pool.js';
import { buildPrivateApp, type ServiceCredential } from '../src/private-api.js';
import { PricingCatalog } from '../src/pricing/catalog.js';
import { CommercialService } from '../src/pricing/commercial-service.js';
import { SubscriptionCatalog } from '../src/pricing/subscription-catalog.js';
import { planDefinition } from '../src/pricing/subscription-terms.js';
import { scenario } from './pricing-fixtures.js';

const env = loadEnv();
if (!/(?:^|_)tests?(?:_|$)/.test(env.mysql.database)) throw new Error('Checkout tests require a disposable MySQL database');
const db = createDatabase(env);
const subject = randomUUID(), stranger = randomUUID(), revision = 'fixture-terms-v1';
const require = createRequire(import.meta.url);
const {registerCompanyApplications} = require('../scripts/register-company-apps.cjs') as {registerCompanyApplications: (db: Connection) => Promise<void>};
const credentials: ServiceCredential[] = companyApplications.map((app,index) => ({
  application: app.application, issuer: COMPANY_ISSUER, token: String(index + 1).repeat(43),
  identityMode: 'company', onboarding: 'self_service', permissions: ['provision','commercial','checkout'],
}));
const buyer = { application: 'simulation', issuer: COMPANY_ISSUER, subject };
const clock = {now: Date.now()};
const time = () => clock.now;
const route = '/alipay-sandbox/' + 'a'.repeat(32);

async function resetFixture(connection: Connection) {
  const [rows] = await connection.query<mysql.RowDataPacket[]>(
    "select table_name from information_schema.tables where table_schema=database() and table_type='BASE TABLE' and table_name<>'schema_migrations'",
  );
  await connection.query('set foreign_key_checks=0');
  try {
    for (const row of rows) {
      const table = String(row.TABLE_NAME ?? row.table_name);
      if (!/^[a-z0-9_]+$/.test(table)) throw new Error('Unexpected fixture table');
      await connection.query('delete from ' + table);
    }
  } finally { await connection.query('set foreign_key_checks=1'); }
}

beforeAll(async () => {
  const connection = await mysql.createConnection(env.mysql);
  try {
    await resetFixture(connection);
    await registerCompanyApplications(connection);
  } finally { await connection.end(); }
});
afterAll(async () => {
  const connection = await mysql.createConnection(env.mysql);
  try { await resetFixture(connection); } finally { await connection.end(); await db.close(); }
});

it('persists the accepted quote, retries trusted payment and refund, and grants only the purchased app', async () => {
  const known = new Map<string,{tradeNo: string; amountMinor: string; paidAt: number}>();
  const refunded = new Set<string>(), calls: string[] = [];
  let queryAvailable = false;
  const provider: CheckoutProvider = {
    merchant: {mode: 'sandbox', appId: '1234567890123456', sellerId: '2088000000000000'},
    cashier(order: PaymentOrder) { return 'https://example.test/cashier/' + order.orderNo; },
    notification(fields) {
      const orderNo = fields.out_trade_no!;
      if (fields.signed !== 'fixture' || !fields.trade_no || !fields.amount_minor) throw new Error('Unverified');
      return {orderNo, tradeNo: fields.trade_no, amountMinor: fields.amount_minor, paidAt: time()};
    },
    trade(order) {
      if (!queryAvailable) return Promise.reject(new Error('Temporary provider outage'));
      const trade = known.get(order.orderNo);
      return Promise.resolve(trade ? {state: 'paid', trade: {orderNo: order.orderNo, ...trade, merchantConfirmed: false}} :
        {state: 'not_found'});
    },
    requestRefund(order) {
      calls.push(order.refundNo);
      refunded.add(order.refundNo);
      return Promise.reject(new Error('Connection lost after provider committed the refund'));
    },
    refundExists(order) { return Promise.resolve(refunded.has(order.refundNo)); },
  };
  const orders = new AlipayOrders(db, provider, [subject, stranger], revision, time);
  const privateApp = await buildPrivateApp(db, credentials, [], [], undefined, orders);
  const callback = buildAlipayCallback(orders, route);
  const authorization = 'Bearer ' + credentials[0]!.token;
  const checkout = (quoteId: string, overrides: Record<string, unknown> = {}) => privateApp.inject({
    method: 'POST', url: '/v1/checkout/orders', headers: {authorization}, payload: {
      subject, quoteId, kind: 'single', termsRevision: revision, ...overrides,
    },
  });
  const notice = (orderNo: string, tradeNo: string, amount = '10000') => callback.inject({
    method: 'POST', url: route, headers: {'content-type':'application/x-www-form-urlencoded'},
    payload: new URLSearchParams({signed:'fixture',out_trade_no:orderNo,trade_no:tradeNo,amount_minor:amount}).toString(),
  });
  try {
    for (const entry of credentials) {
      expect((await privateApp.inject({method: 'POST', url: '/v1/customer', headers: {authorization:'Bearer '+entry.token},
        payload: {action:'provision',subject}})).statusCode).toBe(200);
    }
    const base = companyApplications[0]!.priceProductCode, definition = planDefinition(base, 1);
    const catalog = new SubscriptionCatalog(db, time);
    const head = await new PricingCatalog(db, time).history(definition.planCode);
    const draft = await catalog.createDraft('alipay-checkout-fixture', randomUUID(), {
      productCode: base, label: 'Disposable checkout subscription', billingType: 'subscription', unit: definition.unit,
      price:'100.00', expectedRevision:head.revision, scenario:scenario({retailPrice:'100.00'}), validUntil:time()+86_400_000,
      evidenceNote:'Fixture cost review for the Alipay checkout integration', terms:{
        schemaVersion:2, model:'subscription', intervalMonths:1, available:true, trial:{enabled:false,days:0}, renewal:'manual',
      },
    });
    const price = String(draft.priceVersionId);
    await catalog.publish('alipay-checkout-fixture', randomUUID(), base, 1, price, head.publishedPriceId, 'Disposable price');
    const commercial = new CommercialService(db,time);
    const quote = await commercial.quote(buyer,'current',price,randomUUID());
    expect((await checkout(quote.quoteId,{subject:stranger})).statusCode).toBe(404);
    expect((await checkout(quote.quoteId,{termsRevision:'obsolete'})).statusCode).toBe(409);
    expect((await checkout(quote.quoteId,{amountMinor:'1'})).statusCode).toBe(400);
    const opened = await checkout(quote.quoteId);
    expect(opened.statusCode).toBe(200);
    const {orderNo} = opened.json<{orderNo:string}>();
    expect((await checkout(quote.quoteId)).json()).toMatchObject({orderNo});
    const duplicate = await commercial.quote(buyer,'current',price,randomUUID());
    expect((await checkout(duplicate.quoteId)).statusCode).toBe(409);
    expect(await commercial.access(buyer,'current')).toMatchObject({entitled:false});
    const tradeNo = '20261208000000123456';
    expect((await notice(orderNo,tradeNo,'1')).statusCode).toBe(409);
    expect((await notice(orderNo,tradeNo)).statusCode).toBe(503);
    expect(await commercial.access(buyer,'current')).toMatchObject({entitled:false});
    known.set(orderNo,{tradeNo,amountMinor:quote.amountMinor,paidAt:time()});
    queryAvailable = true;
    const restarted = new AlipayOrders(db,provider,[subject],revision,time);
    expect(await restarted.recover(orderNo)).toBe('paid');
    expect(await restarted.inspect(orderNo)).toMatchObject({quoteId:quote.quoteId,amountMinor:'10000',tradeNo,
      status:'paid',termsRevision:revision,applications:['simulation']});
    expect((await notice(orderNo,tradeNo)).body).toBe('success');
    expect((await db.query('select id from commercial_grants where quote_id=$1',[quote.quoteId])).rows).toHaveLength(1);
    expect(await commercial.access(buyer,'current')).toMatchObject({entitled:true});
    expect(await commercial.access({...buyer,application:'atlas-ai'},'current')).toMatchObject({entitled:false});

    clock.now += 3000;
    const renewal = await commercial.quote(buyer,'current',price,randomUUID());
    expect(renewal.periodStart).toBe(quote.periodEnd);
    const renewalOpened = await checkout(renewal.quoteId);
    expect(renewalOpened.statusCode).toBe(200);
    const renewalOrder = renewalOpened.json<{orderNo:string}>().orderNo;
    const renewalTrade = '20261208000000123457';
    expect(renewalOrder).not.toBe(orderNo);
    known.set(renewalOrder,{tradeNo:renewalTrade,amountMinor:renewal.amountMinor,paidAt:time()});
    await expect(restarted.recover(renewalOrder)).rejects.toThrow(/Signed merchant notification/);
    expect((await notice(renewalOrder,renewalTrade)).body).toBe('success');
    await expect(restarted.refund(renewalOrder)).rejects.toThrow(/Connection lost/);
    expect(await restarted.recover(renewalOrder)).toBe('refunded');
    await expect(restarted.refund(orderNo)).rejects.toThrow(/Connection lost/);
    expect(await restarted.recover(orderNo)).toBe('refunded');
    expect(calls).toEqual([renewalOrder + 'R',orderNo + 'R']);
    expect((await notice(orderNo,tradeNo)).body).toBe('success');
    expect(await commercial.access(buyer,'current')).toMatchObject({entitled:false});
    expect((await db.query('select status from commercial_grants where quote_id in ($1,$2)',[quote.quoteId,renewal.quoteId])).rows)
      .toEqual([{status:'refunded'},{status:'refunded'}]);
  } finally { await callback.close(); await privateApp.close(); }
});
