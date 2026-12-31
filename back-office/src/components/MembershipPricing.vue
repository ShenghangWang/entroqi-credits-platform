<script lang="ts">
export type MembershipEditor = {
  defaultView:'membership'; monthly:string
  prepaid:{annual:string;discountEnabled:boolean;commissionEnabled:boolean}
  commissionBps:number; discountBps:number
  commissionBasis:'each_paid_month'; withdrawalsDefault:false
  settlementReview:'manual'; renewal:'manual'; draftOnly:true
}
</script>

<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { request } from '@/api/http'
import MembershipOrders from './MembershipOrders.vue'

type Product = { application: string; name: string }
type Expense = {
  label: string; category: 'supplier'|'infrastructure'|'risk'; quantity: string
  unitSize: string; unitRate: string; currency: 'CNY'|'USD'; fxToCny: string
}
type Scenario = {
  retailPrice:string; salesVolume:string; monthlyFixedCost:string; supportMinutes:string
  supportHourlyCost:string; paymentFixedFee:string; paymentFeeBps:number; taxReserveBps:number
  refundReserveBps:number; targetMarginBps:number; expenses:Expense[]; ai?:unknown
}
type Proposal = {
  expectedRevision:number; validUntil:number; termsVersion:string; evidenceNote:string
  prepaid?: MembershipEditor['prepaid']
  metered?: {marginBps:number;ai:string;storage:string;compute:string}
  scenario:Scenario; weights:{application:string;weight:number}[]
  comparison:{commissionBps:number;discountBps:number;paidMonths:number;termDays:number;usedDays:number}
}
type Review = {
  proposal:Proposal; fingerprint:string; passesFloor:boolean
  metered?:{priceMinor:string;marginBps:number;chargeEnabled:false}
  snapshot:{amountMinor:string;lines:{application:string;amountMinor:string}[]}
  schedule?: {months:number;totalMinor:string;discountedMonthMinor:string;invitedTotalMinor:string;firstCommissionMinor:string;laterCommissionMinor:string;totalCommissionMinor:string;firstContributionMinor:string;coversTarget:boolean}[]
  model:{
    monthlyMinor:string; discountMinor:string; commissionMinor:string; firstMonthMinor:string
    renewalWithCommissionMinor:string; noRewardsMinor:string; discountOnlyMinor:string
    firstOnlyMinor:string; recurringMinor:string; refundMinor:string; adjustedCommissionMinor:string
    coversFirstMonthTarget:boolean; redeemedMinor:string; coversRedemptionTarget:boolean
  }
}
type Revision = { versionId:string; revision:number; actor:string; review:Review }
const props=defineProps<{products:Product[]; policy:MembershipEditor}>()
type Summary = {
  versionId:string; revision:number; termsVersion:string; fingerprint:string; discountBps:number; commissionBps:number
  totals:{months:number;totalMinor:string}[]; blocked:string|null; validUntil:number
}
type Publication = {schemaReady:boolean; sequence:number; active:Summary|null; candidate:Summary|null; canPublish:boolean}
const publication=ref<Publication>()
const decision=ref<'publish'|'withdraw'>()
const reason=ref(''), confirmed=ref(false)
const candidate=computed(()=>publication.value?.candidate)
const current=computed(()=>publication.value?.active)
const exactCandidate=computed(()=>!!candidate.value && candidate.value.versionId===versions.value[0]?.versionId &&
  candidate.value.fingerprint===versions.value[0]?.review.fingerprint)
const target=computed(()=>decision.value==='publish'?candidate.value:current.value)
function dismiss(){
  decision.value=undefined
  reason.value=''
  confirmed.value=false
}
function reviewDecision(kind:'publish'|'withdraw'){
  dismiss()
  decision.value=kind
}
const endpoint='/platform/pricing/membership'
const nameOf=(code:string)=>props.products.find(p=>p.application===code)?.name ?? code
const expense = ():Expense => ({label:'共享基础设施',category:'infrastructure',quantity:'1',unitSize:'1',unitRate:'0',currency:'CNY',fxToCny:'1'})
const empty = ():Proposal => ({
  expectedRevision:0, termsVersion:'', evidenceNote:'', validUntil:Date.now()+30*86400000,
  weights:props.products.map(({application})=>({application,weight:1})),
  prepaid:{...props.policy.prepaid},
  metered:{marginBps:2000,ai:'0',storage:'0',compute:'0'},
  comparison:{commissionBps:props.policy.commissionBps,discountBps:props.policy.discountBps,paidMonths:3,termDays:30,usedDays:10},
  scenario:{
    retailPrice:props.policy.monthly, salesVolume:'0', monthlyFixedCost:'0', supportMinutes:'', supportHourlyCost:'',
    paymentFixedFee:'0', paymentFeeBps:0, taxReserveBps:0, refundReserveBps:0, targetMarginBps:6000,
    expenses:[expense()],
  },
})
const form=ref(empty()), versions=ref<Revision[]>([]), preview=ref<Review>()
const busy=ref(false), ready=ref(false), message=ref(''), error=ref(''), original=ref('')
// Keep the input text during editing. Rendering a cleared preview must never
// put the last saved rate back into the field before the input loses focus.
function ratesOf(p:Proposal) {
  const {paymentFeeBps,taxReserveBps,refundReserveBps,targetMarginBps}=p.scenario
  const {commissionBps,discountBps}=p.comparison
  return {
    meteredMargin:(p.metered?.marginBps??2000)/100,
    paymentFeeBps:paymentFeeBps/100, taxReserveBps:taxReserveBps/100, refundReserveBps:refundReserveBps/100,
    targetMarginBps:targetMarginBps/100, commissionBps:commissionBps/100, discountBps:discountBps/100,
  }
}
const rates=ref(ratesOf(form.value))
const proposal=computed(()=>{
  const bps=(percent:number)=>Number.isFinite(percent)?Math.round(percent*100):NaN
  const r=rates.value
  return {
    ...form.value,
    ...(form.value.metered?{metered:{...form.value.metered,marginBps:bps(r.meteredMargin)}}:{}),
    scenario:{...form.value.scenario,paymentFeeBps:bps(r.paymentFeeBps),taxReserveBps:bps(r.taxReserveBps),
      refundReserveBps:bps(r.refundReserveBps),targetMarginBps:bps(r.targetMarginBps)},
    comparison:{...form.value.comparison,commissionBps:bps(r.commissionBps),discountBps:bps(r.discountBps)},
  }
})
const dirty=computed(()=>ready.value && original.value!==JSON.stringify(proposal.value))
const model=computed(()=>preview.value?.model)
const mayLeave=()=>!busy.value && (!dirty.value || window.confirm('离开会放弃未保存的全站会员修改。确定离开？'))
defineExpose({mayLeave})
const expiry=computed({
  get:()=>new Date(form.value.validUntil+8*3600000).toISOString().slice(0,10),
  set:(day:string)=>{ if(day) form.value.validUntil=Date.parse(day+'T23:59:59.999+08:00') },
})
function money(minor:string) {
  const value=BigInt(minor), abs=value<0n?-value:value
  return (value<0n?'−':'')+'¥'+String(abs/100n)+'.'+String(abs%100n).padStart(2,'0')
}
// Informational preview only. The server revalidates the exact input and
// computes the authoritative schedule before a revision can be saved.
const cards = computed(() => {
  const p = form.value.prepaid
  if (!p) return []
  const terms = [
    ['月付', 1, form.value.scenario.retailPrice], ['年付', 12, p.annual],
  ] as const
  const bps = proposal.value.comparison.discountBps
  return terms.map(([name, months, rate]) => {
    const match = /^(\d{1,16})(?:\.(\d{1,2}))?$/.exec(rate)
    const value = match ? BigInt(match[1]!) * 100n + BigInt((match[2] ?? '').padEnd(2, '0')) : 0n
    const valid = value > 0n && value * 12n <= BigInt(Number.MAX_SAFE_INTEGER)
    const reward = valid && p.discountEnabled && Number.isInteger(bps) && bps > 0 && bps <= 9900
    return {
      name, months, unit: valid ? money(String(value)) : '—',
      total: valid ? money(String(value * BigInt(months))) : '—',
      invited:reward?money(String(value*BigInt(months)-value*BigInt(bps)/10000n)):null,
      discounted: reward ? money(String(value - value * BigInt(bps) / 10000n)) : null,
    }
  })
})
const reserveFields=[
  ['paymentFeeBps','支付费率'],['taxReserveBps','税费预留'],['refundReserveBps','退款预留'],['targetMarginBps','目标贡献率'],
] as const
let key=''
function invalidate(){dismiss();preview.value=undefined;key='';message.value='';error.value=''}
watch([form,rates],invalidate, {deep:true,flush:'sync'})
async function run(operation:()=>Promise<void>){
  if(busy.value) return
  busy.value=true
  error.value=''
  message.value=''
  try { await operation() }
  catch(e) { error.value=e instanceof Error?e.message:'请求失败，请稍后重试。' }
  finally { busy.value=false }
}
function openLatest(){
  const latest=versions.value[0]
  const legacy=latest?.review.proposal.prepaid && 'quarterly' in latest.review.proposal.prepaid
  const draft:Proposal=latest&&!legacy?JSON.parse(JSON.stringify(latest.review.proposal)):empty()
  draft.expectedRevision=latest?.revision ?? 0
  if(!draft.prepaid){
    draft.prepaid=empty().prepaid
    // A monthly draft keeps its original comparison rates when adding term fields.
  }
  draft.metered ??= empty().metered
  form.value=draft
  rates.value=ratesOf(draft)
  original.value=JSON.stringify(proposal.value)
  ready.value=true
  if(legacy)message.value="旧版方案仅保留历史记录。当前显示新版默认值，请重新填写成本并测算。"
  preview.value=!legacy && latest?.review.schedule ? latest.review : undefined
}
async function load(){
  dismiss()
  publication.value=undefined
  const [history,status]=await Promise.allSettled([
    request.get<{data:Revision[]}>(endpoint),
    request.get<{data:Publication}>(endpoint+'/publication'),
  ])
  if(history.status==='rejected') throw history.reason
  versions.value=history.value.data
  publication.value=status.status==='fulfilled'?status.value.data:undefined
  openLatest()
}
function refresh(){
  if (!mayLeave()) return
  return run(load)
}
function confirmDecision(){
  const selected=target.value
  const status=publication.value
  const kind=decision.value
  if (!selected || !kind || !status?.canPublish || !confirmed.value || dirty.value ||
    reason.value.trim().length<5 || (kind==='publish' && (!exactCandidate.value || selected.blocked))) return
  return run(async()=>{
    const input={
      decision:kind, versionId:selected.versionId, fingerprint:selected.fingerprint, expectedSequence:status.sequence,
      confirmed:true, reason:reason.value.trim(), idempotencyKey:crypto.randomUUID(),
    }
    dismiss()
    publication.value=undefined
    await request.post(endpoint+'/publication',input)
    await load()
    message.value=(kind==='publish'?'已发布':'已撤回')+'全站会员修订 '+selected.revision+'。已付款的服务期不变。'
  })
}
function calculate(){
  return run(async()=>{
    const result=await request.post<{data:Review}>(endpoint+'/preview',proposal.value)
    preview.value=result.data
    key=crypto.randomUUID()
  })
}
function save(){
  const review=preview.value
  if(!review || !dirty.value || !key) return
  return run(async()=>{
    const {data}=await request.post<{data:{revision:number;versionId:string;published:false}}>(endpoint+'/versions',{
      proposal:review.proposal,fingerprint:review.fingerprint,idempotencyKey:key,
    })
    // Reload the authoritative history, including edits another owner made after our save.
    await load()
    message.value='已保存修订 '+data.revision+'。保存不改变当前发布版本。'
  })
}
onMounted(refresh)
</script>

<template>
  <section aria-label="全站会员草稿" class="membership">
    <div class="row">
      <div><h3>全站会员 · 按期预付</h3>
        <p>包含全部应用，一次付清，手动续订。{{ !ready ? '' : versions.length ? '最新修订 '+versions[0].revision : '尚无已保存的草稿' }}</p>
      </div>
      <button type="button" :disabled="busy" @click="refresh">重新载入</button>
    </div>
    <p v-if="error" role="alert" class="warn">{{ error }}</p>
    <p v-if="message" role="status" class="good">{{ message }}</p>
    <p v-if="ready && !busy && !publication" role="alert" class="warn">发布状态暂不可用。下方仅显示草稿，请重新载入后再核对发布状态。</p>
    <section v-if="publication" aria-label="全站会员发布状态" class="publication">
      <div class="row">
        <h4>{{ current ? '已发布 · 修订 '+current.revision : '全站会员尚未发布' }}</h4>
        <div v-if="publication.canPublish && !decision" class="row">
          <button v-if="current" type="button" :disabled="busy || dirty" @click="reviewDecision('withdraw')">审核撤回</button>
          <button v-if="candidate && candidate.versionId!==current?.versionId" type="button" class="primary"
            :disabled="busy || dirty || !publication.schemaReady || !exactCandidate || !!candidate.blocked" @click="reviewDecision('publish')">审核发布</button>
        </div>
      </div>
      <p v-if="current" class="row">
        <span v-for="item in current.totals" :key="item.months">{{ item.months }} 个月 {{ money(item.totalMinor) }}</span>
      </p>
      <p v-if="current?.blocked" class="warn">暂停新报价 · {{ current.blocked }}</p>
      <p v-if="candidate && !exactCandidate" class="warn">方案已更新，请重新载入。</p>
      <p v-else-if="candidate?.blocked && candidate.versionId!==current?.versionId" class="warn">草稿暂不可发布 · {{ candidate.blocked }}</p>
      <p v-if="!publication.schemaReady" class="warn">全站会员账务数据表尚未就绪。仅可查看或编辑草稿。</p>
      <p v-if="!publication.canPublish">当前仅可测算和保存草稿。发布权限未开启。</p>
      <p>发布只更新新报价的价格依据。开放购买需另行批准。</p>
      <form v-if="decision && target" @submit.prevent="confirmDecision">
        <fieldset :disabled="busy">
          <legend>{{ decision==='publish'?'发布':'撤回' }}修订 {{ target.revision }} · 条款 {{ target.termsVersion }}</legend>
          <p class="row">
            <strong v-for="item in target.totals" :key="item.months">{{ item.months }} 个月 {{ money(item.totalMinor) }}</strong>
          </p>
          <p>邀请优惠 {{ target.discountBps/100 }}% · 逐月奖励 {{ target.commissionBps ? target.commissionBps/100 + "%" : "关闭" }} · 手动续订</p>
          <p>成本依据有效至 {{ new Date(target.validUntil).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'}) }}（北京时间）</p>
          <label>操作原因<input v-model.trim="reason" required minlength="5" maxlength="300" /></label>
          <label class="decision"><input v-model="confirmed" type="checkbox" required />我已核对两档价格、条款及成本。此操作会使未确认的旧报价失效，已付权益保留。</label>
          <div class="row"><button type="button" @click="dismiss">取消</button>
            <button class="primary" type="submit" :disabled="!confirmed || reason.length<5 || dirty">{{ decision==='publish'?'确认发布全站会员':'确认撤回全站会员' }}</button>
          </div>
        </fieldset>
      </form>
    </section>
    <section v-if="ready" class="overview" aria-label="全站会员方案概览">
      <div class="overview-top">
        <strong>全部应用 · {{ products.length }} 款</strong>
        <span class="draft">{{ dirty ? '未保存' : current && exactCandidate && current.versionId===candidate?.versionId ? '当前发布版本' : versions.length ? '已保存草稿' : '默认方案 · 未发布' }}</span>
      </div>
      <div class="terms">
        <article v-for="item in cards" :key="item.months" class="term">
          <div class="term-title"><strong>{{ item.name }}</strong><small>{{ item.months }} 个月</small></div>
          <p><b>{{ item.unit }}</b> / 月</p>
          <span>一次预付 {{ item.total }}</span>
          <small v-if="item.discounted">受邀首付 {{ item.invited }}<template v-if="item.months > 1"> · 首月 {{ item.discounted }}</template></small>
        </article>
      </div>
      <div class="reward-rules">
        <div>邀请优惠 <strong>{{ form.prepaid?.discountEnabled ? '开启' : '关闭' }} · {{ rates.discountBps }}%</strong></div>
        <div>逐月奖励 <strong>{{ form.prepaid?.commissionEnabled ? '开启' : '关闭' }} · {{ rates.commissionBps }}%</strong></div>
        <div>提现权限 <strong>默认仅站内抵扣</strong></div>
        <div>佣金结算 <strong>人工审核</strong></div>
      </div>
      <p class="explain">受邀人仅首购首月减免。邀请人按直接受邀人每月外部实付金额计提，停订后续费仍有效。提现权限在「邀请与佣金」中管理。</p>
    </section>
    <MembershipOrders v-if="publication?.schemaReady" embedded />
    <form v-if="ready" @submit.prevent="calculate">
      <fieldset :disabled="busy">
        <h4>售价与成本依据</h4>
        <div class="fields">
          <label>全站月费（元）<input v-model.trim="form.scenario.retailPrice" required inputmode="decimal" placeholder="输入总价" /></label>
          <template v-if="form.prepaid">
            <label>年付月均价（元）<input v-model.trim="form.prepaid.annual" required inputmode="decimal" /></label>
          </template>
          <label>条款版本<input v-model.trim="form.termsVersion" required maxlength="128" placeholder="例如 v1" /></label>
          <label>成本证据有效至（北京时间）<input v-model="expiry" required type="date" /></label>
          <label class="wide">成本依据与日期<textarea v-model="form.evidenceNote" required minlength="10" maxlength="300" rows="2" placeholder="记录人工、基础设施与税费假设，至少 10 个字。"/></label>
        </div>
        <h4>成本与内部拆分</h4>
        <p>所有金额按每位会员每月估算。权重仅用于事后分摊，合计始终等于全站月费。</p>
        <div class="fields">
          <label>客服时长（分钟）<input v-model.trim="form.scenario.supportMinutes" required inputmode="decimal" /></label>
          <label>人工每小时（元）<input v-model.trim="form.scenario.supportHourlyCost" required inputmode="decimal" /></label>
          <label>固定支付费（元）<input v-model.trim="form.scenario.paymentFixedFee" required inputmode="decimal" /></label>
          <label v-for="[field,label] in reserveFields" :key="field">{{ label }}（%）
            <input v-model.number="rates[field]" required type="number" :min="field==='targetMarginBps'?60:0"
              :max="field==='targetMarginBps'?85:20" step="0.01" />
          </label>
        </div>
        <div v-for="(item,i) of form.scenario.expenses" :key="i" class="fields expense">
          <label>成本项目<input v-model="item.label" required maxlength="80" /></label>
          <label>类型<select v-model="item.category"><option value="infrastructure">基础设施</option><option value="supplier">供应商</option><option value="risk">其他风险</option></select></label>
          <label>单价（{{ item.currency }}）<input v-model.trim="item.unitRate" required inputmode="decimal" /></label>
          <p v-if="item.quantity!=='1'||item.unitSize!=='1'||item.currency!=='CNY'">用量 {{ item.quantity }} / 计价单位 {{ item.unitSize }} · 汇率 {{ item.fxToCny }}</p>
          <button type="button" @click="form.scenario.expenses.splice(i,1)">移除项目</button>
        </div>
        <button type="button" :disabled="form.scenario.expenses.length>=12" @click="form.scenario.expenses.push({...expense(),label:''})">添加成本项目</button>
        <p v-if="form.scenario.ai">此修订含额外的人工智能成本，已沿用原始用量与单价。</p>
        <div class="fields weights">
          <label v-for="item of form.weights" :key="item.application">{{ nameOf(item.application) }} · 权重<input v-model.number="item.weight" type="number" required min="1" /></label>
        </div>
        <details v-if="form.metered" class="metered">
          <summary>按量服务 · 另行测算</summary>
          <p>填写一个账期内超出套餐的供应商成本（元），包括缓存、流量及请求费。合计后按目标毛利率倒算，最终向上取整到分。仅供测算，不计入会员费或自动扣款。</p>
          <div class="fields">
            <label>AI 调用成本<input v-model.trim="form.metered.ai" required inputmode="decimal" /></label>
            <label>存储与流量成本<input v-model.trim="form.metered.storage" required inputmode="decimal" /></label>
            <label>云计算成本<input v-model.trim="form.metered.compute" required inputmode="decimal" /></label>
            <label>用量目标毛利率（%）<input v-model.number="rates.meteredMargin" type="number" min="0" max="99.99" step="0.01" required /></label>
          </div>
        </details>
        <h4>邀请奖励与退款模拟</h4>
        <p>奖励须经合规审核。每月服务结束、安全期届满且退款风险解除后方可核准。余额抵扣部分不重复计奖。</p>
        <div class="fields">
          <template v-if="form.prepaid">
            <label><input v-model="form.prepaid.discountEnabled" type="checkbox" />启用受邀人首购首月优惠</label>
            <label><input v-model="form.prepaid.commissionEnabled" type="checkbox" />启用直接邀请逐月奖励</label>
          </template>
          <label>逐月奖励比例（%）<input v-model.number="rates.commissionBps" type="number" required min="0" max="99" step="0.01" /></label>
          <label>受邀人首月减免比例（%）<input v-model.number="rates.discountBps" type="number" required min="0" max="99" step="0.01" /></label>
          <label>受邀人付费月数<input v-model.number="form.comparison.paidMonths" type="number" required min="1" max="12" /></label>
          <label>退款示例 · 当期天数<input v-model.number="form.comparison.termDays" type="number" required min="28" max="31" /></label>
          <label>退款示例 · 已用天数<input v-model.number="form.comparison.usedDays" type="number" required min="0" :max="form.comparison.termDays" /></label>
        </div>
        <button class="primary" type="submit">测算方案</button>
      </fieldset>
    </form>
    <section v-if="preview && model" class="results" aria-label="全站会员测算结果">
      <div class="row">
        <p v-if="preview.metered">按量服务参考价 {{money(preview.metered.priceMinor)}} · 目标毛利率 {{preview.metered.marginBps/100}}% · 独立测算，未收费</p>
        <h4>{{ money(preview.snapshot.amountMinor) }} / 月 · {{ form.comparison.paidMonths }} 个月累计贡献</h4>
        <button type="button" class="primary" :disabled="busy || !dirty || !key" @click="save">仅保存草稿</button>
      </div>
      <div v-if="preview.schedule">
        <h4>各期限测算 · 直接邀请</h4>
        <p>按启用的优惠和逐月奖励测算。首月和后续月份均须达到目标贡献率。</p>
        <dl class="totals">
          <div v-for="term in preview.schedule" :key="term.months">
            <dt>{{ term.months }} 个月 · 预付 {{ money(term.totalMinor) }}</dt>
            <dd>受邀首付 {{ money(term.invitedTotalMinor) }}</dd>
            <p>首月实付 {{ money(term.discountedMonthMinor) }} · 奖励 {{money(term.firstCommissionMinor)}}</p>
            <p v-if="term.months>1">其后每月奖励 {{money(term.laterCommissionMinor)}} · 全期合计 {{money(term.totalCommissionMinor)}}</p>
            <p :class="term.coversTarget?'good':'warn'">首月贡献 {{ money(term.firstContributionMinor) }} · {{ term.coversTarget?'达标':'未达标' }}</p>
          </div>
        </dl>
      </div>
      <details>
      <summary>其他测算假设与退款示例（假定优惠和奖励均开启）</summary>
      <p>已扣除每笔直接成本与预留，未扣除公司固定开支。负数表示亏损。</p>
      <dl class="totals">
        <div><dt>无奖励</dt><dd>{{ money(model.noRewardsMinor) }}</dd></div>
        <div><dt>仅一次减免</dt><dd>{{ money(model.discountOnlyMinor) }}</dd></div>
        <div><dt>减免 + 仅首笔佣金</dt><dd>{{ money(model.firstOnlyMinor) }}</dd></div>
        <div><dt>减免 + 每月佣金</dt><dd>{{ money(model.recurringMinor) }}</dd></div>
      </dl>
      <p>每月基础贡献 {{ money(model.monthlyMinor) }}，首笔扣除减免 {{ money(model.discountMinor) }} 和佣金 {{ money(model.commissionMinor) }} 后剩余 {{ money(model.firstMonthMinor) }}。持续付佣时每次续订贡献 {{ money(model.renewalWithCommissionMinor) }}。</p>
      <p>仅计算受邀人优惠时的首月贡献 {{ money(model.redeemedMinor) }}。此项单独检查，不重复扣除。</p>
      <p :class="preview.passesFloor && model.coversFirstMonthTarget && model.coversRedemptionTarget?'good':'warn'">
        目标贡献率 · 基础月费{{ preview.passesFloor?'达标':'未达标' }} · 首笔含奖励{{ model.coversFirstMonthTarget?'达标':'未达标' }} · 受邀首月{{ model.coversRedemptionTarget?'达标':'未达标' }}
      </p>
      <p>若按未用时长退款，应退本金 {{ money(model.refundMinor) }}，按剩余实收测算佣金 {{ money(model.adjustedCommissionMinor) }}。全额退款时佣金为零。实际退款资格须单独核实。</p>
      </details>
      <p>内部分摊 <span v-for="line of preview.snapshot.lines" :key="line.application">{{ nameOf(line.application) }} {{ money(line.amountMinor) }}　</span></p>
    </section>
    <section v-if="versions.length">
      <h4>最近修订</h4>
      <details v-for="version in versions" :key="version.versionId">
        <summary>修订 {{ version.revision }} · {{ money(version.review.snapshot.amountMinor) }} · {{ version.actor }}</summary>
        <p>条款 {{ version.review.proposal.termsVersion }} · {{ version.review.proposal.evidenceNote }}</p>
        <p>佣金 {{ version.review.proposal.comparison.commissionBps/100 }}% · 减免 {{ version.review.proposal.comparison.discountBps/100 }}% · 付费 {{ version.review.proposal.comparison.paidMonths }} 个月</p>
      </details>
    </section>
  </section>
</template>

<style scoped>
.publication,.publication fieldset{display:grid;gap:12px}
.publication .decision{display:flex;align-items:center;line-height:1.6}
.publication .decision input{width:18px;min-height:18px;flex:none}
.membership{display:grid;gap:18px;min-width:0;color:#182840;font-size:14px}
.membership>section,.membership>div,fieldset{margin:0;min-width:0;border:1px solid #dce4f1;border-radius:16px;background:white;padding:clamp(14px,2.1vw,26px)}
.row{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
h3,h4,p{margin:0;line-height:1.65}h3{font-size:20px}h4{font-size:16px}p{color:#536580;overflow-wrap:anywhere}
h4:not(:first-child){border-top:1px solid #e6ebf4;margin-top:20px;padding-top:20px}
.fields,.totals{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,180px),1fr));gap:14px;margin:14px 0}
label{display:grid;align-content:end;gap:6px;font-size:13px;font-weight:600}.wide{grid-column:1/-1}
input,select,textarea,button{box-sizing:border-box;border:1px solid #cdd9ee;border-radius:9px;background:#fff;min-height:42px;font:inherit;padding:9px 12px;color:inherit}
input,select,textarea{width:100%;min-width:0;font-weight:400}button{cursor:pointer;font-weight:600;color:#234fc9;align-self:end}
button.primary{background:#2957d6;border-color:#2957d6;color:white}button:disabled{cursor:default;opacity:.55}
.expense{align-items:end}.totals div{background:#f3f6fe;border-radius:10px;padding:14px}
dt{font-size:13px;color:#435579}dd{margin:6px 0 0;font-size:22px;font-weight:650;color:#1e47ad;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
.results p{margin-top:10px}.warn,.good{padding:12px;border-radius:9px}.warn{background:#fff5e4;color:#8e4906}.good{background:#e7f8f1;color:#12644a}
details{margin-top:12px;overflow-wrap:anywhere}summary{cursor:pointer}
.membership input[type=checkbox]{width:18px;height:18px;min-height:0;vertical-align:middle}
.overview-top,.term-title{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.overview-top{font-size:15px}.draft{font-size:13px;padding:5px 12px;border-radius:20px;color:#3457ac;background:#edf2ff}
.terms,.reward-rules{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;margin-top:16px}
@media(min-width:1151px){.reward-rules{grid-template-columns:repeat(4,minmax(0,1fr))}}
.term{display:grid;gap:8px;border:1px solid #d9e3ff;background:#f7f9ff;padding:clamp(12px,1.3vw,20px);border-radius:12px;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
.term-title{font-size:16px}.term-title small,.explain{color:#5c6a82;font-size:13px}.term b{font-size:clamp(21px,1.8vw,28px);color:#2047ab}
.term>small{color:#12634b;font-size:13px}.reward-rules{margin-bottom:12px;color:#52647e}
.reward-rules strong{display:block;margin-top:4px;color:#1e304c}
@media(max-width:480px){.terms,.reward-rules{gap:8px}.term{padding:10px;font-size:12px}.term b{font-size:18px}.term-title{font-size:14px}}
@media(max-width:350px){.terms{grid-template-columns:1fr}}
</style>
