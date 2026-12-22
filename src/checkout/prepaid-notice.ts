import type { Allocation } from "../pricing/prepaid.js";
import { rateMinor } from "../pricing/prepaid.js";

export type OfferPolicy = { discountBps: number; commissionBps: number; holdDays: number };
const yuan = (fen: number) => "¥" + Math.floor(fen / 100) + "." + String(fen % 100).padStart(2, "0");

export function prepaidNotice(term: Allocation, policy: OfferPolicy, locale: "zh" | "en", firstPurchase = true) {
  const english = locale === "en";
  const normal = yuan(term.regularMinor);
  const total = yuan(term.totalMinor);
  const n = Math.min(2, term.months - 1);
  const used = term.lines.slice(0, n);
  const charge = used.reduce((sum, l) => sum + term.regularMinor - rateMinor(term.regularMinor, l.bps), 0);
  const example = yuan(Math.max(0, term.totalMinor - charge));
  const allocated = yuan(term.totalMinor - used.reduce((sum, l) => sum + l.paidMinor, 0));
  const discount = policy.discountBps / 100 + "%";
  const commission = policy.commissionBps / 100 + "%";
  const product = english ? "Simulation Platform, Simulation Atlas and Modern AI Atlas" : "仿真平台、仿真图谱和现代 AI 图谱";
  const purchase = english
    ? product + " · " + term.months + (term.months === 1 ? " month, " : " months, ") + total + " prepaid once. Renew manually. No automatic charges."
    : product + " · " + term.months + " 个月，一次预付 " + total + "，到期手动续订，不自动扣款。";
  const first = firstPurchase
    ? (english ? "On your first purchase you may request a full refund even after use. Count seven days from the day after payment in China time. If the last day is a statutory holiday, the deadline extends through the day after the holiday period. Longer legal deadlines prevail. "
      : "首次购买自付款次日起七日内（北京时间）可申请全额退款，已体验也可申请。最后一天遇法定休假日，顺延至休假结束次日，法定期限更长的从其规定。")
    : (english ? "For a renewal already in use, statutory cooling-off rights still apply where eligible. "
      : "续订期已开始的，仍依法享有适用的七日退款等权利。");
  const support = english
    ? "Email support@entroqi.com with your order number or payment date and amount, and when you want service to end. We keep the first request time even if we need more details. Never send passwords, codes or bank details. "
    : "请将订单号或付款时间和金额、希望停服的时间发至 support@entroqi.com。补充资料不重置首次申请时间。请勿发送密码、验证码或银行卡信息。";
  const responseTerms = english
    ? " Proposed service times for review only. We reply within one working day and give a decision or specific next steps and an update date within three. Within one working day of approval we submit the refund and provide a reference. Posting depends on the provider. Shorter applicable deadlines prevail. Ask us to trace it, explain the calculation or review it again. You retain rights to performance, refunds, applicable interest and compensation. You may negotiate, seek mediation, complain to the relevant authority, arbitrate under a valid agreement or go to court."
    : "以下为演练拟定时限。一个工作日内回复，三个工作日内告知决定或具体核实事项和下次回复日期。确认应退后一个工作日内提交退款并提供退款单号，到账时间以支付渠道为准。适用更短期限的从其规定。您可要求追查、解释计算及复核，保留依法要求履行、退款、利息及赔偿的权利。可协商、申请调解、向有关部门投诉、按照有效仲裁协议申请仲裁或依法起诉。";
  const refund = english
    ? support + "Unstarted terms, duplicate charges and failed delivery qualify for a full refund to the original payment method. " + first + "For a voluntary early exit, only where permitted and verified, we may recalculate used months at the original regular " + normal + " rate, keeping each applicable referral percentage. Partial months count by elapsed time. We never collect a shortfall. We protect higher entitlements including unused time where applicable. No repricing for provider failure. No payment fees or commissions deducted. An earlier service interruption can increase the refund. Stopping use alone does not cancel a plan." + responseTerms
    : support + "未开始的服务期、重复扣款和未交付服务可原路全额退款。" + first + "自愿提前解约时，仅在依法允许并核实后，已用部分才可能按购买时常规月价 " + normal + " 重新计算，逐月保留邀请优惠，不足一月按实际经过时间折算。最多扣至实付金额，不补差价。适用未用时长比例退款或其他更优权益的，从优处理。因平台原因不按常规月价重算。不扣手续费或佣金。提前停服时按较早时间核算。仅停止使用不会自动解约。" + responseTerms;
  const illustration = !n ? "" : english
    ? "After two full months the regular-rate estimate is " + example + " back. Unused monthly allocations total " + allocated + ". Actual time-based relief depends on the dates and applicable rights."
    : "例如使用整两个月后，按常规月价重算预计退 " + example + "，按未用月分摊合计 " + allocated + "。按时长计算的退款取决于实际日期及适用权益。";
  const reward = english
    ? (policy.discountBps ? "Each qualifying direct invitee’s first payment earns the inviter one " + discount + " discount month at the selected term’s monthly rate. " : "New discount awards are off. ") +
      "One per month. Windows run consecutively after prepaid coverage and queued months, even if you stop subscribing. Unused months expire. A code alone does not reduce the buyer’s price."
    : (policy.discountBps ? "每位合格的直接受邀人首次付款，邀请人可获一个优惠月，按所选期限月均价减免 " + discount + "。" : "现已关闭新增优惠月。") +
      "每月限用一次。从已付期限和已排优惠结束后连续计时，无订阅也计时，过期不补。填写邀请码本身不减买家费用。";
  const cash = english
    ? (policy.commissionBps ? "Separately approved inviters only. " + commission + " of the actual first month, once. Review after at least " + policy.holdDays + " days and resolution of refund risk. " : "Commission is off. ") +
      "No signup or indirect rewards. Disclose any benefit when sharing. No personal rewards for conflicts such as directing your students to buy. Refunds can reverse awards."
    : (policy.commissionBps ? "仅另行审核通过的邀请人可按首笔实付首月分摊额的 " + commission + " 计佣一次。至少 " + policy.holdDays + " 天且退款风险解除后再审核。" : "佣金关闭。") +
      "注册及间接邀请无奖励。分享时请说明可能受益。不得因引导自己的学生购买等利益冲突获得个人奖励。退款可撤销奖励。";
  const scope = english
    ? "Includes scenario comparison ZIPs and both Atlases’ full concept details and research downloads. Separately metered services are excluded. Access follows verified payment for the dates shown. Early renewals follow existing paid coverage. New prices apply only to future orders. Contact us if access is late or missing."
    : "包含情景对比 ZIP、两款图谱的完整概念详情与研究资料下载。不含单独计量的服务。核实付款后按订单所列期间在线提供服务。提前续订从已付期限结束时开始。调价仅影响新订单。未按时开通请联系我们。";
  const acknowledgment = english ? "I have read and agree to the price, coverage, reward expiry and early refund rules. My statutory rights remain intact."
    : "我已阅读并同意价格、服务期限、优惠过期及提前退款规则。法定权益不受影响。";
  const button = english ? "Confirm terms · no payment" : "确认条款（不付款）";
  return { purchase, scope, refund, illustration, reward, cash, acknowledgment, button };
}
