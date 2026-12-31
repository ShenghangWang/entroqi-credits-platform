// Retains the original console store/API contract; the credential itself is
// exchanged for a short-lived HttpOnly staff session, never browser storage.
import { defineStore } from 'pinia';
import { request } from '@/api/http';
import type { LoginRequest, UserInfo } from '@/types/auth';
type Reply<T> = { data: T };
export const useAuthStore = defineStore('auth', {
  state: () => ({ companyCustomers:false, canCreateOwner:false, staffRewardsEnabled:false, userInfo: null as UserInfo | null, initialized: false, userProvisioningEnabled:false,staffProvisioningEnabled:false,policyEditingEnabled:false }),
  getters: { role: state => state.userInfo?.role ?? null, permissions: state => state.userInfo?.permissions ?? [], userName: state => state.userInfo?.displayName ?? '未登录', isLoggedIn: state => Boolean(state.userInfo), isReadOnlyReviewer: state => state.userInfo?.permissions.includes('staff:review') ?? false },
  actions: {
    async hydrate() { if(this.initialized)return; this.initialized=true; try { const data=(await request.get<Reply<{userInfo:UserInfo;features:{companyCustomers?:boolean;canCreateOwner?:boolean;staffRewardsEnabled?:boolean;userProvisioningEnabled:boolean;staffProvisioningEnabled?:boolean;policyEditingEnabled?:boolean}}>>('/auth/me')).data;this.userInfo=data.userInfo;this.companyCustomers=data.features.companyCustomers===true;this.canCreateOwner=data.features.canCreateOwner===true;this.staffRewardsEnabled=data.features.staffRewardsEnabled===true;this.userProvisioningEnabled=data.features.userProvisioningEnabled===true;this.staffProvisioningEnabled=data.features.staffProvisioningEnabled===true;this.policyEditingEnabled=data.features.policyEditingEnabled===true; } catch { this.userInfo=null;this.companyCustomers=false;this.canCreateOwner=false;this.staffRewardsEnabled=false; } },
    async login(payload: LoginRequest, authenticator = false) { const data=(await request.post<Reply<{userInfo:UserInfo;features:{companyCustomers?:boolean;canCreateOwner?:boolean;staffRewardsEnabled?:boolean;userProvisioningEnabled:boolean;staffProvisioningEnabled?:boolean;policyEditingEnabled?:boolean}}>>(authenticator ? '/auth/totp/login' : '/auth/login',payload)).data;this.userInfo=data.userInfo;this.companyCustomers=data.features.companyCustomers===true;this.canCreateOwner=data.features.canCreateOwner===true;this.staffRewardsEnabled=data.features.staffRewardsEnabled===true;this.userProvisioningEnabled=data.features.userProvisioningEnabled===true;this.staffProvisioningEnabled=data.features.staffProvisioningEnabled===true;this.policyEditingEnabled=data.features.policyEditingEnabled===true; return this.userInfo; },
    async logout(persist=true) { if(persist)await request.post('/auth/logout',{});this.userInfo=null;this.companyCustomers=false;this.canCreateOwner=false;this.staffRewardsEnabled=false;this.userProvisioningEnabled=false;this.staffProvisioningEnabled=false;this.policyEditingEnabled=false; },
  },
});
