import { generateKeyPairSync, sign } from 'node:crypto';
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
