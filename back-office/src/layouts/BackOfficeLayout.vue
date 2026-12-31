<script setup lang="ts">
import { Icon } from '@iconify/vue'
import { computed, ref, watch } from 'vue'
import { RouterLink, RouterView, useRouter, useRoute } from 'vue-router'
import { useAuthStore } from '@/stores/auth'
import MembershipOrders from '@/components/MembershipOrders.vue'
import SubscriptionBenefits from '@/components/SubscriptionBenefits.vue'
import ReferralPricing from '@/components/ReferralPricing.vue'

const auth = useAuthStore()
const router = useRouter()
const route = useRoute()
const selectedApplicationCode = ref('all')
const menuOpen = ref(false)
const customer = ref('')
const owner = computed(() => auth.role === 'developer')
const roleLabel = computed(() => auth.isReadOnlyReviewer ? '只读审核' : owner.value ? '公司所有者' : '公司管理员')
const navItems = computed(() => {
  const prefix = owner.value ? 'developer-' : 'admin-'
  const benefits = auth.staffRewardsEnabled && !auth.isReadOnlyReviewer
  const items = [
    { label:'系统总览', anchor:prefix+'dashboard', icon:'view-dashboard-outline' },
    { label:'客户表', anchor:owner.value ? 'developer-customers' : 'admin-users', icon:'account-group-outline' },
  ]
  if (auth.permissions.includes('membership:read'))
    items.push({label:'会员订单',anchor:'orders',icon:'file-document-outline'})
  items.push({label:'流水表',anchor:prefix+'transactions',icon:'chart-line'})
  if (auth.permissions.includes('pricing:read'))
    items.push({label:'定价与收费方案',anchor:'pricing',icon:'calculator'})
  if (benefits) items.push({label:'赠送与用量',anchor:'benefits',icon:'cash-multiple'})
  if (benefits && auth.permissions.includes('membership:read') && auth.permissions.includes('pricing:publish'))
    items.push({label:'邀请与佣金',anchor:'invitations',icon:'handshake-outline'})
  if (owner.value) items.push(
    {label:'功能计费',anchor:'developer-billing',icon:'tune-variant'},
    {label:'管理员表',anchor:'developer-admins',icon:'shield-account-outline'},
    {label:'所有者与操作记录',anchor:'owners',icon:'shield-check-outline'},
  )
  return items
})
const current = computed(() => {
  const key = route.path === '/back-office' ? route.hash.slice(1) : route.path.split('/').pop()
  return navItems.value.find(i => i.anchor === key && (route.path !== '/back-office' || !['pricing','owners'].includes(i.anchor))) ?? navItems.value[0]
})
watch(() => route.fullPath, () => {
  menuOpen.value = false
  if (current.value.anchor !== 'orders') customer.value = ''
  window.scrollTo(0,0)
})
async function navigate(anchor:string) {
  menuOpen.value = false
  const path = ['pricing','owners'].includes(anchor) ? '/back-office/'+anchor : '/back-office'
  await router.push({path, hash:path === '/back-office' ? '#'+anchor : ''})
}
function showOrders(id = '') {
  customer.value = id
  void navigate('orders')
}
async function logout(){
  await auth.logout()
  await router.push('/back-office/login')
}
</script>

<template>
  <div class="back-office-layout" :class="owner ? 'role-theme-developer' : 'role-theme-admin'" @keydown.esc="menuOpen=false">
    <aside class="sidebar">
      <div class="brand-row">
        <RouterLink class="brand" to="/back-office" @click="menuOpen=false"><b>积</b>积分后台</RouterLink>
        <button class="menu" type="button" aria-controls="navigation" :aria-expanded="menuOpen" @click="menuOpen=!menuOpen">
          {{ menuOpen ? '收起菜单' : '菜单' }}
        </button>
      </div>
      <div id="navigation" class="navigation" :class="{open:menuOpen}">
        <nav aria-label="后台菜单">
          <button v-for="item in navItems" :key="item.anchor" type="button"
            :aria-current="current.anchor === item.anchor ? 'page' : undefined" @click="navigate(item.anchor)">
            <Icon :icon="'mdi:'+item.icon" />{{item.label}}
          </button>
        </nav>
        <div class="actions">
          <button type="button" @click="router.push('/back-office/recovery')"><Icon icon="mdi:lock-reset"/>凭证与账号恢复</button>
          <button type="button" @click="logout"><Icon icon="mdi:logout"/>退出后台</button>
        </div>
      </div>
    </aside>
    <div class="main">
      <header class="topbar">
        <h1>{{current.label}}</h1>
        <div class="staff"><span>{{roleLabel}}</span><b>{{auth.userName}}</b></div>
      </header>
      <div class="back-office-content">
        <MembershipOrders v-if="current.anchor==='orders'" :customer="customer" />
        <SubscriptionBenefits company v-else-if="current.anchor==='benefits'" />
        <ReferralPricing v-else-if="current.anchor==='invitations'" company />
        <RouterView v-else v-slot="{ Component }">
          <component v-if="route.path === '/back-office'" :is="Component" :active-console-page="current.anchor"
            v-model:selected-application-code="selectedApplicationCode" @view-orders="showOrders" />
          <component v-else :is="Component" />
        </RouterView>
      </div>
    </div>
  </div>
</template>

<style scoped>
.back-office-layout{display:grid;grid-template-columns:216px minmax(0,1fr);min-height:100vh;--bo-role-bg:#f4f7fc;--bo-role-sidebar:#101c34;--bo-role-accent:#255ddd;--bo-role-accent-strong:#204abc;--bo-role-accent-soft:#eaf1ff;background:var(--bo-role-bg);color:#132541}
.role-theme-admin{--bo-role-sidebar:#063f32;--bo-role-accent:#05735a;--bo-role-bg:#f3faf7;--bo-role-accent-soft:#ddf6ea;--bo-role-accent-strong:#065f46}
.sidebar{position:sticky;top:0;height:100dvh;overflow-y:auto;background:var(--bo-role-sidebar);color:#fff;display:flex;flex-direction:column;padding:22px 14px 14px}
.brand-row,.brand,.topbar,.staff,.sidebar button{display:flex;align-items:center}
.brand-row,.topbar{justify-content:space-between}
.brand{padding:0 10px;gap:12px;font-size:19px;font-weight:750}
.brand b{display:grid;place-items:center;width:36px;height:36px;background:var(--bo-role-accent);border-radius:10px}
.navigation{display:flex;flex-direction:column;flex:1;gap:24px;margin-top:24px}
nav,.actions{display:grid;gap:4px}
.actions{margin-top:auto;border-top:1px solid #ffffff30;padding-top:12px}
.sidebar button{border:0;border-radius:9px;padding:12px 14px;gap:11px;min-height:44px;font-size:14px;font-weight:550;color:#e1e8f6;background:none;text-align:left}
.sidebar svg{width:19px;height:19px}
.sidebar button:hover{background:#ffffff14}
.sidebar button[aria-current]{background:var(--bo-role-accent);color:white}
.sidebar button:focus-visible,.brand:focus-visible{outline:2px solid white}
.sidebar .menu{display:none}
.main{min-width:0;padding:0 clamp(16px,2.1vw,36px) 32px}
.topbar{gap:16px;min-height:80px}
h1{margin:0;font-size:24px;line-height:1.3;letter-spacing:.01em}
.staff{gap:10px;font-size:14px;min-width:0}
.staff span{font-size:12px;color:var(--bo-role-accent-strong);background:var(--bo-role-accent-soft);padding:4px 10px;border-radius:30px;white-space:nowrap}
.staff b{overflow:hidden;max-width:22vw;white-space:nowrap;text-overflow:ellipsis}
@media(max-width:880px){
 .back-office-layout{display:block}
 .sidebar{position:static;height:auto;padding:8px 12px;overflow:visible}
 .brand{font-size:17px;padding:0 2px}
 .brand b{width:32px;height:32px}
 .sidebar .menu{display:flex;border:1px solid #ffffff45;padding:8px 14px}
 .navigation{display:none;margin-top:12px;gap:8px;padding-bottom:6px}
 .navigation.open{display:flex}
 nav,.actions{grid-template-columns:repeat(2,minmax(0,1fr))}
 .sidebar button{padding:9px 5px;font-size:13px;gap:5px}
 .main{padding:0 12px 24px}
 .topbar{min-height:60px;gap:6px}
 h1{font-size:18px}
 .staff{gap:4px;font-size:12px}
 .staff span{padding:3px 6px}
}
</style>
