import { AlipaySdk } from 'alipay-sdk';
import { BadRequestError, ConflictError } from '../domain/errors.js';
import { moneyMinorUnits } from '../payment/money.js';

export const gateways = {
  sandbox: 'https://openapi-sandbox.dl.alipaydev.com/gateway.do',
  production: 'https://openapi.alipay.com/gateway.do',
} as const;
export type PaymentMode = keyof typeof gateways;
export type Merchant = { mode: PaymentMode; appId: string; sellerId: string };
export type PaymentOrder = {
  orderNo: string; amountMinor: string; expiresAt: number; products: string[];
};
export type VerifiedPaymentNotice = {
  orderNo: string; tradeNo: string; amountMinor: string; paidAt: number | null;
};
export type VerifiedTrade = VerifiedPaymentNotice & { merchantConfirmed: boolean; finished?: boolean };
type TradeLookup = { state: 'paid'; trade: VerifiedTrade } | { state: 'not_found' | 'waiting' | 'closed' };
export type RefundOrder = PaymentOrder & { tradeNo: string; refundNo: string };
export interface CheckoutProvider {
  readonly merchant: Merchant;
  cashier(order: PaymentOrder): string;
  notification(fields: Readonly<Record<string, string>>): VerifiedPaymentNotice | null;
  trade(order: PaymentOrder, tradeNo: string | null): Promise<TradeLookup>;
  requestRefund(order: RefundOrder): Promise<boolean>;
  refundExists(order: RefundOrder, acknowledged: boolean): Promise<boolean>;
}

const paid = (value: unknown) => value === 'TRADE_SUCCESS' || value === 'TRADE_FINISHED';
export const orderNumberPattern = /^EQ(?:ST|PR)[a-f0-9]{32}$/;
export const tradeNumberPattern = /^\d{12,64}$/;
const chinaTime = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
const providerTime = (time: number) => chinaTime.format(time);

function readProviderTime(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(value)) {
    throw new BadRequestError('Invalid payment time');
  }
  const ms = Date.parse(value.replace(' ', 'T') + '+08:00');
  if (!Number.isSafeInteger(ms) || providerTime(ms) !== value) throw new BadRequestError('Invalid payment time');
  return ms;
}

function amountMinor(value: unknown): string {
  if (typeof value !== 'string' && (typeof value !== 'number' || !Number.isFinite(value) || value > Number.MAX_SAFE_INTEGER / 100)) {
    throw new BadRequestError('Invalid Alipay total');
  }
  return String(moneyMinorUnits(String(value)));
}

function amountMajor(minor: string): string {
  const value = BigInt(minor);
  return String(value / 100n) + '.' + String(value % 100n).padStart(2, '0');
}

function payment(fields: Record<string, unknown>, timeField: string): VerifiedPaymentNotice {
  const { out_trade_no: orderNo, trade_no: tradeNo } = fields;
  if (typeof orderNo !== 'string' || !orderNumberPattern.test(orderNo) ||
      typeof tradeNo !== 'string' || !tradeNumberPattern.test(tradeNo) ||
      (fields.trans_currency !== undefined && fields.trans_currency !== 'CNY')) {
    throw new BadRequestError('Invalid Alipay trade identity');
  }
  return { orderNo, tradeNo, amountMinor: amountMinor(fields.total_amount), paidAt: readProviderTime(fields[timeField]) };
}

export function parseAlipayForm(body: string): Readonly<Record<string, string>> {
  const params = new URLSearchParams(body);
  const values = Object.create(null) as Record<string, string>;
  for (const [key, value] of params) {
    if (!/^[a-z][a-z0-9_]{0,59}$/.test(key) || Object.hasOwn(values, key)) {
      throw new BadRequestError('Duplicate or invalid Alipay field');
    }
    values[key] = value;
  }
  return values;
}

export function createAlipayProvider(options: Merchant & {
  privateKey: string; alipayPublicKey: string; notifyUrl: string; returnUrl: string;
  checkoutTitle: string;
}): CheckoutProvider {
  const { mode, appId, sellerId, notifyUrl, returnUrl } = options;
  const gateway = gateways[mode];
  if (!gateway || !/^\d{16,32}$/.test(appId) || !/^\d{16,32}$/.test(sellerId) ||
      !options.privateKey.trim() || !options.alipayPublicKey.trim()) throw new Error('Invalid Alipay merchant configuration');
  const sdk = new AlipaySdk({
    appId, gateway, endpoint: new URL(gateway).origin, keyType: 'PKCS8', signType: 'RSA2',
    privateKey: options.privateKey, alipayPublicKey: options.alipayPublicKey, timeout: 4500, camelcase: false,
  });
  const call = async (method: string, bizContent: Record<string, string>): Promise<Record<string, unknown>> =>
    sdk.exec(method, { bizContent }, { validateSign: true });
  const matchesMerchant = (data: Record<string, unknown>) => {
    if ((data.app_id !== undefined && data.app_id !== appId) ||
        (data.seller_id !== undefined && data.seller_id !== sellerId)) throw new ConflictError('Alipay merchant mismatch');
    return data.app_id === appId && data.seller_id === sellerId;
  };
  const refundFields = (order: RefundOrder) => ({
    out_trade_no: order.orderNo, trade_no: order.tradeNo, out_request_no: order.refundNo,
  });
  const assertRefundTrade = (data: Record<string, unknown>, order: RefundOrder) => {
    matchesMerchant(data);
    if (data.out_trade_no !== order.orderNo || data.trade_no !== order.tradeNo ||
        (data.out_request_no !== undefined && data.out_request_no !== order.refundNo)) {
      throw new ConflictError('Alipay refund belongs to another order');
    }
  };
  return {
    merchant: { mode, appId, sellerId },
    cashier(order) {
      const url = new URL(sdk.pageExecute('alipay.trade.page.pay', 'GET', {
        notifyUrl, returnUrl, bizContent: {
          out_trade_no: order.orderNo, total_amount: amountMajor(order.amountMinor),
          subject: options.checkoutTitle + ' ' + order.products.join(' + ') + (mode === 'sandbox' ? ' · 沙箱测试' : ''),
          product_code: 'FAST_INSTANT_TRADE_PAY', time_expire: providerTime(order.expiresAt),
        },
      }));
      if (url.origin + url.pathname !== gateway || url.searchParams.get('app_id') !== appId) {
        throw new Error('Unexpected Alipay cashier');
      }
      return url.href;
    },
    notification(fields) {
      if (fields.sign_type !== 'RSA2' || !sdk.checkNotifySignV2(fields) || !matchesMerchant(fields)) {
        throw new BadRequestError('Invalid Alipay notification');
      }
      if (!paid(fields.trade_status)) {
        if (fields.trade_status === 'WAIT_BUYER_PAY' || fields.trade_status === 'TRADE_CLOSED') return null;
        throw new BadRequestError('Unknown Alipay trade status');
      }
      return payment(fields, 'gmt_payment');
    },
    async trade(order, tradeNo) {
      const data = await call('alipay.trade.query', { out_trade_no: order.orderNo });
      if (data.code === '40004' && data.sub_code === 'ACQ.TRADE_NOT_EXIST') return { state: 'not_found' };
      if (data.code !== '10000') throw new Error('Alipay trade query unavailable');
      const merchantConfirmed = matchesMerchant(data);
      if (data.out_trade_no !== order.orderNo || (tradeNo !== null && tradeNo !== data.trade_no)) {
        throw new ConflictError('Alipay query belongs to another order');
      }
      if (data.trade_status === 'WAIT_BUYER_PAY') return { state: 'waiting' };
      if (data.trade_status === 'TRADE_CLOSED') return { state: 'closed' };
      if (!paid(data.trade_status)) throw new Error('Unknown Alipay trade status');
      return { state: 'paid', trade: { ...payment(data, 'send_pay_date'), merchantConfirmed, ...(data.trade_status==='TRADE_FINISHED'?{finished:true}:{}) } };
    },
    async requestRefund(order) {
      const data = await call('alipay.trade.refund', {
        ...refundFields(order), refund_amount: amountMajor(order.amountMinor),
      });
      if (data.code !== '10000') throw new Error('Alipay refund request unavailable');
      assertRefundTrade(data, order);
      if (amountMinor(data.refund_fee) !== order.amountMinor) throw new ConflictError('Incorrect Alipay refund total');
      return data.fund_change === 'Y';
    },
    async refundExists(order, acknowledged) {
      const data = await call('alipay.trade.fastpay.refund.query', refundFields(order));
      if (data.code !== '10000' || data.refund_amount === undefined) return false;
      assertRefundTrade(data, order);
      if (amountMinor(data.refund_amount) !== order.amountMinor) throw new ConflictError('Incorrect Alipay refund total');
      // Some sandbox responses omit the status. Require independently persisted signed
      // fund-change evidence in that case. Production needs the explicit success status.
      return data.refund_status === 'REFUND_SUCCESS' ||
        (mode === 'sandbox' && data.refund_status === undefined && acknowledged);
    },
  };
}
