<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { request } from '@/api/http'
defineEmits<{ orders:[] }>()
type Summary = {available:false} | {
  available:true; activeCustomers:number; todayOrders:number; grossMinor:string; reviewedOrders:number; asOf:number
}
const data=ref<Summary>(), error=ref(false)
const controller = new AbortController()
const money = (minor:string) => '¥'+String(BigInt(minor)/100n)+'.'+String(BigInt(minor)%100n).padStart(2,'0')
onMounted(async()=>{
  try {
    data.value=(await request.get<{data:Summary}>('/platform/pricing/membership/summary',{signal:controller.signal})).data
  } catch {
    if (!controller.signal.aborted) error.value=true
  }
})
onBeforeUnmount(()=>controller.abort())
</script>

<template>
  <section class="report" aria-label="全站会员概览">
    <header><h2>全站会员</h2><button v-if="data?.available" type="button" @click="$emit('orders')">查看订单 →</button></header>
    <p v-if="error" role="alert">会员统计暂不可用，请刷新重试。</p>
    <p v-else-if="!data" role="status">正在读取会员统计…</p>
    <p v-else-if="!data.available" role="status">会员账务表尚未就绪，暂无可核对的订单数据。</p>
    <template v-else>
      <dl>
        <div><dt>有效付费会员</dt><dd>{{data.activeCustomers}}</dd></div>
        <div><dt>今日付款笔数</dt><dd>{{data.todayOrders}}</dd></div>
        <div><dt>今日实付总额</dt><dd>{{money(data.grossMinor)}}</dd></div>
        <div><dt>累计有退款复核的订单</dt><dd>{{data.reviewedOrders}}</dd></div>
      </dl>
      <p>截至北京时间 {{new Date(data.asOf).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false})}}。每笔订单只计一次，实付总额未扣退款及手续费。</p>
    </template>
  </section>
</template>
<style scoped>
.report{background:#fff;border:1px solid #d9e4fa;border-radius:14px;padding:16px 20px;margin-bottom:14px}
header{display:flex;align-items:center;justify-content:space-between;gap:10px}
h2{margin:0;font-size:17px}
button{background:var(--bo-role-accent-soft);color:var(--bo-role-accent-strong);border:0;font-size:14px;font-weight:600;border-radius:8px;padding:9px 12px}
dl{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin:14px 0 0}
dl div{display:flex;flex-direction:column;justify-content:space-between}
dt,p{color:#526580;font-size:13px}
dd{margin:4px 0 0;font-size:clamp(20px,2vw,28px);font-weight:700;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
p{margin:10px 0 0}
p[role=alert]{color:#a01c30}
@media(max-width:740px){dl{grid-template-columns:repeat(2,minmax(0,1fr))}.report{padding:14px}}
</style>
