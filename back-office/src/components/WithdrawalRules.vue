<script setup lang="ts">
import {onMounted,ref} from 'vue'
import {request} from '@/api/http'
type Rule={configured:boolean;allowed:boolean;revision:number}
type Row=Rule&{code:string}
type Policy={global:Rule;reviewed:boolean;rows:Row[];more:boolean}
type Entry={id:string;month:number;payeeId:string;amountMinor:string;eligibleAt:number;frozen:number}
const emit=defineEmits<{refresh:[]}>()
const root='/platform/pricing/referrals/withdrawals'
const policy=ref<Policy>(), queue=ref<{reviewed:boolean;now:number;rows:Entry[]}>()
const filter=ref(''), reason=ref(''), busy=ref(false), error=ref(''),status=ref('')
const pending=ref<{code?:string;allowed:boolean;revision:number}>()
const reference=ref<Record<string,string>>({})
let last='',cursor=''
async function load(code='',after=''){
  if(busy.value)return
  pending.value=undefined;busy.value=true;error.value=''
  try{
    const [rules,items]=await Promise.all([
      request.get<{data:Policy}>(root+(code?'?code='+encodeURIComponent(code):after?'?after='+encodeURIComponent(after):'')),
      request.get<{data:NonNullable<typeof queue.value>}>(root+'/installments')
    ])
    policy.value=rules.data;queue.value=items.data;last=code;cursor=after
  }catch{policy.value=undefined;queue.value=undefined;error.value='提现规则或月度明细不可用，请核对数据表与权限。'}
  finally{busy.value=false}
}
function choose(rule:Rule,code?:string){
  pending.value={code,allowed:!rule.configured,revision:rule.revision}
  status.value='';reason.value=''
}
async function submit(path:string,payload:object){
  if(busy.value)return
  busy.value=true;error.value='';status.value=''
  try{
    await request.post(root+path,{...payload,confirmed:true})
    status.value=path?'本月奖励已核准。未发起转账。':'提现权限已保存。余额与计提比例不变。'
  }catch{error.value='保存失败。请刷新并核对权限、版本或退款状态。';return}
  finally{busy.value=false}
  emit('refresh')
  await load(last,cursor)
}
function approve(r:Entry){
  if(window.confirm('已核实当月服务、退款结案、实际收款和利益冲突。确认释放该笔奖励？'))
    void submit('/installments',{id:r.id,month:r.month,amountMinor:r.amountMinor,reference:reference.value[r.id+r.month]})
}
onMounted(()=>load())
</script>
<template>
<section class="withdrawals" aria-label="提现权限">
  <header><h4>提现权限</h4><button type="button" :disabled="busy" @click="load(last,cursor)">刷新权限</button></header>
  <p v-if="error" role="alert">{{error}}</p><p v-if="status" role="status">{{status}}</p>
  <template v-if="policy">
    <fieldset :disabled="busy||!!pending">
      <div class="setting">
        <strong>全站提现</strong>
        <button type="button" aria-label="全站提现" role="switch" :aria-checked="policy.global.allowed"
          :disabled="!policy.reviewed&&!policy.global.configured" @click="choose(policy.global)">
          {{policy.global.allowed?'已开启':policy.global.configured?'已暂停 · 点击关闭':'已关闭'}}</button>
      </div>
      <p>默认仅限站内抵扣。开启后仍须个人允许并人工审核。关闭不影响计提比例、已核准余额或个人设置。</p>
      <p v-if="!policy.reviewed">尚未登记合规审核，暂不能开启全站提现。</p>
      <form class="setting" @submit.prevent="load(filter.trim().toUpperCase())">
        <label>客户邀请码<input v-model="filter" maxlength="16" pattern="[A-Fa-f0-9]{16}" placeholder="16 位邀请码" /></label>
        <button>查找客户</button>
        <button type="button" @click="filter='';load()">查看全部</button>
      </form>
      <div v-for="r in policy.rows" :key="r.code" class="setting row">
        <code>{{r.code}}</code>
        <span>{{policy.global.allowed&&r.allowed?'可申请提现':'仅站内抵扣'}}</span>
        <button type="button" role="switch" :aria-checked="r.allowed" :aria-label="r.code+' 个人提现许可'" @click="choose(r,r.code)">
          {{r.allowed?'跟随全站':'个人禁用'}}</button>
      </div>
      <p v-if="!policy.rows.length">暂无匹配客户</p>
      <button type="button" v-if="policy.more" @click="load('',policy.rows.at(-1)?.code)">下一页</button>
    </fieldset>
    <form v-if="pending" class="confirm-rule" @submit.prevent="submit('',{...pending,reason:reason.trim()})">
      <strong>{{pending.code||'全站'}} · {{pending.allowed?(pending.code?'恢复跟随全站':'允许申请提现'):'仅限站内抵扣'}}</strong>
      <p>保存后立即生效。已提交但尚未转账的申请仍须核对权限。请先核对在途付款。</p>
      <label>变更原因<input v-model="reason" required minlength="5" maxlength="300" /></label>
      <button :disabled="busy||reason.trim().length<5">确认变更提现权限</button>
      <button type="button" :disabled="busy" @click="pending=undefined">取消</button>
    </form>
    <details v-if="queue"><summary>按月核准奖励 · 待处理及未到期（最多 100 笔）</summary>
      <p v-if="!queue.rows.length">暂无待核准奖励</p>
      <form v-for="r in queue.rows" :key="r.id+r.month" @submit.prevent="approve(r)">
        <p>#{{r.payeeId}} · {{r.id}} · 第 {{r.month}} 月 · ¥{{BigInt(r.amountMinor)/100n}}.{{String(BigInt(r.amountMinor)%100n).padStart(2,'0')}}</p>
        <span v-if="r.frozen">退款处理中</span>
        <span v-else-if="r.eligibleAt>queue.now">最早审核时间 {{new Date(Number(r.eligibleAt)).toLocaleString()}}</span>
        <template v-else>
          <label>结案凭证<input v-model="reference[r.id+r.month]" required pattern="[a-zA-Z0-9_\-]{6,96}" /></label>
          <button :disabled="busy||!queue.reviewed">核准本月奖励</button>
        </template>
      </form>
    </details>
  </template>
</section>
</template>
<style scoped>
.withdrawals{border:1px solid #d8e2ee;border-radius:12px;padding:18px;margin:16px 0;background:#fff;overflow-wrap:anywhere}
header,.setting{display:flex;align-items:center;flex-wrap:wrap;gap:12px;justify-content:space-between}
.setting.row{border-top:1px solid #e0e8f2;padding:10px 0}
fieldset{border:0;min-width:0;margin:0;padding:0}
button,input{font:inherit;border:1px solid #bfcde5;border-radius:8px;padding:8px 12px;background:white;color:#22458c;max-width:100%}
button[aria-checked=true]{background:#e8f6f0;color:#145943;border-color:#9aceb8}
button:disabled{opacity:.55}
button:not(:disabled),summary{cursor:pointer}
.confirm-rule{padding:12px;background:#f0f5ff;display:flex;gap:12px;flex-wrap:wrap}
p{color:#51647c;line-height:1.65}
[role=alert]{color:#a61c2f}
</style>
