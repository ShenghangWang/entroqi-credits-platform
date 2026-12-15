import { it, expect } from 'vitest';
import { buildPrivateApp } from '../src/private-api.js';
import type { Database } from '../src/db/pool.js';
import { parsePlatformOperators } from '../src/back-office/operators.js';
const service = { token: 's'.repeat(43), application: 'simulation', issuer: 'staff-fixture', onboarding: 'self_service' as const, permissions: ['catalog' as const] };
const db: Database = { query: () => Promise.reject(new Error('No financial query expected')), withTransaction: () => Promise.reject(new Error('No write expected')), close: () => Promise.resolve() };
const owner = { id: 'owner', token: 'o'.repeat(43), applications: ['simulation'] };
it('exchanges operator credentials for HttpOnly sessions and rejects role forgery, cross-origin login and stale logout sessions', async () => {
  const app = await buildPrivateApp(db, [service], [], [owner]);
  const origin = 'http://127.0.0.1:3100';
  try {
    const payload = { username: 'owner', password: owner.token, role: 'agent' };
    expect((await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://untrusted.example' }, payload })).statusCode).toBe(403);
    expect((await app.inject({ url: '/api/v1/auth/me' })).statusCode).toBe(401);
    const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin }, payload });
    expect(login.statusCode).toBe(200); expect(login.json()).toMatchObject({ data: { userInfo: { role: 'developer' } } });
    expect(login.body).not.toContain(owner.token);
    expect(login.body).not.toMatch(/agent|代理/i);
    const setCookie = String(login.headers['set-cookie']); expect(setCookie).toContain('HttpOnly'); expect(setCookie).toContain('SameSite=Strict');
    const cookie = setCookie.split(';')[0]!;
    for(const retired of ['agents','agent/overview','agent/transactions','commission-policy','agent-policy-overrides','settlement-applications']){
      const response=await app.inject({url:'/api/v1/platform/'+retired,headers:{cookie}});
      expect([404,409]).toContain(response.statusCode);
    }
    expect((await app.inject({ url: '/api/v1/auth/me', headers: { cookie } })).statusCode).toBe(200);
    expect((await app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers: { cookie, origin: 'http://untrusted.example' } })).statusCode).toBe(403);
    expect((await app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers: { cookie, origin } })).statusCode).toBe(200);
    expect((await app.inject({ url: '/api/v1/auth/me', headers: { cookie } })).statusCode).toBe(401);
  } finally { await app.close(); }
});
it('rejects retired sales credentials in both configuration and sign-in', async () => {
  const agent = { id: 'optional-agent', token: 'a'.repeat(43), applications: ['simulation'], role: 'agent' as const, subject: 'verified-fixture-subject' };
  expect(()=>parsePlatformOperators(JSON.stringify([agent]))).toThrow('Invalid platform operator');
  await expect(buildPrivateApp(db,[service],[],[agent as unknown as typeof owner])).rejects.toThrow('Invalid platform operator');
  const app = await buildPrivateApp(db,[service],[],[owner]);
  try {
    expect((await app.inject({ url: '/v1/platform/data', headers: { authorization: 'Bearer ' + agent.token } })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: 'http://127.0.0.1:3100' }, payload: { username: agent.id, password: agent.token } })).statusCode).toBe(401);
  } finally { await app.close(); }
});
it('distinguishes retained role permissions from unmounted policy/provisioning writes',async()=>{
 const app=await buildPrivateApp(db,[service],[],[owner]),origin='http://127.0.0.1:3100';
 try{
  const login=await app.inject({method:'POST',url:'/api/v1/auth/login',headers:{origin},payload:{username:'owner',password:owner.token}});
  const expected={policyEditingEnabled:false,staffProvisioningEnabled:false,userProvisioningEnabled:false};expect(login.json()).toMatchObject({data:{features:expected}});
  const cookie=String(login.headers['set-cookie']).split(';')[0]!;expect((await app.inject({url:'/api/v1/auth/me',headers:{cookie}})).json()).toMatchObject({data:{features:expected}});
  const response=await app.inject({method:'POST',url:'/api/v1/platform/account-creation-policy',headers:{cookie,origin},payload:{developerAllowsAdminCreateUsers:true,policyEditingEnabled:true}});
  expect(response.statusCode).toBe(409);expect(response.json()).toMatchObject({code:'INTEGRATION_NOT_ACTIVATED'});
 }finally{await app.close()}
});
