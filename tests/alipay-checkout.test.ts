import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Database } from '../src/db/pool.js';
import { loadEnv } from '../src/config/env.js';
import { configuredAlipay } from '../src/checkout/runtime.js';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { expect, it } from 'vitest';
import { createAlipayProvider, gateways, parseAlipayForm } from '../src/checkout/alipay.js';

it('uses the official SDK to sign a sandbox cashier and verify exact merchant notifications', () => {
  const keys = () => generateKeyPairSync('rsa', {modulusLength: 2048, privateKeyEncoding: {type: 'pkcs8', format: 'pem'},
    publicKeyEncoding: {type: 'spki', format: 'pem'}});
  const app = keys(), alipay = keys(), appId = '1234567890123456', sellerId = '2088000000000000';
  const notifyUrl = 'https://example.test/alipay-sandbox/' + 'a'.repeat(32);
  const gateway = createAlipayProvider({mode: 'sandbox', appId, sellerId, privateKey: app.privateKey,
    alipayPublicKey: alipay.publicKey, notifyUrl, returnUrl: 'https://example.test/', checkoutTitle: 'Fixture'});
  const orderNo = 'EQST' + '1'.repeat(32);
  const expiry = Date.parse('2026-12-09T03:27:01+08:00');
  const target = new URL(gateway.cashier({orderNo, amountMinor: '10001', expiresAt: expiry, products: ['Fixture Simulation']}));
  expect(target.origin + target.pathname).toBe(gateways.sandbox);
  expect(target.searchParams.get('notify_url')).toBe(notifyUrl);
  expect(JSON.parse(target.searchParams.get('biz_content')!)).toMatchObject({
    out_trade_no: orderNo, total_amount: '100.01', time_expire: '2026-12-09 03:27:01',
  });

  const fields = {app_id: appId, seller_id: sellerId, out_trade_no: orderNo, trade_no: '20261209000000001234',
    total_amount: '100.01', gmt_payment: '2026-12-09 03:26:00', trade_status: 'TRADE_SUCCESS', subject: '仿真 + 测试'};
  function form(changes: Partial<typeof fields> = {}) {
    const values = {...fields, ...changes};
    const body = Object.entries(values).sort(([a], [b]) => a < b ? -1 : 1).map(([name, value]) => name + '=' + value).join('&');
    return new URLSearchParams({...values, sign_type: 'RSA2', sign: sign('RSA-SHA256', Buffer.from(body), alipay.privateKey).toString('base64')});
  }
  const signed = form();
  expect(gateway.notification(parseAlipayForm(signed.toString()))).toEqual({
    orderNo, tradeNo: fields.trade_no, amountMinor: '10001', paidAt: Date.parse('2026-12-09T03:26:00+08:00'),
  });
  expect(() => gateway.notification(parseAlipayForm(form({app_id: '3000123456789012'}).toString()))).toThrow(/merchant mismatch/);
  expect(() => gateway.notification(parseAlipayForm(form({seller_id: '2088999999999999'}).toString()))).toThrow(/merchant mismatch/);
  signed.set('total_amount', '0.01');
  expect(() => gateway.notification(parseAlipayForm(signed.toString()))).toThrow(/Invalid Alipay notification/);
  expect(() => parseAlipayForm('sign=a&sign=b')).toThrow(/Duplicate/);
});

it('requires an explicit production pin and separates it from sandbox configuration without contacting a provider', () => {
  const directory = mkdtempSync(join(tmpdir(),'checkout-config-'));
  try {
    const createKey = () => generateKeyPairSync('rsa', {modulusLength:2048,privateKeyEncoding:{type:'pkcs8',format:'pem'},
      publicKeyEncoding:{type:'spki',format:'pem'}});
    const privateKeyPath=join(directory,'app'), publicKeyPath=join(directory,'provider');
    writeFileSync(privateKeyPath, createKey().privateKey, {mode:0o600});
    writeFileSync(publicKeyPath, createKey().publicKey, {mode:0o600});
    const file=join(directory,'settings.json');
    const env=loadEnv();
    const fixture={...env,nodeEnv:'production',host:'127.0.0.1',port:3100,mysql:{...env.mysql,database:'unconnected_fixture'}};
    const flags={CREDITS_ALIPAY_PRODUCTION_CONFIG:file,CREDITS_ALIPAY_APPROVED_RESTRICTED_LIVE:'yes'};
    const base={mode:'production',appId:'1234567890123456',sellerId:'2088000000000000',
      notifyUrl:'https://example.test/alipay/notify/'+'a'.repeat(32),returnUrl:'https://example.test/',
      privateKeyPath,publicKeyPath,checkoutTitle:'Fixture',callbackPort:3101,subjects:[randomUUID()],termsRevision:'reviewed'};
    const approval={quoteId:randomUUID(),priceVersionId:randomUUID(),admission:'closed'};
    const db={} as Database; // Startup only. No production database, request or cashier.
    const load=(config:unknown)=>{
      writeFileSync(file,JSON.stringify(config),{mode:0o600});
      return configuredAlipay(db,fixture,flags);
    };
    expect(()=>load(base)).toThrow(/configuration/);
    expect(()=>load({...base,approval:{...approval,admission:'any'}})).toThrow(/approval/);
    expect(()=>load({...base,approval:{...approval,amountMinor:1}})).toThrow(/approval/);
    expect(load({...base,approval})?.orders.restriction?.approval).toEqual(approval);
    expect(()=>configuredAlipay(db,fixture,{CREDITS_ALIPAY_PRODUCTION_CONFIG:file})).toThrow(/not approved/);
    expect(()=>configuredAlipay(db,fixture,{...flags,CREDITS_ALIPAY_SANDBOX_CONFIG:file})).toThrow(/not approved/);
    const sandbox={...fixture,mysql:{...fixture.mysql,database:'credits_test'}};
    expect(()=>configuredAlipay(db,sandbox,flags)).toThrow(/not approved/);
    expect(()=>configuredAlipay(db,sandbox,{CREDITS_ALIPAY_SANDBOX_CONFIG:file})).toThrow(/configuration/);
  } finally { rmSync(directory,{recursive:true,force:true}); }
});
