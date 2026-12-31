<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { request } from '@/api/http'

type Refund = { recordedAt:number; requestedAt:string; terminatedAt:string; basis:string; targetMinor:string; restoreOffsetMinor:string; returnedMinor:string; dueMinor:string }
const reasons = {change:'不再需要',service:'服务问题',billing:'付款问题',other:'其他'}
type Receipt = {
  id:string; customerId:string; termsVersion:string; amountMinor:string; offsetMinor:string; externalMinor:string; months:string
  requestedAt:number|null; requestReason:keyof typeof reasons|null
  starts:number; ends:number; paidAt:number; cancelledAt:number|null; reviews:Refund[]
}
type Report = {available:false} | {available:true; page:number; total:number; asOf:number; rows:Receipt[]}
const props = defineProps<{embedded?:boolean; customer?:string}>()
const report = ref<Report>()
const search = ref(props.customer ?? ''), state = ref('all')
const loading = ref(false), error = ref(''), opened = ref(!props.embedded)
const time = (n:number) => new Date(Number(n)).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false})
const basis = (method:string) => method==='full'?'全额退款':method==='reviewed_customer'?'已审核月价重算':method==='protected'?'按权益保护规则计算':'请查阅原始复核记录'
const amount = (n:string) => typeof n!=='string' || !/^[0-9]+$/.test(n) ? '待核对' : '¥' + String(BigInt(n)/100n) + '.' + String(BigInt(n)%100n).padStart(2,'0')
const status = (r:Receipt, now:number) => r.cancelledAt !== null ? '已停服' : r.starts > now ? '待生效' : r.ends > now ? '有效' : '已到期'
let controller:AbortController|undefined
function clear(){
  controller?.abort()
  report.value = undefined
  error.value = ''
  loading.value = false
}
async function load(page=1) {
  clear()
  opened.value = true
  const query = search.value.trim().toLowerCase()
  if (query && !/^(?:[1-9][0-9]{0,19}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/.test(query)) {
    error.value = '请输入完整的订单号或数字客户编号。'
    return
  }
  const current = controller = new AbortController()
  loading.value = true
  try {
    const {data} = await request.post<{data:Report}>('/platform/pricing/membership/receipts/search',
      {page, state:state.value, search:query}, {signal:current.signal})
    if (!current.signal.aborted) report.value = data
  } catch {
    if (!current.signal.aborted) error.value = '订单暂时无法读取，请重新查询。'
  } finally {
    if (!current.signal.aborted) loading.value = false
  }
}
function reset(){ search.value=''; state.value='all'; void load() }
onMounted(()=>{if (opened.value) void load()})
onBeforeUnmount(clear)
</script>

<template>
  <section class="orders" aria-label="全站会员订阅记录">
    <header>
      <h2>{{ embedded ? '客户订阅记录 · 全站会员' : '全站会员订单' }}</h2>
      <button v-if="embedded" type="button" :aria-expanded="opened"
        @click="opened ? (opened=false, clear()) : load()">{{opened?'收起订单':'查看已付款订单'}}</button>
    </header>
    <template v-if="opened">
      <p>每笔实付只计一次。时间为北京时间。退款复核记录仅供核对，实际退款以支付渠道凭证为准。</p>
      <form @submit.prevent="load()">
        <label>订单号或客户编号<input v-model="search" @input="clear" maxlength="36" autocomplete="off" placeholder="输入完整编号"/></label>
        <label>筛选订单<select v-model="state" @change="load()">
          <option value="all">全部已付款</option>
          <option value="active">有效</option><option value="scheduled">待生效</option>
          <option value="expired">已到期</option><option value="stopped">已停服</option>
          <option value="pending">待复核退款申请</option>
          <option value="reviewed">有退款复核记录</option>
        </select></label>
        <button class="primary" :disabled="loading" type="submit">查询订单</button>
        <button type="button" @click="reset">重置</button>
      </form>
      <p v-if="error" role="alert">{{error}}</p>
      <p v-else-if="loading" role="status">正在读取订单…</p>
      <p v-else-if="report && !report.available" role="status">会员账务表尚未就绪，暂时无法查看订单。</p>
      <template v-else-if="report?.available">
        <p role="status">共 {{report.total}} 笔 · 截至 {{time(report.asOf)}}</p>
        <p v-if="state==='pending'">按申请时间从早到晚排列。请核对原订单、服务记录和适用条款，保留最早申请时间。</p>
        <details v-for="r in report.rows" :key="r.id">
          <summary>客户 #{{r.customerId}} · {{r.months}} 个月 · {{amount(r.amountMinor)}} · {{status(r,report.asOf)}}
            <span v-if="r.reviews.length"> · 有退款复核记录</span>
            <span v-else-if="r.requestedAt"> · 待复核</span>
          </summary>
          <p>订单 {{r.id}} · 条款 {{r.termsVersion}}</p>
          <p v-if="r.offsetMinor!=='0'">余额抵扣 {{amount(r.offsetMinor)}} · 外部实付 {{amount(r.externalMinor)}}</p>
          <p>付款 {{time(r.paidAt)}} · 服务期 {{time(r.starts)}} 至 {{time(r.ends)}}</p>
          <p v-if="r.requestedAt && r.requestReason" class="review">收到退款申请 {{time(r.requestedAt)}} · {{reasons[r.requestReason]}}</p>
          <p v-if="r.cancelledAt">停服 {{time(r.cancelledAt)}}</p>
          <p v-for="(review,index) in r.reviews" :key="index" class="review">
            {{time(review.recordedAt)}} 复核 · {{basis(review.basis)}}<br/>
            申请 {{time(Number(review.requestedAt))}} · 终止 {{time(Number(review.terminatedAt))}}<br/>
            应退 {{amount(review.targetMinor)}} · <template v-if="review.restoreOffsetMinor!=='0'">其中退回余额 {{amount(review.restoreOffsetMinor)}} · </template>已记录退回 {{amount(review.returnedMinor)}} ·
            当时待退 {{amount(review.dueMinor)}}
          </p>
          <p v-if="r.reviews.length">复核记录仅供核对。实际退款请查支付渠道凭证。</p>
          <p v-if="r.reviews.length>1">历次复核各自包含当时的累计退款，请勿相加。</p>
        </details>
        <div v-if="report.total>20" class="paging">
          <button type="button" :disabled="report.page===1" @click="load(report.page-1)">上一页</button>
          <span>第 {{report.page}} 页</span>
          <button type="button" :disabled="report.page*20>=report.total" @click="load(report.page+1)">下一页</button>
        </div>
      </template>
    </template>
  </section>
</template>

<style scoped>
.orders{background:white;color:#192b46;min-width:0;padding:clamp(16px,2vw,26px);border:1px solid #dce4f1;border-radius:14px;overflow-wrap:anywhere}
header,form,.paging{display:flex;align-items:center;flex-wrap:wrap;gap:12px}
header{justify-content:space-between}
h2{font-size:18px;margin:0}
p{font-size:14px;color:#50617b;line-height:1.7;margin:12px 0}
p[role=alert]{color:#a01c30}
form{align-items:flex-end;padding:8px 0}
label{font-weight:600;font-size:14px;display:grid;gap:6px;min-width:0}
label:first-child{flex:1 1 290px}
input,select,button{font:inherit;font-size:14px;min-width:0;padding:8px 12px;border-radius:8px;background:white;color:#203e73;border:1px solid #c4d2e8;min-height:42px}
button.primary{background:#2158cd;color:white;border-color:#2158cd}
button:disabled{opacity:.5}
details{border-top:1px solid #e0e7f3;padding:14px 0}
summary{font-weight:600;cursor:pointer}
.review{background:#f4f7fc;padding:8px 12px}
</style>
