<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { request } from '@/api/http'

type Named = { id: string; displayName: string }
type Mode = 'create' | 'replace-reviewer' | 'reissue'
type Handover = { ownerId: string; credential?: string; email?:string; qr: string; enrollmentExpiresAt: number }
const props = defineProps<{ companyOwners?:boolean; owners: (Named & {pendingUntil: number | null})[]; unclaimed: Named[] }>()
const emit = defineEmits<{ changed: [] }>()
const opened = ref(useRoute().query.create === '1')
const mode = ref<Mode>('create')
const form = reactive({ username:'', email:'', initialPassword:'', displayName:'', currentCredential:'', code:'', reason:'', confirmed:false })
const handover = ref<Handover>()
const visible = ref(false), busy = ref(false), error = ref(''), message = ref('')
const now = ref(Date.now())
const expired = computed(() => props.owners.filter(o => o.pendingUntil && o.pendingUntil <= now.value))
let key = '', generation = 0, timer: ReturnType<typeof setInterval>
watch(() => [form.username,form.email,form.displayName,form.reason,mode.value], () => {
  key = ''
  form.confirmed = false
}, {flush:'sync'})
function close() {
  generation++
  opened.value = false
  visible.value = false
  handover.value = undefined
  message.value = error.value = key = ''
  busy.value = false
  Object.assign(form, { username:'', email:'', initialPassword:'', displayName:'', currentCredential:'', code:'', reason:'', confirmed:false })
}
function begin(action:Mode, target?:Named) {
  close()
  mode.value = action
  form.username = target?.id ?? ''
  form.displayName = target?.displayName ?? ''
  opened.value = true
}
async function create() {
  if (busy.value || !form.confirmed) return
  const ticket = ++generation
  busy.value = true
  message.value = error.value = ''
  key ||= crypto.randomUUID()
  try {
    const {email,initialPassword,...fields}=form
    if(props.companyOwners && mode.value==='create')fields.username='owner_'+key
    const result = await request.post<{data: (Handover & {replayed:false}) | {replayed:true;ownerId:string}}>(
      '/platform/owner-administration/owners', { ...fields, ...(props.companyOwners?{email,initialPassword}:{}), mode:mode.value, idempotencyKey:key })
    if (generation !== ticket) return
    close()
    if (result.data.replayed) message.value = '此邀请已签发。凭证只显示一次，如未收到，请在邀请过期后重新签发。'
    else handover.value = result.data
    emit('changed')
  } catch (e) {
    if (ticket === generation) error.value = e instanceof Error ? e.message : '邀请未确认，请刷新记录核对。'
  } finally {
    if (ticket === generation) {
      form.initialPassword = form.currentCredential = form.code = ''
      busy.value = false
    }
  }
}
async function copyCredential() {
  if (!handover.value?.credential) return
  try {
    await navigator.clipboard.writeText(handover.value.credential)
    message.value = '已复制。请通过独立的安全渠道交付凭证。'
  } catch { error.value = '无法访问剪贴板，请选择显示凭证后手动复制。' }
}
onMounted(() => {
  window.addEventListener('pagehide',close)
  timer = setInterval(() => {
    now.value = Date.now()
    if (handover.value && handover.value.enrollmentExpiresAt <= now.value) {
      close()
      message.value = '邀请已过期。请核对账号状态后重新签发。'
      emit('changed')
    }
  }, 1000)
})
onBeforeUnmount(() => { clearInterval(timer); window.removeEventListener('pagehide',close); close() })
</script>
<template>
  <article class="invite" aria-label="所有者邀请">
    <template v-if="handover">
      <h3 role="status">已签发所有者邀请 · {{ handover.email ?? handover.ownerId }}</h3>
      <p v-if="handover.email">请让受邀者本人扫码，另行安全交付临时密码。个人公司账号密码不能交给他人。</p>
      <p v-else>仅显示一次。请当面扫码，并通过另一安全渠道交付操作员凭证。请勿把两者发在同一条消息里。</p>
      <div class="handover">
        <img :src="handover.qr" width="256" height="256" alt="Microsoft Authenticator 绑定二维码">
        <div>
          <strong>请于 {{ new Date(handover.enrollmentExpiresAt).toLocaleTimeString() }} 前完成绑定（本机时间）</strong>
          <p>Microsoft Authenticator → 添加账户 → 其他账户 → 扫描二维码</p>
          <p v-if="handover.email">受邀者用指定邮箱登录产品账号，打开「登录积分后台 → 绑定验证器」，输入邮箱、本人密码、邀请临时密码和动态验证码。确认绑定后用下一组验证码登录。</p>
          <template v-if="handover.credential">
          <p>登录积分后台 → 绑定验证器 → 输入账号、凭证和动态验证码 → 确认绑定。看到绑定成功后，用下一组验证码登录。</p>
          <label>新所有者独立凭证<input :type="visible ? 'text':'password'" :value="handover.credential" autocomplete="off" readonly></label>
          <button @click="visible = !visible">{{visible?'隐藏凭证':'显示凭证'}}</button>
          <button @click="copyCredential">复制新凭证</button>
          </template>
          <button class="primary" @click="close">已完成交付，清除显示</button>
        </div>
      </div>
    </template>
    <template v-else-if="!opened">
      <button class="primary" @click="begin('create')">创建公司所有者</button>
      <button v-for="r in unclaimed" :key="r.id" @click="begin('replace-reviewer',r)">将未绑定的审核账号 {{ r.id }} 改为所有者</button>
      <button v-for="r in expired" :key="r.id" @click="begin('reissue',r)">重新签发 {{ r.id }} 的过期邀请</button>
    </template>
    <form v-else @submit.prevent="create">
      <h3>{{mode === 'reissue'?'重新签发邀请':'创建公司所有者'}}</h3>
      <p>受邀者可管理你的应用及定价，包括发布价格，无法创建其他所有者。请在对方准备好扫码时签发，邀请有效期为 15 分钟。</p>
      <p class="warning" v-if="mode==='replace-reviewer'">将用所有者权限替换该账号的只读权限，原凭证立即失效。</p>
      <p class="warning" v-if="mode==='reissue'">原二维码和凭证将失效，已绑定的账号无法重发。</p>
      <fieldset :disabled="busy">
        <template v-if="companyOwners">
          <label>新所有者邮箱<input v-model.trim="form.email" type="email" maxlength="254" autocomplete="off" required></label>
          <label>邀请临时密码<input v-model="form.initialPassword" type="password" autocomplete="new-password" minlength="14" maxlength="128" placeholder="至少 14 位，含 6 种不同字符" required></label>
          <p class="wide">请让受邀者先用此邮箱在产品首页注册或登录。临时密码仅供首次绑定，不能使用受邀者的个人密码。</p>
        </template>
        <label v-else>新所有者账号<input v-model.trim="form.username" :readonly="mode!=='create'" pattern="[A-Za-z0-9_\-]{3,64}" maxlength="64" autocomplete="off" placeholder="3–64 位字母、数字、下划线或短横线" required></label>
        <label>姓名 / 显示名称<input v-model.trim="form.displayName" :readonly="mode==='reissue'" autocomplete="off" maxlength="80" required></label>
        <label class="wide">创建原因<input v-model.trim="form.reason" minlength="8" maxlength="300" placeholder="至少 8 个字符，勿填写凭证或验证码" required></label>
        <label>{{companyOwners?'当前公司账号密码':'当前所有者凭证'}}<input v-model="form.currentCredential" type="password" autocomplete="current-password" maxlength="128" required></label>
        <label>新的动态验证码<input v-model="form.code" autocomplete="one-time-code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" placeholder="请等待下一组 6 位数字" required></label>
        <label class="wide confirm"><input type="checkbox" v-model="form.confirmed" required>我已核对账号、应用与定价权限，并确认签发独立的所有者邀请和二维码</label>
      </fieldset>
      <button type="button" @click="close" :disabled="busy">取消</button>
      <button class="primary" type="submit" :disabled="busy||!form.confirmed">{{busy?'正在签发…':mode==='reissue'?'确认重新签发':'确认创建公司所有者'}}</button>
    </form>
    <p v-if="message" role="status">{{message}}</p>
    <p v-if="error" role="alert">{{error}}</p>
  </article>
</template>
<style scoped>
.invite {min-width:0;background:#fff;border:1px solid #dde4ef;border-radius:12px;padding:clamp(15px,3vw,26px)}
h3{margin:0 0 12px;font-size:18px}p{color:#53617a;line-height:1.7}.warning,[role=alert]{color:#96351e}
fieldset,.handover{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px;padding:0;border:0;margin:18px 0;min-width:0}
.handover{grid-template-columns:minmax(180px,256px) minmax(0,1fr);align-items:center}
img{width:100%;height:auto;max-width:256px;justify-self:center}
label{display:grid;gap:6px;font-weight:500}.wide{grid-column:1/-1}.confirm{display:flex;align-items:center}
input:not([type=checkbox]){width:100%;min-width:0;box-sizing:border-box;border-radius:7px;padding:10px;border:1px solid #bac8db}
button{cursor:pointer;padding:10px 15px;border-radius:8px;background:white;border:1px solid #bccae0;color:#203960;margin:6px 8px 0 0;overflow-wrap:anywhere}
.primary{background:#245bce;color:white;border-color:#245bce}button:disabled{opacity:.5;cursor:default}
@media(max-width:800px){fieldset,.handover{grid-template-columns:minmax(0,1fr)}}
</style>
