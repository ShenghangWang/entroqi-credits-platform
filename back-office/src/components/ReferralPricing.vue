<script setup lang="ts">
import {computed, onMounted, ref, watch} from 'vue'
import WithdrawalRules from './WithdrawalRules.vue'
import ReferralControls from './ReferralControls.vue'
import {request} from '@/api/http'

defineProps<{company?:boolean}>()
type Rate={bps:number;revision:number}
type Payout={canSettle:boolean;id:string;payeeId:string;amountMinor:string;state:string;requestedAt:number;actor?:string;reference?:string}
type Settings={
  safety:{revision:number;days:number}
  requests:Payout[]
  memberRate:Rate
  discount:Rate
  members:(Rate&{code:string})[]
  history:(Rate&{scope:string;changedAt:number;actor:string;reason:string})[]
  entries:{payeeId:string;quoteId:string;paidMinor:string;amountMinor:string;bps:number;kind:string;recordedAt:number}[]
}
const path='/platform/pricing/referrals'
const data=ref<Settings>(), scope=ref('discount'), percent=ref(''), reason=ref(''), confirmed=ref(false)
const error=ref(''), message=ref(''), busy=ref(false)
const selected=computed(()=>scope.value==='discount'?data.value?.discount:scope.value==='member-rate'?data.value?.memberRate:data.value?.members.find(a=>'member-'+a.code===scope.value))
const commission=computed(()=>scope.value!=='discount')
const rate=(bps:number)=>(bps/100).toFixed(2)+'%'
const name=(key:string)=>key==='discount'?'用户推荐奖励':key==='member-rate'?'默认佣金':'推荐码 '+key.slice(7)+' 的佣金'
function money(value:string|bigint){
  const n=BigInt(value), abs=n<0n?-n:n
  return (n<0n?'−':'')+'¥'+abs/100n+'.'+String(abs%100n).padStart(2,'0')
}
const bps=computed(()=>{
  const m=/^(\d{1,2})(?:\.(\d{1,2}))?$/.exec(percent.value)
  if(!m)return null
  const n=Number(m[1])*100+Number((m[2]||'').padEnd(2,'0'))
  return n<=9900?n:null
})
const example=computed(()=>4900n*BigInt(bps.value??0)/10000n)
let attempt=''
watch([percent,reason,scope],()=>{attempt='';confirmed.value=false;message.value=''}, {flush:'sync'})
function reset(){
  reason.value='';confirmed.value=false
  percent.value=selected.value?(selected.value.bps/100).toString():''
}
watch(scope,reset)
async function refresh(){
  const result=await request.get<{data:Settings}>(path)
  data.value=result.data
  if(!selected.value)scope.value='discount'
  reset()
}
async function reload(){
  busy.value=true;error.value=''
  try{await refresh()}catch{error.value='无法载入推荐规则，请刷新重试。'}
  finally{busy.value=false}
}
async function save(){
  if(busy.value||!selected.value||bps.value===null||!confirmed.value||reason.value.trim().length<5)return
  busy.value=true;error.value=''
  const applied=rate(bps.value), target=name(scope.value)
  attempt ||= crypto.randomUUID()
  try{
    await request.post(path,{scope:scope.value,bps:bps.value,expectedRevision:selected.value.revision,
      reason:reason.value.trim(),reviewed:true,idempotencyKey:attempt})
    await refresh()
    message.value=target+'已更新至 '+applied+'。已获得的奖励和已确认的报价保持不变。'
  }catch{error.value='未能确认变更。请刷新并核对操作记录后再试。'}
  finally{busy.value=false}
}
const days=ref(7),holdReason=ref(''),holdConfirmed=ref(false)
watch(data,value=>{if(value)days.value=value.safety.days})
watch([days,holdReason],()=>{holdConfirmed.value=false},{flush:'sync'})
async function saveSafety(){
  if(!data.value||busy.value||!holdConfirmed.value)return
  busy.value=true;error.value='';message.value=''
  try{
    await request.post(path+'/safety',{days:days.value,revision:data.value.safety.revision,reason:holdReason.value.trim(),idempotencyKey:crypto.randomUUID(),confirmed:true})
    await refresh()
    holdReason.value=''
    message.value='安全期已保存，仅影响后续新报价。'
  }catch{error.value='请刷新核对安全期和权限。'}
  finally{busy.value=false}
}
const references=ref<Record<string,string>>({})
const checked=ref<Record<string,boolean>>({})
async function clear(r:Payout){
  if(busy.value||!checked.value[r.id])return
  busy.value=true;error.value='';message.value=''
  try{
    await request.post(path+'/clear',{id:r.id,payeeId:r.payeeId,amountMinor:r.amountMinor,confirmed:true,reference:references.value[r.id]})
    await refresh()
    message.value='已登记外部付款。后台未发起转账。'
  }catch{error.value='请刷新核对退款、申请金额和外部凭证。请勿重复转账。'}
  finally{busy.value=false}
}
async function cancelRequest(r:Payout){
  if(busy.value||!window.confirm('请确认未转账且没有在途款项。取消后恢复可用余额。'))return
  busy.value=true;error.value=''
  try{
    await request.post(path+'/withdrawals/cancel',{id:r.id,reason:'人工确认未转账，撤销申请',confirmed:true})
    await refresh()
  }catch{error.value='请核对申请状态。'}finally{busy.value=false}
}
onMounted(reload)
</script>
<template>
<section class="referrals" aria-labelledby="ref-title">
  <header><h3 id="ref-title">推荐奖励与直接推荐佣金</h3><button type="button" :disabled="busy" @click="reload">刷新规则</button></header>
  <p v-if="company">全站会员仅限直接邀请。受邀人首购首月优惠与邀请人逐月奖励由「定价与收费方案」管理。不得利用师生关系或采购职权获利。</p>
  <p v-else>用户可以在注册时填写邀请码，也可以在个人中心补填一次。保存后不能更换。每人首次接受邀请时，若减免比例大于 0，邀请人可获得一个优惠月。每个服务月最多使用一份，季付和年付按月分摊，组合订阅先计算组合优惠。已确认的订单价格不变。</p>
  <WithdrawalRules v-if="company" @refresh="reload"/>
  <ReferralControls :company="company" :owner="true" @personal="reload"/>
  <details v-if="data"><summary>佣金安全期 · 当前 {{data.safety.days}} 天</summary>
    <p>从付款次日零时按北京时间计算。安全期结束后仍须核实交易不可退款、无争议。变更只影响新报价。</p>
    <form @submit.prevent="saveSafety"><fieldset :disabled="busy">
      <label>安全期（天）<input v-model.number="days" type="number" min="7" max="365" step="1" required/></label>
      <label>安全期调整依据<input v-model="holdReason" minlength="5" maxlength="300" required/></label>
      <label class="confirm"><input v-model="holdConfirmed" type="checkbox"/>已核对退款期限与安全期</label>
      <button class="primary" :disabled="!holdConfirmed||days===data.safety.days">保存安全期</button>
    </fieldset></form>
  </details>
  <form v-if="!company&&data&&selected" @submit.prevent="save">
    <fieldset :disabled="busy">
      <label>调整对象<select v-model="scope"><option value="discount">用户推荐奖励</option><option value="member-rate">默认佣金</option>
        <option v-for="a in data.members" :key="a.code" :value="'member-'+a.code">{{a.code}} · {{a.revision?'单独设置':'默认'}} {{rate(a.bps)}}</option>
      </select></label>
      <label>{{scope==='member-rate'?'默认佣金比例':commission?'个人佣金比例':'推荐减免比例'}}（%）<input v-model="percent" inputmode="decimal" maxlength="5" required autocomplete="off"/></label>
      <p>当前 {{rate(selected.bps)}} · 版本 {{selected.revision}}。<span v-if="scope==='member-rate'">此比例仅适用于有资格且未单独设置费率的用户。请通过总开关和推荐码管理资格。</span><span v-else>填 0 可暂停后续{{commission?'佣金':'奖励'}}。</span></p>
      <p v-if="bps===null" role="alert">请填写 0 至 99 的百分比，最多两位小数。</p>
      <p v-else class="example">以 ¥49.00 为例，<template v-if="commission">每笔实付预计计提 {{money(example)}} 佣金。</template>
        <template v-else>减免 {{money(example)}}，应付 {{money(4900n-example)}}。</template></p>
      <p v-if="commission">确认后，直接受邀人新购或手动续订时的新报价采用新比例。已确认的报价和已计提的佣金保持原比例。仅按核实后的实付金额计提，退款按原金额冲回。</p>
      <p v-else>注册时填写邀请码，按注册时的比例计算。之后补填，按首次确认成功时的比例计算。已获得的优惠月保留原比例，即使尚未使用。</p>
      <p v-if="commission">此处不转账。禁止向影响采购的人员支付佣金，也不得利用师生关系推广获利。</p>
      <p v-if="commission&&scope!=='member-rate'">仅调整该用户自己的直接推荐佣金，不改变新用户的资格。</p>
      <label>调整原因<input v-model="reason" minlength="5" maxlength="400" placeholder="记录调整依据，请勿填写个人联系方式" required/></label>
      <label class="confirm"><input v-model="confirmed" type="checkbox" required/>{{commission?'已核对推广资格、披露和利益冲突，并确认新费率。':'已核对成本和优惠比例，确认对今后首次接受的邀请生效。'}}</label>
      <button class="primary" :disabled="!confirmed||bps===null||(scope==='member-rate'&&bps===0)||reason.trim().length<5||bps===selected.bps">确认调整</button>
    </fieldset>
  </form>
  <p v-if="error" role="alert">{{error}}</p><p v-if="message" role="status">{{message}}</p>
  <div v-if="data?.requests.length">
    <h4>人工结算</h4>
    <p>仅结算安全期已满、退款和争议均已核实关闭的佣金。转账前刷新，核实收款人和金额。在外部完成转账后，仅在此登记凭证号。</p>
    <form v-for="r in data.requests" :key="r.id" @submit.prevent="clear(r)">
      <p>收款人 #{{r.payeeId}} · {{money(r.amountMinor)}} · {{new Date(r.requestedAt).toLocaleString()}} · {{r.id}}</p>
      <p v-if="r.state==='requested'&&!r.canSettle">暂停转账，请核对提现权限、可用余额与退款状态。</p>
      <fieldset v-if="r.state==='requested' && r.canSettle" :disabled="busy">
        <label>付款凭证号<input v-model="references[r.id]" pattern="[a-zA-Z0-9_\-]{6,96}" required /></label>
        <label class="confirm"><input v-model="checked[r.id]" type="checkbox" required/>已人工转账并核对金额</label>
        <button class="primary" :disabled="!checked[r.id]">标记已结清</button>
      </fieldset>
      <button v-if="company && r.state==='requested'" type="button" :disabled="busy" @click="cancelRequest(r)">未转账 · 撤销申请</button>
      <p v-if="r.state!=='requested'">{{r.state==='paid'?'已结清':'已撤销'}} {{r.actor}} {{r.reference}}</p>
    </form>
  </div>
  <details v-if="data && (!company||data.entries.length)"><summary>费率变更与佣金记录</summary>
    <p v-if="!data.history.length&&!data.entries.length">暂无记录。</p>
    <p v-for="h in data.history" :key="h.scope+h.revision">{{new Date(h.changedAt).toLocaleString()}} · {{name(h.scope)}} · {{rate(h.bps)}} · {{h.actor}} · {{h.reason}}</p>
    <p v-for="r in data.entries" :key="r.quoteId+r.kind">{{new Date(r.recordedAt).toLocaleString()}} · 收款人 #{{r.payeeId}} · {{r.kind==='accrual'?'计提':'冲回'}} {{money(r.amountMinor)}} · 实付 {{money(r.paidMinor)}} × {{rate(r.bps)}} · {{r.quoteId}}</p>
  </details>
</section>
</template>
<style scoped>
.referrals{border:1px solid #d9e2ec;background:white;padding:20px;border-radius:12px;margin:18px 0;color:#1d3449;overflow-wrap:anywhere}
header,.confirm{display:flex;align-items:center;gap:10px;flex-wrap:wrap}header{justify-content:space-between}
h3{margin:0}fieldset{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,210px),1fr));border:0;padding:0;gap:12px;min-width:0}
fieldset>*:nth-child(n+3){grid-column:1/-1;margin:0}
label:not(.confirm){display:grid;gap:6px}select,input:not([type=checkbox]){font:inherit;border:1px solid #b9c7d3;border-radius:6px;min-width:0;padding:8px}
.example{background:#f1f7fc;color:#125484;padding:10px;border-radius:6px}button{justify-self:start;cursor:pointer;border:1px solid #d1dce5;padding:8px 14px;border-radius:6px}button.primary{background:#1659ae;color:white}
button:disabled{opacity:.52;cursor:default}details{margin-top:16px}summary{cursor:pointer}[role=alert]{color:#942626}
</style>
