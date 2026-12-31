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

it('admits one pinned first purchase across racing requests and restarts, then reconciles after admission closes', async () => {
  const buyer = {application:'simulation', issuer:COMPANY_ISSUER, subject:randomUUID()};
  const merchant = {mode:'production' as const, appId:'1123456789012345',sellerId:'2088000000000001'};
  const tradeNo = '20261214000000123456';
  let available = false;
  let disconnect = true;
  const signedOrders: string[] = [];
  const provider: CheckoutProvider = {
    merchant,
    cashier(order) {
      signedOrders.push(order.orderNo);
      if (disconnect) { disconnect=false; throw new Error('Lost first cashier response'); }
      return 'https://example.test/cashier/' + order.orderNo;
    },
    notification(fields) {
      return {orderNo:fields.out_trade_no!,tradeNo,amountMinor:'4900',paidAt:time()};
    },
    trade(order) {
      if (!available) return Promise.reject(new Error('Query unavailable'));
      return Promise.resolve({state:'paid',trade:{orderNo:order.orderNo,tradeNo,paidAt:time(),amountMinor:'4900',merchantConfirmed:false}});
    },
    requestRefund() { return Promise.resolve(true); },
    refundExists() { return Promise.resolve(true); },
  };
  const catalog = new SubscriptionCatalog(db,time), base = companyApplications[0]!.priceProductCode;
  async function publish(amount:string, months:1|12) {
    const plan = planDefinition(base, months);
    const head = await new PricingCatalog(db,time).history(plan.planCode);
    const draft = await catalog.createDraft('restricted-checkout-fixture',randomUUID(),{
      productCode:base,label:'Disposable first purchase',billingType:'subscription',unit:plan.unit,
      price:amount,expectedRevision:head.revision,scenario:scenario({retailPrice:amount}),validUntil:time()+86_400_000,
      evidenceNote:'Disposable first-purchase approval and calendar checks',terms:{
        schemaVersion:2,model:'subscription',intervalMonths:months,available:true,trial:{enabled:false,days:0},renewal:'manual',
      },
    });
    const price = String(draft.priceVersionId);
    await catalog.publish('restricted-checkout-fixture',randomUUID(),base,months,price,head.publishedPriceId,'Disposable price');
    return price;
  }
  const wrong = await publish('49.01',1), annual = await publish('49.00',12);
  const pin = {quoteId:randomUUID(),priceVersionId:wrong,admission:'open' as const};
  function make(approval:NonNullable<ConstructorParameters<typeof AlipayOrders>[5]>) {
    return new AlipayOrders(db,provider,[buyer.subject],revision,time,approval);
  }
  expect(()=>new AlipayOrders(db,provider,[buyer.subject],revision,time)).toThrow(/single approved/);
  expect(()=>new AlipayOrders(db,provider,[buyer.subject,stranger],revision,time,pin)).toThrow(/single approved/);
  expect(()=>make({...pin,quoteId:'*'})).toThrow(/approval/);
  expect(()=>make({...pin,priceVersionId:'*'})).toThrow(/approval/);
  const clients = credentials.map(c=>({...c,permissions:[...c.permissions,'bundles' as const]}));
  const first = make(pin);
  const app = await buildPrivateApp(db,clients,[],[],undefined,first);
  const headers = (index=0)=>({authorization:'Bearer '+clients[index]!.token});
  const post = (server: typeof app,url:string,payload:Record<string,unknown>,index=0)=>
    server.inject({method:'POST',url,headers:headers(index),payload});
  try {
    for (const [index] of clients.entries()) {
      expect((await post(app,'/v1/customer',{action:'provision',subject:buyer.subject},index)).statusCode).toBe(200);
    }
    for (const priceVersionId of [wrong,annual]) {
      await expect(make({...pin,priceVersionId}).restriction!.accept(buyer,'v1',priceVersionId,randomUUID())).rejects.toThrow(/first monthly/);
    }
    expect((await db.query('select id from commercial_quotes where subject=$1',[buyer.subject])).rows).toHaveLength(0);
    const price = await publish('49.00',1);
    const approval = {...pin,priceVersionId:price};
    const orders=make(approval);
    const server=await buildPrivateApp(db,clients,[],[],undefined,orders);
    const quote = (key:string,index=0,changes:Record<string,unknown>={})=>post(server,'/v1/commercial',
      {action:'quote',idempotencyKey:key,subject:buyer.subject,version:'v1',expectedPriceVersionId:price,...changes},index);
    const open = (changes:Record<string,unknown>={},index=0)=>post(server,'/v1/checkout/orders',
      {kind:'single',quoteId:pin.quoteId,subject:buyer.subject,termsRevision:revision,...changes},index);
    const closed=make({...approval,admission:'closed'});
    const callback=buildAlipayCallback(closed,route);
    try {
      for (const index of [1,2]) {
        expect((await quote(randomUUID(),index)).statusCode).toBe(403);
        expect((await open({},index)).statusCode).toBe(403);
      }
      expect((await quote(randomUUID(),0,{subject:stranger})).statusCode).toBe(403);
      expect((await quote(randomUUID(),0,{expectedPriceVersionId:annual})).statusCode).toBe(403);
      expect((await post(server,'/v1/bundles',{action:'quote',subject:buyer.subject,applications:['simulation','atlas-ai'],
        intervalMonths:1,expectedFingerprint:'a'.repeat(64),idempotencyKey:randomUUID()})).statusCode).toBe(403);
      expect((await open({kind:'bundle'})).statusCode).toBe(403);
      expect((await open({subject:stranger})).statusCode).toBe(403);
      expect((await open({quoteId:randomUUID()})).statusCode).toBe(403);
      expect((await open({termsRevision:'unapproved'})).statusCode).toBe(409);
      expect((await open()).statusCode).toBe(404);
      expect(signedOrders).toHaveLength(0);
      const keys=Array.from({length:5},()=>randomUUID());
      const race=await Promise.all(keys.map(key=>quote(key)));
      expect(race.map(r=>r.statusCode).sort()).toEqual([200,409,409,409,409]);
      const winner=keys[race.findIndex(r=>r.statusCode===200)]!;
      const retry=await quote(winner);
      expect(retry.json()).not.toHaveProperty('usagePolicyRevision');
      expect(retry.json()).toMatchObject({quoteId:pin.quoteId,amountMinor:'4900',priceVersionId:price,application:'simulation'});
      expect((await db.query('select id from commercial_quotes where subject=$1',[buyer.subject])).rows).toHaveLength(1);
      await expect(make({...approval,quoteId:randomUUID()}).restriction!.accept(buyer,'v1',price,randomUUID()))
        .rejects.toThrow(/approval mismatch/);
      expect((await open()).statusCode).toBe(503);
      const opened=await Promise.all([open(),open(),open()]);
      expect(opened.map(r=>r.statusCode)).toEqual([200,200,200]);
      const orderNo=opened[0].json<{orderNo:string}>().orderNo;
      expect(new Set(signedOrders)).toEqual(new Set([orderNo]));
      expect((await db.query('select order_no from alipay_subscription_orders where subject=$1',[buyer.subject])).rows).toHaveLength(1);
      await expect(closed.open(buyer,'single',pin.quoteId,revision)).rejects.toThrow(/approved purchase/);
      await expect(closed.restriction!.accept(buyer,'v1',price,winner)).rejects.toThrow(/approved purchase/);
      const notify=()=>callback.inject({method:'POST',url:route,headers:{'content-type':'application/x-www-form-urlencoded'},
        payload:new URLSearchParams({out_trade_no:orderNo}).toString()});
      expect((await notify()).statusCode).toBe(503);
      const commercial=new CommercialService(db,time);
      expect((await commercial.access(buyer,'v1')).entitled).toBe(false);
      available=true;
      const restarted=make({...approval,admission:'closed'});
      const results=await Promise.all([notify(),notify(),restarted.recover(orderNo)]);
      expect(results.map(r=>typeof r==='string'?r:r.body)).toEqual(['success','success','paid']);
      expect((await db.query('select id from commercial_grants where quote_id=$1',[pin.quoteId])).rows).toHaveLength(1);
      expect((await commercial.access(buyer,'v1')).basis).toBe('paid');
      expect((await quote(randomUUID())).statusCode).toBe(409);
      expect((await open()).statusCode).toBe(409);
      expect(await restarted.refund(orderNo)).toBe('refunded');
      expect((await notify()).body).toBe('success');
      expect((await quote(winner)).statusCode).toBe(409);
      expect((await commercial.access(buyer,'v1')).entitled).toBe(false);
      expect((await restarted.inspect(orderNo)).status).toBe('refunded');
    } finally { await callback.close(); await server.close(); }
  } finally { await app.close(); }
});
