<script setup lang="ts">
import {onMounted,onBeforeUnmount,computed,ref} from 'vue'
import OwnerInvitation from './OwnerInvitation.vue'
import {request} from '@/api/http'
import {useAuthStore} from '@/stores/auth'
type Owner={pendingUntil:number|null;id:string;displayName:string;applications:string[];pricingPermissions:string[]}
type Event={eventId:string;occurredAt:number;actorId:string;action:string;application:string|null;targetId:string;reason:string;beforeDetails:Record<string,unknown>|null;afterDetails:Record<string,unknown>|null}
type Reply<T>={data:T}
const auth=useAuthStore(),base='/platform/owner-administration',owners=ref<Owner[]>([]),events=ref<Event[]>([]),eligible=ref(false),loading=ref(false),page=ref(1),total=ref(0),actor=ref(''),error=ref('')
const unclaimed=ref<{id:string;displayName:string}[]>([])
const companyOwners=ref(false), needsLink=ref(false)
const canInvite=computed(()=>eligible.value && auth.canCreateOwner && !needsLink.value)
let alive=true,generation=0
const actionLabel=(action:string)=>({'subscription.limits':'调整用量预算','subscription.gift':'赠送订阅','subscription.delegate':'调整赠送权限','commission.personal':'调整本人佣金资格','commission.hold':'调整佣金安全期','commission.invitees':'调整推荐码资格','referral.unlinked':'解除推荐关系','commission.members':'普通用户佣金设置','referral.rate':'调整推荐费率','commission.cleared':'登记佣金付款','bundles.draft_saved':'保存组合优惠草稿','bundles.published':'发布组合优惠','bundles.withdrawn':'停止组合优惠','owner.company_linked':'关联公司账号','owner.created':'新增所有者','owner.invitation_reissued':'重新签发邀请','owner.recovery_status_changed':'恢复设置变更','owner.credential_recovered':'凭证恢复','staff.reviewer_created':'创建审核账号','staff.totp_staged':'准备绑定验证器','staff.totp_enrolled':'绑定验证器','staff.totp_reset':'重置验证器','pricing.membership_published':'发布全站会员价格','pricing.membership_withdrawn':'撤回全站会员价格','pricing.membership_draft_saved':'保存全站会员草稿','pricing.draft_saved':'保存价格草稿','pricing.published':'发布价格','pricing.plan_withdrawn':'停售方案'} as Record<string,string>)[action]??action
const appLabel=(value:string|null)=>({'simulation':'模拟平台','atlas-simulation':'Simulation Atlas','atlas-ai':'Modern AI Atlas'} as Record<string,string>)[value??'']??value??'公司账号'
function details(value:Record<string,unknown>|null){if(!value)return '—';if(Array.isArray(value.applications)&&typeof value.discountBps==='number')return value.applications.map(v=>appLabel(String(v))).join(' + ')+` · ${value.intervalMonths}个月 · ${value.discountBps/100}%优惠 · ${value.available?'提供优惠':'已停止优惠'}`;const terms=value.terms as {intervalMonths?:number;available?:boolean;trial?:{enabled:boolean;days:number}}|undefined;if(typeof value.price==='string'&&!terms&&value.membership)return '全站会员 · ¥'+value.price+' / 月 · 仅草稿 · 修订'+String(value.revision);if(typeof value.price==='string')return `¥${value.price} · ${terms?.intervalMonths??'历史'}个月 · ${terms?.available===false?'已停售':'可购买'} · ${terms?.trial?.enabled?terms.trial.days+'天试用':'无试用'} · 修订${value.revision}`;return JSON.stringify(value)}
async function load(){const ticket=++generation;loading.value=true;error.value='';try{const [a,b]=await Promise.all([request.get<Reply<{canCreateOwner:boolean;companyOwners?:boolean;linked?:boolean;owners:Owner[];unclaimed:typeof unclaimed.value}>>(base),request.get<Reply<{rows:Event[];total:number}>>(base+'/audit',{params:{page:page.value,pageSize:20,...(actor.value?{actorId:actor.value}:{})}})]);if(!alive||ticket!==generation)return;companyOwners.value=a.data.companyOwners===true;eligible.value=a.data.canCreateOwner===true;needsLink.value=eligible.value && companyOwners.value && !a.data.linked;unclaimed.value=a.data.unclaimed??[];owners.value=a.data.owners;events.value=b.data.rows;total.value=b.data.total;}catch(e){if(alive&&ticket===generation)error.value=e instanceof Error?e.message:'读取失败'}finally{if(alive&&ticket===generation)loading.value=false}}
onMounted(load)
onBeforeUnmount(()=>{alive=false})
</script>
<template>
<section class="owners-page">
 <header><div><h2>所有者与操作记录</h2><p>每位所有者独立登录。重要操作记录操作者、时间、对象及变更内容。</p></div><button @click="load" :disabled="loading">刷新记录</button></header>
 <p v-if="error" role="alert" class="error">{{error}}</p>
 <article><h3>公司所有者</h3><p>每位所有者使用自己的账号和验证器。定价变更会记录到本人名下。</p>
 <table><thead><tr><th>账号</th><th>姓名 / 显示名称</th><th>应用范围</th></tr></thead><tbody><tr v-for="owner in owners" :key="owner.id"><td>{{owner.id}}<small v-if="owner.id===auth.userInfo?.id">（当前账号）</small><small v-if="owner.pendingUntil">（待绑定）</small></td><td>{{owner.displayName}}</td><td>{{owner.applications.map(appLabel).join('、')}}</td></tr></tbody></table>
 </article>
 <p v-if="needsLink">请退出后台并在登录页选择「关联已有所有者账号」。关联后即可签发邀请。</p>
 <OwnerInvitation v-if="canInvite" :company-owners="companyOwners"  :owners="owners" :unclaimed="unclaimed" @changed="load" />
 <article><h3>重要操作记录</h3><p>保存草稿与正式发布分别记录；仅发布或确认停售才影响新购买。记录不支持在控制台修改或删除。</p>
 <label>按操作者筛选<select aria-label="按操作者筛选" v-model="actor" @change="page=1;load()"><option value="">全部操作者</option><option v-for="owner in owners" :key="owner.id" :value="owner.id">{{owner.displayName}}（{{owner.id}}）</option></select></label>
 <div class="table-scroll"><table><thead><tr><th>时间</th><th>操作者</th><th>操作 / 对象</th><th>变更前</th><th>变更后</th><th>原因</th></tr></thead><tbody><tr v-for="e in events" :key="e.eventId"><td>{{new Date(e.occurredAt).toLocaleString()}}</td><td>{{e.actorId}}</td><td>{{actionLabel(e.action)}}<br>{{appLabel(e.application)}}<br><small>{{e.targetId}}</small></td><td>{{details(e.beforeDetails)}}</td><td>{{details(e.afterDetails)}}</td><td>{{e.reason}}</td></tr></tbody></table></div><p v-if="!events.length&&!loading">暂无重要操作记录。</p>
 <div class="paging"><button @click="page--;load()" :disabled="page<=1||loading">上一页</button><span>第{{page}}页 / 共{{total}}条</span><button @click="page++;load()" :disabled="page*20>=total||loading">下一页</button></div>
 </article>
</section>
</template>
<style scoped>
.owners-page{display:grid;gap:18px;color:#182335}.owners-page header{display:flex;align-items:center;justify-content:space-between}.owners-page h2{font-size:25px}.owners-page p{color:#65738a;line-height:1.7}.owners-page article{padding:24px;background:white;border:1px solid #e2e8f0;border-top:4px solid #748fff;border-radius:14px}.owners-page button{border:1px solid #dbe1ed;border-radius:7px;background:white;padding:10px 14px;margin:8px 8px 0 0;color:#263851;cursor:pointer}.owners-page button.primary{background:#2960ff;color:white;border-color:#2960ff}.owners-page button:disabled{opacity:.45;cursor:default}.owners-page label{display:grid;gap:8px;font-weight:600}.owners-page input:not([type=checkbox]),.owners-page select{width:100%;min-height:40px;border:1px solid #cdd7e5;border-radius:6px;padding:8px;background:white}.fields{display:grid;grid-template-columns:1fr 1fr;gap:18px}.owners-page .confirm{display:flex;margin:22px 0;align-items:center}.owners-page table{border-collapse:collapse;width:100%;font-size:13px;margin:16px 0;text-align:left}.owners-page th,.owners-page td{border-bottom:1px solid #e6ebf3;padding:12px;vertical-align:top;overflow-wrap:anywhere}.owners-page small{color:#64748b}.table-scroll{overflow-x:auto}.paging{display:flex;align-items:center;gap:12px}.owners-page .error{color:#b42318}@media(max-width:800px){.fields{grid-template-columns:1fr}.owners-page header{display:block}}
</style>
