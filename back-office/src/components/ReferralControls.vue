<script setup lang="ts">
import {ref} from 'vue'
import {request} from '@/api/http'
defineProps<{owner:boolean;company?:boolean}>()
const emit=defineEmits<{personal:[]}>()
type Code={ownEnabled:boolean;ownConfigured:boolean;ownVersion:number;code:string;enabled:boolean;custom:boolean;version:number}
type Registry={master:{revision:number;configured:boolean;enabled:boolean;reviewed:boolean};rows:Code[];more:boolean}
type Review={id:string;kind:'members'|'code'|'personal'|'unlink';source?:string;code?:string;reason:string;enabled?:boolean;expires:number}
const base='/platform/pricing/referrals'
const registry=ref<Registry>(),pending=ref<Review>(),reason=ref(''),query=ref(''),buyer=ref('')
const busy=ref(false),error=ref(''),status=ref('')
const search=ref(''),cursor=ref('')
function fail(){error.value='操作未确认。请核对权限、审核状态和推荐码，刷新后再试。'}
async function lookup(code='',after=''){
  if(busy.value)return
  busy.value=true;error.value='';pending.value=undefined
  try{
    registry.value=(await request.get<{data:Registry}>(base+'/codes'+(code?'?code='+encodeURIComponent(code):after?'?after='+encodeURIComponent(after):''))).data
    search.value=code;cursor.value=after
  }catch{registry.value=undefined;fail()}
  finally{busy.value=false}
}
async function preview(kind:Review['kind'],row?:Code,reset=false){
  if(busy.value||!registry.value)return
  error.value='';status.value=''
  if(reason.value.trim().length<5){error.value='请填写至少五个字符的变更依据。';return}
  const {revision,configured}=registry.value.master
  const fields=row&&kind==='personal'?{kind,code:row.code,version:row.ownVersion,enabled:!row.ownConfigured}:row?{code:row.code,revision,version:row.version,enabled:!row.enabled}:
    kind==='unlink'?{kind,code:buyer.value.trim().toUpperCase()}:{kind,revision,enabled:reset?configured:!configured}
  busy.value=true
  try{pending.value=(await request.post<{data:Review}>(base+(kind==='code'?'/codes':'')+'/review',{...fields,reason:reason.value.trim()})).data}
  catch{fail()}finally{busy.value=false}
}
async function confirm(){
  const review=pending.value
  if(!review||busy.value)return
  busy.value=true;error.value=''
  try{
    await request.post(base+(review.kind==='code'?'/codes':'')+'/confirm',{id:review.id,confirmed:true})
    pending.value=undefined;reason.value='';buyer.value=''
    if(review.kind==='personal')emit('personal')
    status.value=review.kind==='personal'?'本人佣金资格已保存。':review.kind==='unlink'?'关系已解除，历史记录保留。':review.kind==='members'?'新受邀人总设置已保存，仅重置各码的新受邀人设置。':'该推荐码的设置已保存。'
  }catch{fail();return}finally{busy.value=false}
  await lookup(search.value,cursor.value)
}
function toggle(e:Event){if((e.target as HTMLDetailsElement).open){status.value='';void lookup()}else pending.value=undefined}
</script>
<template>
<details class="referral-controls" @toggle="toggle">
  <summary>{{company?'解除直接邀请关系':'推荐码与佣金资格'}}</summary>
  <p v-if="!company">本人佣金资格只决定该用户能否从直接推荐中赚取佣金。新受邀人佣金资格只影响今后首次使用此码的用户，包括注册时填写和个人中心补填。两项设置彼此独立，已接受邀请者的资格不变。</p>
  <p v-if="!company">例如，甲关闭新受邀人资格后邀请乙，乙仍可获得优惠月。乙邀请丙时，只看乙推荐码的设置。丙的消费只可能给乙带来佣金。</p>
  <p v-if="error" role="alert">{{error}}</p><p v-if="status" role="status">{{status}}</p>
  <fieldset :disabled="busy||!!pending">
    <div v-if="!company" class="controls">
      <form @submit.prevent="lookup(query.trim().toUpperCase())">
        <label>查找推荐码<input v-model="query" maxlength="16" pattern="[a-fA-F0-9]{16}" placeholder="16 位推荐码"/></label>
        <button>查找</button>
      </form>
      <button type="button" @click="query='';lookup()">全部推荐码</button>
      <button type="button" @click="lookup(search,cursor)">刷新设置</button>
    </div>
    <template v-if="registry">
      <p v-if="!company&&!registry.master.reviewed" class="notice">尚未登记法务和税务审核。普通用户佣金暂不可开启。</p>
      <label>变更依据<input v-model.trim="reason" maxlength="300" placeholder="至少五个字符，不填联系方式"/></label>
      <div class="controls" v-if="!company">
        <strong>新受邀人佣金总开关 · {{registry.master.enabled?'已开启':'已关闭'}}</strong>
        <template v-if="owner">
          <button type="button" role="switch" :aria-checked="registry.master.enabled" :disabled="!registry.master.reviewed&&!registry.master.configured" @click="preview('members')">{{registry.master.configured?'全部关闭':'全部开启'}}</button>
          <button type="button" :disabled="registry.master.configured&&!registry.master.reviewed" @click="preview('members',undefined,true)">重置全部新受邀人设置</button>
        </template>
      </div>
      <p v-if="!company">总设置决定默认值。无推荐码注册不自动取得佣金资格。逐码调整仅影响变更后首次确认此码的用户。关闭时仍可获得推荐优惠月。</p>
      <ul v-if="!company">
        <li v-for="r in registry.rows" :key="r.code">
          <code>{{r.code}}</code>
          <button v-if="owner" type="button" role="switch" :aria-checked="r.ownConfigured" :disabled="!registry.master.reviewed&&!r.ownConfigured"
            :aria-label="'推荐码 '+r.code+' 本人佣金资格'" @click="preview('personal',r)">本人佣金资格 · {{r.ownEnabled?'开':r.ownConfigured?'暂停':'关'}}</button>
          <span v-else>本人佣金资格 · {{r.ownEnabled?'开':'关'}}</span>
          <span>{{r.custom?'单独设置':'跟随总设置'}}</span>
          <button type="button" role="switch" :aria-checked="r.enabled" :disabled="!registry.master.reviewed&&!r.enabled" :aria-label="'推荐码 '+r.code+' 受邀人佣金'" @click="preview('code',r)">新受邀人佣金资格 · {{r.enabled?'开':'关'}}</button>
        </li>
      </ul>
      <p v-if="!company&&!registry.rows.length">没有匹配的推荐码。</p>
      <button v-if="!company&&registry.more" type="button" @click="lookup('',registry.rows.at(-1)?.code)">下一页</button>
      <form v-if="owner" @submit.prevent="preview('unlink')">
        <label>被推荐人的推荐码<input v-model="buyer" maxlength="16" pattern="[a-fA-F0-9]{16}" required/></label>
        <button>核对解除关系</button>
      </form>
    </template>
  </fieldset>
  <div v-if="pending" class="decision" role="region" aria-label="二次确认" aria-live="polite">
    <strong v-if="pending.kind==='members'">将把全部推荐码的新受邀人资格重置为{{pending.enabled?'开启':'关闭'}}，个人资格保持不变。</strong>
    <strong v-else-if="pending.kind==='personal'">将{{pending.enabled?'开启':'关闭'}}推荐码 {{pending.code}} 对应用户的本人佣金资格。</strong>
    <strong v-else-if="pending.kind==='code'">推荐码 {{pending.code}} 今后首次确认此码的直接受邀人将{{pending.enabled?'可以赚取直接推广佣金':'仅享推荐优惠月'}}。</strong>
    <strong v-else>永久解除推荐人 {{pending.source}} 与被推荐人 {{pending.code}} 的关系。不能重新绑定。</strong>
    <p>变更依据为“{{pending.reason}}”。{{pending.kind==='personal'?'仅影响本人在后续新报价中的佣金。已接受的报价、已赚佣金、本人推荐码的设置和受邀人资格保持不变。':pending.kind==='unlink'?'此关系不再产生新佣金。已赚取的佣金、优惠月及受邀人自己的资格保留。':'仅影响之后首次使用推荐码的用户。已确认的邀请、已接受订单和已赚取的奖励不受影响。'}}请在五分钟内确认。</p>
    <button type="button" :disabled="busy" @click="pending=undefined">取消</button>
    <button type="button" :disabled="busy" @click="confirm">{{pending.kind==='unlink'?'确认解除关系':pending.kind==='members'?'确认全部重置':pending.kind==='personal'?'确认本人资格':'确认此码设置'}}</button>
  </div>
</details>
</template>
<style scoped>
.referral-controls{margin:16px 0;padding:16px;border-radius:12px;color:#173754;background:#fff;border:1px solid #c8d8e4;line-height:1.55;overflow-wrap:anywhere}
summary{font-weight:650;cursor:pointer}fieldset{padding:0;border:0;min-width:0}
.controls,form,li{display:flex;flex-wrap:wrap;align-items:center;gap:10px;margin:10px 0}
label{display:flex;flex-wrap:wrap;gap:6px;align-items:center}input,button{max-width:100%;padding:7px 10px;font:inherit;border-radius:7px;border:1px solid #b0c5d7;background:#fff;color:inherit}
button{cursor:pointer}button:disabled{opacity:.55;cursor:default}button[aria-checked=true],.decision button:last-child{background:#105990;color:white}
.notice,[role=alert]{color:#933900}ul{list-style:none;padding:0}li{border-bottom:1px solid #dfe6ef;padding:6px 0}li button{margin-left:auto}
.decision{position:sticky;bottom:8px;padding:14px;background:#fff7e6;border:1px solid #cb841f;border-radius:10px;z-index:3}.decision button{margin-right:8px}
</style>
