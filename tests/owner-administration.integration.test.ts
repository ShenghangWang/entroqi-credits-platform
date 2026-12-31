import {setupInvitation} from './invitation-fixture.js';
import {vi,beforeAll,beforeEach,afterEach,afterAll,it,expect} from 'vitest';
import {mkdtemp,chmod,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';import {randomUUID,createHash} from 'node:crypto';import {createRequire} from 'node:module';
import mysql,{type Connection} from 'mysql2/promise';
import {loadEnv} from '../src/config/env.js';import {createDatabase} from '../src/db/pool.js';import {buildPrivateApp} from '../src/private-api.js';
import {initializeStaffCredentials,recoverDeveloperCredential} from '../src/back-office/credential-maintenance.js';import {readPrivateFile} from '../src/back-office/operator-source.js';import {parseStaffDocument} from '../src/back-office/staff-document.js';import {flushStaffAudit} from '../src/back-office/audit-trail.js';
import {companyApplications,COMPANY_ISSUER} from '../src/company/registry.js';import {scenario} from './pricing-fixtures.js';
const env=loadEnv();if(!/(?:^|_)tests?(?:_|$)/.test(env.mysql.database))throw Error('Disposable tests database required');const db=createDatabase(env);let connection:Connection,file:string,directory:string;const origin='http://127.0.0.1:3100';
const owner={id:'first-owner',displayName:'First Owner',token:'o'.repeat(43),applications:companyApplications.map(a=>a.application),pricingPermissions:['read','write','publish'] as ('read'|'write'|'publish')[]};
const credentials=companyApplications.map((a,i)=>({application:a.application,issuer:COMPANY_ISSUER,token:String(i+1).repeat(43),identityMode:'company' as const,onboarding:'self_service' as const,permissions:['catalog' as const]}));
const require=createRequire(import.meta.url);const {registerCompanyApplications}=require('../scripts/register-company-apps.cjs') as {registerCompanyApplications:(c:Connection)=>Promise<unknown>};
async function reset(){const[rows]=await connection.query<mysql.RowDataPacket[]>("select table_name from information_schema.tables where table_schema=database() and table_type='BASE TABLE' and table_name<>'schema_migrations'");await connection.query('set foreign_key_checks=0');try{for(const row of rows){const name=String(row.TABLE_NAME??row.table_name);if(!/^[a-z0-9_]+$/i.test(name))throw Error('Invalid table');await connection.query('delete from `'+name+'`');}}finally{await connection.query('set foreign_key_checks=1');}}
beforeAll(async()=>{connection=await mysql.createConnection(env.mysql)});beforeEach(async()=>{await reset();await registerCompanyApplications(connection);directory=await mkdtemp(join(tmpdir(),'credits-owner-db-'));await chmod(directory,0o700);file=join(directory,'staff.json');await initializeStaffCredentials(file,[owner]);});afterEach(async()=>{vi.restoreAllMocks();vi.unstubAllEnvs();await rm(directory,{recursive:true,force:true});});afterAll(async()=>{await reset();await connection.end();await db.close();});
it('combines durable owner events with actual transactional before/after price history, restart and actor filtering',async()=>{
 const f=await setupInvitation(file,owner.id);
 let app=await buildPrivateApp(db,credentials,[],[],file);
 const login=async(id:string,token:string)=>f.login(app,id,token);
 const call=async(url:string,cookie:string,payload?:unknown)=>{const r=await app.inject({method:payload?'POST':'GET',url:'/api/v1/platform/'+url,headers:{origin,cookie},...(payload?{payload}:{})});expect(r.statusCode).toBe(200);return r.json<{data:Record<string,unknown>}>().data;};
 try{
  expect((await f.submit(app,owner.id,owner.token,'enroll')).statusCode).toBe(200);
  const first=await login(owner.id,owner.token);
  f.advance();
  const creation={idempotencyKey:randomUUID(),username:'second-owner',displayName:'Second Owner',currentCredential:owner.token,mode:'create',code:await f.code(),reason:'Separate named co-owner login',confirmed:true};
  const created=await call('owner-administration/owners',first,creation);
  const partnerCredential=String(created.credential);
  expect((await call('owner-administration/owners',first,creation)).credential).toBeUndefined();
  expect(Number((await db.query<{n:number}>('select count(*) n from staff_audit_events')).rows[0]!.n)).toBe(3);
  expect((await f.submit(app,'second-owner',partnerCredential,'activate')).statusCode).toBe(200);
  const second=await login('second-owner',partnerCredential),base=companyApplications[0]!.priceProductCode;
  const draft=async(cookie:string,price:string,revision:number)=>call('pricing/versions',cookie,{idempotencyKey:randomUUID(),productCode:base,label:'Monthly audit fixture',billingType:'subscription',unit:'month',price,expectedRevision:revision,scenario:scenario({retailPrice:price}),validUntil:Date.now()+86400000,evidenceNote:'Synthetic cost evidence only; no live chosen price',terms:{schemaVersion:2,model:'subscription',intervalMonths:1,available:true,trial:{enabled:false,days:0},renewal:'manual'}});
  const d1=await draft(first,'19.00',0),d2=await draft(second,'29.00',1);
  const publish=(cookie:string,id:unknown,prior:unknown,note:string)=>call('pricing/products/'+encodeURIComponent(base)+'/publish',cookie,{intervalMonths:1,priceVersionId:id,expectedPublishedId:prior,note,idempotencyKey:randomUUID()});
  await publish(first,d1.priceVersionId,null,'First owner reviewed initial price');await publish(second,d2.priceVersionId,d1.priceVersionId,'Second owner reviewed price change');
  const off=await call('pricing/products/'+encodeURIComponent(base)+'/withdrawal-draft',second,{intervalMonths:1,expectedPublishedId:d2.priceVersionId,expectedRevision:2,idempotencyKey:randomUUID()});await publish(second,off.priceVersionId,d2.priceVersionId,'Second owner confirmed withdrawal');
  const feed=await call('owner-administration/audit',first);const rows=feed.rows as Record<string,unknown>[];expect(feed.total).toBe(10);expect(rows.filter(e=>e.action==='owner.created')).toHaveLength(1);
  const change=rows.find(e=>e.action==='pricing.published'&&e.actorId==='second-owner')!;expect(change.beforeDetails).toMatchObject({price:'19.00'});expect(change.afterDetails).toMatchObject({price:'29.00',terms:{intervalMonths:1}});expect(rows.find(e=>e.action==='pricing.plan_withdrawn')).toMatchObject({actorId:'second-owner',afterDetails:{terms:{available:false}}});
  const safe=JSON.stringify(feed);for(const secret of [owner.token,partnerCredential,...credentials.map(c=>c.token),'supportHourlyCost','currentCredential','newCredential'])expect(safe).not.toContain(secret);
  const mine=await call('owner-administration/audit?actorId=second-owner&pageSize=2',second);expect(mine.total).toBe(5);expect(mine.rows).toHaveLength(2);expect((mine.rows as Record<string,unknown>[]).every(r=>r.actorId==='second-owner')).toBe(true);
  const invalid=await app.inject({method:'POST',url:'/api/v1/platform/users',headers:{origin,cookie:first},payload:{targetRole:'user',username:'example',applicationCode:'simulation',planCode:'free',initialPoints:0}});expect(invalid.statusCode).toBe(400);expect(Number((await db.query<{n:number}>('select count(*) n from users')).rows[0]!.n)).toBe(0);
  expect((await app.inject({method:'POST',url:'/api/v1/platform/users',headers:{origin,cookie:first},payload:{targetRole:'user',username:'example'}})).statusCode).toBe(409);
  await app.close();app=await buildPrivateApp(db,credentials,[],[],file);const after=await call('owner-administration/audit',await login('second-owner',partnerCredential));expect(after.total).toBe(10);
  expect((await app.inject({method:'DELETE',url:'/api/v1/platform/owner-administration/audit',headers:{origin,cookie:await login(owner.id,owner.token)}})).statusCode).toBe(409);expect((await call('owner-administration/audit',await login(owner.id,owner.token))).total).toBe(10);
 }finally{await app.close();}
},20000);
it('retries persisted security-event export after an outage and preserves recovery audit without exposing credential material',async()=>{
 await recoverDeveloperCredential(file,owner.id,join(directory,'receipt.json'),'INC-200 authorized owner recovery');const pending=parseStaffDocument(await readPrivateFile(file)).auditOutbox!;expect(pending).toHaveLength(1);
 const bad={...db,withTransaction:()=>Promise.reject(new Error('Explicit database outage fixture'))};await expect(flushStaffAudit(file,bad)).rejects.toThrow();expect(parseStaffDocument(await readPrivateFile(file)).auditOutbox).toHaveLength(1);
 await flushStaffAudit(file,db);await flushStaffAudit(file,db);expect(parseStaffDocument(await readPrivateFile(file)).auditOutbox).toHaveLength(0);const rows=(await db.query('select event_id,actor_id,action,target_id,details from staff_audit_events')).rows;expect(rows).toHaveLength(1);expect(rows[0]).toMatchObject({actor_id:'server-admin',action:'owner.credential_recovered',target_id:owner.id});expect(JSON.stringify(rows)).not.toContain(createHash('sha256').update(owner.token).digest('hex'));
});
