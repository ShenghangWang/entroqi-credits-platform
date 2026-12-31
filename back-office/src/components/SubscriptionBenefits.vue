<script setup lang="ts">
import {ref,computed,onMounted,watch} from 'vue'
import ReferralControls from './ReferralControls.vue'
import {request} from '@/api/http'
defineProps<{company?:boolean}>()
type Limits={monthly:number;shareBps:number;demo:number;storageMiB:number;storageRate:number}
type Admin={id:string;label:string;enabled:boolean;revision:number}
type Product={application:string;admins:Admin[];history:{id:string;actor:string;code:string;starts:number;ends:number;months:number;reason:string;credits:number}[]
  changes:{scope:string;revision:number;actor:string;reason:string;recordedAt:number;payload:unknown}[]
  limits?:Limits;revision:number;demo:number}
type Dashboard={owner:boolean;manageCodes:boolean;products:Product[]}
const names:Record<string,string>={simulation:'仿真平台','atlas-ai':'现代 AI 图谱','atlas-simulation':'仿真图谱'}
const path='/platform/subscription-benefits'
const data=ref<Dashboard>(),product=ref(''),code=ref(''),months=ref(1),reason=ref(''),message=ref(''),error=ref(''),busy=ref(false)
const selected=computed(()=>data.value?.products.find(p=>p.application===product.value))
const limits=ref<Limits>()
const draft=ref<{label:string;body:Record<string,unknown>}>()
const date=(n:number)=>new Date(Number(n)).toLocaleString()
function reset(){
  reason.value='';draft.value=undefined;code.value='';months.value=1
  limits.value=selected.value?.limits?{...selected.value.limits}:undefined
}
watch(product,reset)
async function load(){
  const response=await request.get<{data:Dashboard}>(path)
  data.value=response.data
  if(!selected.value)product.value=response.data.products[0]?.application??''
  reset()
}
async function reload(){
  busy.value=true;message.value='';error.value=''
  try{await load()}catch{error.value='订阅管理暂时无法加载。'}
  finally{busy.value=false}
}
function review(label:string,fields:Record<string,unknown>){
  message.value='';error.value=''
  if(reason.value.trim().length<5){error.value='请先填写至少五个字符的操作依据。';return}
  draft.value={label,body:{application:product.value,reason:reason.value.trim(),revision:selected.value?.revision,idempotencyKey:crypto.randomUUID(),...fields}}
}
async function confirm(){
  if(!draft.value||busy.value)return
  busy.value=true;error.value=''
  try{
    await request.post(path,draft.value.body)
    draft.value=undefined
    await load()
    message.value='已记录。请核对下方操作记录。'
  }catch{error.value='请核对权限、账号、未完成的报价与设置版本。若结果不明，请刷新核对记录后再操作。'}
  finally{busy.value=false}
}
onMounted(reload)
</script>
<template>
<ReferralControls v-if="!company&&data?.manageCodes&&!data.owner" :owner="false"/>
<p v-if="!selected&&!error" role="status">{{busy?'正在读取赠送权限…':'当前账号没有获授权的赠送产品。'}}</p>
<details v-if="selected||error" open class="benefits">
  <summary>赠送订阅与用量管理</summary>
  <div v-if="selected">
    <fieldset :disabled="busy||!!draft">
      <label>产品<select v-model="product"><option v-for="p in data?.products" :key="p.application" :value="p.application">{{names[p.application]}}</option></select></label>
      <label>操作依据<input v-model="reason" minlength="5" maxlength="400" placeholder="请勿填写联系方式或密码"/></label>
      <h4>赠送订阅</h4>
      <p>按已有订阅到期日顺延。到期需手动续订，每月赠送 {{selected.demo}} 用量额度。此操作不产生收款或佣金。</p>
      <form @submit.prevent="review('向 '+code+' 赠送 '+months+' 个月，每月 '+selected.demo+' 额度',{kind:'gift',code,months})">
        <label>用户本人的邀请码<input v-model.trim="code" maxlength="16" pattern="[0-9A-F]{16}" required autocomplete="off"/></label>
        <small>请使用收赠人「个人中心」里的「我的邀请码」，不要填写其收到的邀请码。无需关联任何后台账号。</small>
        <label>赠送月数<input v-model.number="months" type="number" min="1" max="24" required/></label>
        <button type="button" @click="months=1">体验月 · 1 个月</button>
        <button>核对赠送</button>
      </form>
      <template v-if="data?.owner&&limits">
        <h4>管理员赠送权限</h4>
        <p v-if="!selected.admins.length">本产品暂无可授权的管理员。只读人员不可授权。</p>
        <p v-for="a in selected.admins" :key="a.id">{{a.label}} · {{a.id}}
          <button type="button" role="switch" :aria-checked="a.enabled" @click="review((a.enabled?'关闭':'开启')+a.id+' 的赠送权限',{kind:'delegate',admin:a.id,enabled:!a.enabled,revision:a.revision})">{{a.enabled?'关闭赠送权限':'开启赠送权限'}}</button>
        </p>
        <h4>新订阅的每月用量预算</h4>
        <p>确认后，用量和存储规则只影响新报价和新赠送。已确认的报价、已付周期和已赠送的月份保留原规则，结余额度不变。</p>
        <p>每额度最多承担 ¥0.01 成本。取月上限、扣佣后实收比例和成本审核余量的最低值。额度结转，失效期间冻结。调整不会启动外部服务。</p>
        <form @submit.prevent="review('付费月上限 '+limits.monthly+'，实收占比 '+limits.shareBps/100+'%，赠送月额度 '+limits.demo+'，含存储 '+limits.storageMiB+' MiB，超出每 GiB 每 720 小时 '+limits.storageRate+' 额度',{kind:'limits',limits:{...limits}})">
          <label>付费月上限<input v-model.number="limits.monthly" type="number" min="0" max="100000" required/></label>
          <label>实收占比（基点，100 = 1%）<input v-model.number="limits.shareBps" type="number" min="0" max="5000" required/></label>
          <label>赠送月额度<input v-model.number="limits.demo" type="number" min="0" max="100000" required/></label>
          <label>含存储（MiB）<input v-model.number="limits.storageMiB" type="number" min="0" max="1048576" required/></label>
          <label>超额存储（额度 / GiB / 720 小时）<input v-model.number="limits.storageRate" type="number" min="0" max="100000" required/></label>
          <p>仅计超出部分，按 MiB 和小时折算，每次预留向上取整。填 0 时禁止超额使用。</p>
          <button>核对预算</button>
        </form>
      </template>
    </fieldset>
    <div v-if="draft" class="review">
      <p>{{names[product]}} · {{draft.label}} · {{draft.body.reason}}</p>
      <button :disabled="busy" @click="confirm">确认操作</button>
      <button :disabled="busy" @click="draft=undefined">取消</button>
    </div>
    <details><summary>赠送记录与设置变更</summary>
      <p v-for="h in selected.history" :key="h.id">{{h.actor}} · {{h.code}} · {{h.months}} 个月 · {{date(h.starts)}} 至 {{date(h.ends)}} · {{h.credits}} 额度/月 · {{h.reason}}</p>
      <p v-for="h in selected.changes" :key="h.scope+h.revision">{{date(h.recordedAt)}} · {{h.actor}} · {{h.scope}} v{{h.revision}} · {{h.payload}} · {{h.reason}}</p>
    </details>
  </div>
  <p v-if="error" role="alert">{{error}}</p><p v-if="message" role="status">{{message}}</p>
  <button :disabled="busy" @click="reload">刷新记录</button>
</details>
</template>
<style scoped>
.benefits{background:#fff;padding:18px;border:1px solid #cedbe7;border-radius:12px;margin:12px 0;color:#21384d;overflow-wrap:anywhere}
summary{font-weight:600;cursor:pointer}fieldset{border:0;min-width:0;padding:10px 0}form,fieldset{display:flex;flex-wrap:wrap;align-items:end;gap:12px}
h4,p,form{width:100%;margin:6px 0}label{display:grid;gap:6px;min-width:0}button,input,select{font:inherit;border:1px solid #b9c9d6;border-radius:6px;padding:8px;min-width:0}
button{color:#fff;background:#1659ae;cursor:pointer;margin:6px 4px 0 0}button:disabled{opacity:.55}.review{padding:10px;background:#eef5ff}[role=alert]{color:#9a2828}
</style>
