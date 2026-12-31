import {it,expect,afterEach,vi} from 'vitest';
import {mkdtemp,rm,chmod} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import type {FastifyInstance} from 'fastify';
import {initializeStaffCredentials} from '../src/back-office/credential-maintenance.js';
import {createOwner,queueStaffAudit,type CreateOwnerInput} from '../src/back-office/staff-administration.js';
import {createOperatorSource} from '../src/back-office/operator-source.js';
import {serializeStaffDocument} from '../src/back-office/staff-document.js';
import {configuredStaffTotp,stageStaffTotp} from '../src/back-office/staff-totp.js';
import {flushStaffAudit} from '../src/back-office/audit-trail.js';
import {buildPrivateApp} from '../src/private-api.js';
import type {PlatformOperator} from '../src/back-office/operators.js';
import type {Database} from '../src/db/pool.js';
import {setupInvitation,publicOrigin as origin,privateOrigin} from './invitation-fixture.js';

const services=[{token:'s'.repeat(43),application:'simulation',issuer:'owner-test-fixture',onboarding:'self_service' as const,permissions:['catalog' as const]}];
const dirs:string[]=[], apps:FastifyInstance[]=[];
afterEach(async()=>{
  for(const app of apps.splice(0))await app.close();
  vi.restoreAllMocks();vi.unstubAllEnvs();
  for(const d of dirs.splice(0))await rm(d,{recursive:true,force:true});
});
const owner:PlatformOperator={id:'founder',token:'o'.repeat(43),applications:['simulation','atlas-ai'],pricingPermissions:['read','write','publish']};
const admin:PlatformOperator={id:'manager',role:'admin',token:'a'.repeat(43),applications:['simulation']};
const reviewer:PlatformOperator={...admin,id:'reviewer',readOnlyReviewer:true,pricingPermissions:['read'],token:'r'.repeat(43)};
const unavailable:Database={query:()=>Promise.reject(new Error('Audit database unavailable fixture')),withTransaction:()=>Promise.reject(new Error('Audit database unavailable fixture')),close:()=>Promise.resolve()};
const base='/api/v1/platform/owner-administration';
async function fixture(){
  const d=await mkdtemp(join(tmpdir(),'credits-owners-'));dirs.push(d);await chmod(d,0o700);
  const file=join(d,'staff.json');await initializeStaffCredentials(file,[owner,admin,reviewer]);
  const start=async()=>{const app=await buildPrivateApp(unavailable,services,[],[],file);apps.push(app);return app;};
  const f=await setupInvitation(file,owner.id), app=await start(), source=createOperatorSource([],file);
  expect((await f.submit(app,owner.id,owner.token,'activate')).statusCode).toBe(401);
  expect((await f.submit(app,owner.id,owner.token,'enroll')).statusCode).toBe(200);
  const cookie=await f.login(app,owner.id,owner.token);
  const loginCode=await f.code();
  f.advance();
  const body:CreateOwnerInput={idempotencyKey:randomUUID(),username:'partner',displayName:'Partner Owner',mode:'create',code:await f.code(),currentCredential:owner.token,reason:'Second named company owner',confirmed:true};
  const post=(payload:object,session=cookie,site=origin)=>app.inject({method:'POST',url:base+'/owners',headers:{cookie:session,origin:site},payload});
  const get=(session=cookie,url=base)=>app.inject({url,headers:{cookie:session}});
  return {...f,d,file,cookie,app,source,body,post,get,loginCode,start};
}

it('issues one short-lived invitation across concurrent retries and retains a redacted outbox during a DB failure',async()=>{
  const {file,source,body,post}=await fixture();
  const results=await Promise.all([post(body),post(body)]);
  expect(results.map(r=>r.statusCode)).toEqual([200,200]);
  const data=results.map(r=>r.json<{data:Record<string,unknown>}>().data);
  const first=data.find(r=>!r.replayed)!,again=data.find(r=>r.replayed)!;
  expect(again).toEqual({ownerId:'partner',eventId:first.eventId,replayed:true});
  expect(first.enrollmentExpiresAt).toBe(Date.now()+900000);
  expect(String(first.qr).startsWith('data:image/png;base64,')).toBe(true);
  expect(String(first.credential).length).toBe(43);
  const doc=await source.readDocument();
  expect(doc.operators.slice(0,3)).toEqual([owner,admin,reviewer]);
  expect(doc.operators[3]).toMatchObject({id:'partner',role:'developer',applications:owner.applications,pricingPermissions:owner.pricingPermissions});
  expect(doc.auditOutbox).toHaveLength(3);
  expect(doc.auditOutbox![2]).toMatchObject({actorId:owner.id,action:'owner.created',targetId:'partner'});
  const history=JSON.stringify([doc.auditOutbox,doc.ownerCreations]);
  for(const secret of [owner.token,first.credential,first.qr,doc.totpFactors![1]!.encryptedSeed])expect(history.includes(String(secret))).toBe(false);
  expect((await post({...body,displayName:'Changed'})).statusCode).toBe(409);
  await expect(flushStaffAudit(file,unavailable)).rejects.toThrow();
  expect((await source.readDocument()).auditOutbox).toHaveLength(3);
  for(let i=3;i<64;i++)queueStaffAudit(doc,{actorId:owner.id,action:'owner.created',targetId:'fixture',reason:'Bounded audit fixture',details:{status:'pending'}});
  expect(()=>queueStaffAudit(doc,{actorId:owner.id,action:'owner.created',targetId:'fixture',reason:'No overflow',details:{}})).toThrow(/full/);
  expect(()=>serializeStaffDocument(doc)).not.toThrow();
});

it('requires the designated actor, live factor, credential, fresh TOTP, exact origin and immutable scopes',async()=>{
  const {file,source,body,post,loginCode,app,key,d,submit,get,login}=await fixture();
  const totp=(await configuredStaffTotp(source))!,factor=(await source.readDocument()).totpFactors![0]!.encryptedSeed;
  for(const actor of [admin,{...owner,applications:['simulation']}])await expect(createOwner(file,actor,body,{totp,factor})).rejects.toThrow();
  await expect(createOwner(file,owner,body,{totp,factor:'stale'})).rejects.toThrow();
  expect((await post(body,undefined,'https://foreign.invalid')).statusCode).toBe(403);
  for(const override of [{role:'developer'},{newCredential:'p'.repeat(43)},{confirmed:false},{reason:services[0]!.token}]){
    expect((await post({...body,...override})).statusCode).toBe(400);
  }
  for(const override of [{currentCredential:admin.token},{code:loginCode}]){
    expect((await post({...body,...override})).statusCode).toBe(403);
  }
  for(const username of ['FOUNDER','manager','Reviewer'])expect((await post({...body,username})).statusCode).toBe(409);
  await stageStaffTotp(file,key,admin.id,join(d,'admin.png'),'Synthetic manager enrollment');
  await submit(app,admin.id,admin.token,'enroll');
  const manager=await login(app,admin.id,admin.token);
  expect((await get(manager,base+'/audit')).statusCode).toBe(403);
  expect((await post(body,manager)).statusCode).toBe(403);
  expect(await source.read()).toHaveLength(3);
});

it('allows only an explicit unclaimed reviewer replacement, no automatic promotion or QR bypass',async()=>{
  const {app,body,post,get,submit,login,start,source}=await fixture();
  expect((await get()).json()).toMatchObject({data:{canCreateOwner:true,unclaimed:[{id:reviewer.id}]}});
  expect((await post({...body,username:reviewer.id})).statusCode).toBe(409);
  const creation=await post({...body,username:reviewer.id,mode:'replace-reviewer'});
  expect(creation.statusCode).toBe(200);
  const token=creation.json<{data:{credential:string}}>().data.credential;
  expect((await submit(app,reviewer.id,reviewer.token,'activate')).statusCode).toBe(401);
  expect((await submit(app,reviewer.id,token)).statusCode).toBe(401);
  expect((await submit(app,reviewer.id,token,'activate',privateOrigin)).statusCode).toBe(403);
  const activation=await submit(app,reviewer.id,token,'activate');
  expect(activation.statusCode).toBe(200);expect(activation.headers['set-cookie']).toBeUndefined();
  expect((await submit(app,reviewer.id,token)).statusCode).toBe(401);
  const partner=await login(app,reviewer.id,token);
  expect((await get(partner,'/api/v1/auth/me')).json()).toMatchObject({data:{features:{canCreateOwner:false}}});
  expect((await get(partner)).json()).toMatchObject({data:{canCreateOwner:false,unclaimed:[]}});
  expect((await post({},partner)).statusCode).toBe(403);
  expect((await post({...body,username:reviewer.id,mode:'reissue'})).statusCode).toBe(409);
  await login(await start(),reviewer.id,token);
  vi.stubEnv('CREDITS_STAFF_CREATOR_ID',reviewer.id);
  await expect(configuredStaffTotp(source)).rejects.toThrow(/original/);
});

it('reissues only expired unclaimed invitations and invalidates the old credential and factor',async()=>{
  const {source,app,file,d,key,body,post,submit,advance,code}=await fixture();
  await stageStaffTotp(file,key,reviewer.id,join(d,'reviewer.png'),'Previously staged reviewer');
  expect((await post({...body,username:reviewer.id,mode:'replace-reviewer'})).statusCode).toBe(409);
  const first=(await post(body)).json<{data:{credential:string}}>().data;
  const original=(await source.readDocument()).totpFactors!.find(f=>f.operatorId===body.username)!;
  const again={...body,mode:'reissue',idempotencyKey:randomUUID()};
  expect((await post(again)).statusCode).toBe(409);
  advance(30);
  expect((await submit(app,body.username,first.credential,'activate')).statusCode).toBe(401);
  const result=await post({...again,code:await code()});
  expect(result.statusCode).toBe(200);
  const updated=result.json<{data:{credential:string}}>().data;
  expect(updated.credential===first.credential).toBe(false);
  expect((await source.readDocument()).totpFactors!.find(f=>f.operatorId===body.username)!.encryptedSeed===original.encryptedSeed).toBe(false);
  expect((await submit(app,body.username,first.credential,'activate')).statusCode).toBe(401);
  expect((await submit(app,body.username,updated.credential,'activate')).statusCode).toBe(200);
});

it('persists the creator throttle across a restart and shares it with the second factor',async()=>{
  const {post,body,loginCode,start,submit}=await fixture();
  for(let i=0;i<5;i++)expect((await post({...body,code:loginCode})).statusCode).toBe(403);
  expect((await post(body)).statusCode).toBe(429);
  expect((await submit(await start(),owner.id,owner.token)).statusCode).toBe(429);
});
