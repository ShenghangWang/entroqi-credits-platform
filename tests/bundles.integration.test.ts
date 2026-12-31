import {BundleRules,type BundleRule} from '../src/pricing/bundle-rules.js';
import {BundleService,VerifiedBundleSettlementWriter} from '../src/pricing/bundle-service.js';
import {listAudit} from '../src/back-office/audit-trail.js';
import {ReferralDecisions} from '../src/referrals/decisions.js';
import {Benefits} from '../src/referrals/benefits.js';
import {meter,balance} from '../src/referrals/meter.js';
import {AlipayOrders} from '../src/checkout/orders.js';
import {setSafetyPeriod} from '../src/referrals/safety.js';
import { WithdrawalRules } from '../src/referrals/withdrawals.js';
import {Payouts} from '../src/referrals/payouts.js';
import {featureCoverage} from '../src/pricing/feature-policy.js';
import {ReferralProgram} from '../src/referrals/program.js';
import {beforeAll,beforeEach,afterAll,afterEach,vi,it,expect} from 'vitest';
import {createRequire} from 'node:module';import {randomUUID} from 'node:crypto';
import mysql,{type Connection} from 'mysql2/promise';
import {createDatabase,type Database} from '../src/db/pool.js';import {loadEnv} from '../src/config/env.js';
import {buildPrivateApp,type ServiceCredential} from '../src/private-api.js';
import {companyApplications,COMPANY_ISSUER} from '../src/company/registry.js';
import {PricingCatalog,type DraftPrice} from '../src/pricing/catalog.js';
import {SubscriptionCatalog} from '../src/pricing/subscription-catalog.js';
import {planDefinition,type SubscriptionTerms,type IntervalMonths} from '../src/pricing/subscription-terms.js';
import {CommercialService,VerifiedSettlementWriter,type VerifiedSettlement,type QuoteSnapshot} from '../src/pricing/commercial-service.js';
import {closeCustomer} from '../src/customer/close-customer.js';
import {scenario} from './pricing-fixtures.js';
const require=createRequire(import.meta.url);const{registerCompanyApplications}=require('../scripts/register-company-apps.cjs') as {registerCompanyApplications:(connection:Connection)=>Promise<unknown>};
const env=loadEnv();if(!/(?:^|_)tests?(?:_|$)/.test(env.mysql.database))throw new Error('Disposable test database required');
const db=createDatabase(env);let connection:Connection,now=Date.now();
const credentials:ServiceCredential[]=companyApplications.map((r,i)=>({token:String(i+1).repeat(43),application:r.application,issuer:COMPANY_ISSUER,identityMode:'company',onboarding:'self_service',permissions:['catalog','provision','balance','unlink','commercial','bundles']}));
const owner={id:'company-owner',token:'o'.repeat(43),applications:companyApplications.map(r=>r.application),pricingPermissions:['read','write','publish'] as ('read'|'write'|'publish')[]};
const terms=(months:IntervalMonths=1,days=30,available=true):SubscriptionTerms=>({schemaVersion:2,model:'subscription',intervalMonths:months,available,trial:{enabled:days>0,days},renewal:'manual'});
const subs=()=>new SubscriptionCatalog(db,()=>now),service=()=>new CommercialService(db,()=>now);
afterEach(()=>vi.unstubAllEnvs());
async function allowCashout(){
  if(!process.env.CREDITS_MEMBER_COMMISSION_REVIEW)vi.stubEnv('CREDITS_MEMBER_COMMISSION_REVIEW','fixture-only');
  await new WithdrawalRules(db).change(owner.id,{revision:0,confirmed:true,allowed:true,reason:'Isolated test approval'});
}
async function reset(){const[rows]=await connection.query<mysql.RowDataPacket[]>("select table_name from information_schema.tables where table_schema=database() and table_type='BASE TABLE' and table_name<>'schema_migrations'");await connection.query('set foreign_key_checks=0');try{for(const row of rows){const name=String(row.TABLE_NAME??row.table_name);if(!/^[a-z0-9_]+$/i.test(name))throw new Error('Unexpected table');await connection.query('delete from `'+name+'`');}}finally{await connection.query('set foreign_key_checks=1');}}
beforeAll(async()=>{connection=await mysql.createConnection(env.mysql)});beforeEach(async()=>{await reset();await registerCompanyApplications(connection);now=Date.now()});afterAll(async()=>{await reset();await connection.end();await db.close()});
async function draft(index=0,months:IntervalMonths=1,price='79.00',days=30,available=true){
 const base=companyApplications[index]!.priceProductCode,plan=planDefinition(base,months),catalog=new PricingCatalog(db,()=>now),history=await catalog.history(plan.planCode);
 const input:DraftPrice={productCode:base,label:'Explicit subscription fixture',billingType:'subscription',unit:plan.unit,price,expectedRevision:history.revision,scenario:scenario({retailPrice:price}),validUntil:now+86400000,evidenceNote:'Synthetic exact fixture costs; no live business decision',terms:terms(months,days,available)};
 const saved=await subs().createDraft(owner.id,randomUUID(),input);return {base,months,id:String(saved.priceVersionId),previous:history.publishedPriceId};
}
async function publish(index=0,months:IntervalMonths=1,price='79.00',days=30,available=true){const d=await draft(index,months,price,days,available);await subs().publish(owner.id,randomUUID(),d.base,months,d.id,d.previous,'Explicit fixture publication');return d;}
async function customer(subject=randomUUID() as string){const app=await buildPrivateApp(db,credentials);try{for(const c of credentials)expect((await app.inject({method:'POST',url:'/v1/customer',headers:{authorization:'Bearer '+c.token},payload:{subject,action:'provision'}})).statusCode).toBe(200)}finally{await app.close()}return(index=0)=>({application:credentials[index]!.application,issuer:COMPANY_ISSUER,subject});}
const writer=()=>new VerifiedSettlementWriter(db,input=>Promise.resolve(input as VerifiedSettlement)); // Explicit test proof; no merchant.
function payment(q:QuoteSnapshot,overrides:Partial<VerifiedSettlement>={}):VerifiedSettlement{return{provider:'verified-fixture',eventId:randomUUID(),paymentId:randomUUID(),quoteId:q.quoteId,state:'paid',amountMinor:q.amountMinor,currency:'CNY',paidAt:now,periodStart:q.periodStart??null,periodEnd:q.periodEnd??null,...overrides};}
async function withdraw(d:Awaited<ReturnType<typeof publish>>){const history=await new PricingCatalog(db).history(planDefinition(d.base,d.months).planCode),saved=await subs().withdrawalDraft(owner.id,randomUUID(),d.base,d.months,d.id,history.revision);await subs().publish(owner.id,randomUUID(),d.base,d.months,String(saved.priceVersionId),d.id,'Stop new sales while preserving paid users');return String(saved.priceVersionId);}

const bundle=()=>new BundleService(db,()=>now),rules=()=>new BundleRules(db,()=>now),scopes=companyApplications.map(a=>a.application);
const selected=(apps=[scopes[0]!,scopes[1]!],months=1)=>({applications:apps,intervalMonths:months});
const rule=(extra:Partial<BundleRule>={}):BundleRule=>({...selected(),intervalMonths:1,discountBps:1000,available:true,label:'Explicit bundle fixture',evidenceNote:'Synthetic existing-cost review only; no real price decision',validUntil:now+7200000,...extra});
async function publishRule(input=rule()){
 const history=(await rules().history(scopes)).filter(v=>JSON.stringify(v.payload.applications)===JSON.stringify([...input.applications].sort())&&v.payload.intervalMonths===input.intervalMonths),revision=Math.max(0,...history.map(v=>v.revision)),previous=history[0]?.published_version_id??null;
 const saved=await rules().save(owner.id,randomUUID(),input,revision,scopes);await rules().publish(owner.id,randomUUID(),String(saved.versionId),previous,'Explicit fixture discount confirmation',scopes,input.available?(await rules().preview({...input,source:'published'},scopes)).fingerprint:null);return saved;
}
async function setup(){for(let i=0;i<3;i++)for(const m of [1,3,12,24] as const)await publish(i,m,'100.00',0);return await customer();}
function bundlePayment(q:Record<string,unknown>,overrides:Partial<VerifiedSettlement>={}):VerifiedSettlement{return {provider:'bundle-fixture',eventId:randomUUID(),paymentId:randomUUID(),quoteId:String(q.quoteId),state:'paid',amountMinor:String(q.amountMinor),currency:'CNY',paidAt:now,periodStart:Number(q.periodStart),periodEnd:Number(q.periodEnd),...overrides};}
const bundleWriter=()=>new VerifiedBundleSettlementWriter(db,e=>Promise.resolve(e as VerifiedSettlement));
it('keeps drafts private, publishes an exact combination/period, detects concurrent edits and logs named owners',async()=>{
 await setup();const input=rule(),saved=await rules().save(owner.id,randomUUID(),input,0,scopes);
 expect((await bundle().preview(selected())).discountBps).toBe(0);
 await expect(rules().save(owner.id,randomUUID(),input,0,scopes)).rejects.toThrow(/history changed/);
 await rules().publish(owner.id,randomUUID(),String(saved.versionId),null,'Owner approved exact fixture',scopes,(await rules().preview({...input,source:'published'},scopes)).fingerprint);
 expect((await bundle().preview(selected())).amountMinor).toBe('18000');expect((await bundle().preview(selected([scopes[1]!,scopes[0]!]))).amountMinor).toBe('18000');
 expect((await bundle().preview(selected(scopes))).discountBps).toBe(0);expect((await bundle().preview(selected(undefined,12))).discountBps).toBe(0);
 await expect(rules().publish(owner.id,randomUUID(),String(saved.versionId),null,'Stale publication fixture',scopes,null)).rejects.toThrow(/changed/);
 await expect(rules().save(owner.id,randomUUID(),rule(),1,[scopes[0]!])).rejects.toThrow(/scope/);
 const audit=await listAudit(db,scopes,1,100);expect(audit.rows.some(e=>e.actorId===owner.id&&e.action==='bundles.draft_saved')).toBe(true);expect(audit.rows.some(e=>e.actorId===owner.id&&e.action==='bundles.published')).toBe(true);
});
it('atomically grants selected apps using existing access and contracts, preserves others and refunds the whole bundle',async()=>{
 const who=await setup();await publishRule();const preview=await bundle().preview(selected()),key=randomUUID(),q=await bundle().quote(who(),selected(),preview.fingerprint,key);
 expect(await bundle().quote(who(),selected(),preview.fingerprint,key)).toEqual(q);expect((await service().access(who(),'current')).entitled).toBe(false);
 const w=bundleWriter(),proof=bundlePayment(q);await w.apply(proof);expect(await w.apply(proof)).toEqual(await w.apply(proof));
 expect((await service().access(who(),'current')).basis).toBe('paid');expect((await service().access(who(1),'current')).basis).toBe('paid');expect((await service().access(who(2),'current')).entitled).toBe(false);
 const records=(await db.query<{amount_minor:string;application:string;interval_months:number}>('select cast(amount_minor as char) amount_minor,application,interval_months from commercial_subscription_terms order by application')).rows;expect(records).toHaveLength(2);expect(records.reduce((n,r)=>n+BigInt(r.amount_minor),0n)).toBe(18000n);
 const other=await publish(2,1,'100.00',0),otherQuote=await service().quote(who(2),'current',other.id,randomUUID());await writer().apply(payment(otherQuote));
 await publishRule(rule({discountBps:2000,available:false}));await publish(0,1,'129.00',0);expect((await service().access(who(),'future')).entitled).toBe(true);
 await w.apply({...proof,eventId:randomUUID(),state:'refunded'});await w.apply(proof);expect((await service().access(who(),'current')).entitled).toBe(false);expect((await service().access(who(1),'current')).entitled).toBe(false);
 await w.apply({...proof,eventId:randomUUID()});expect((await service().access(who(),'current')).entitled).toBe(false);
 expect((await service().access(who(2),'current')).basis).toBe('paid');
 const withdrawal=(await listAudit(db,scopes,1,100)).rows.find(e=>e.action==='bundles.withdrawn')!;expect((withdrawal.beforeDetails as {discountBps:number}).discountBps).toBe(1000);expect((withdrawal.afterDetails as {available:boolean}).available).toBe(false);
});
it('refuses forged prices, stale reviews, single-line settlement and unequal existing renewal dates',async()=>{
 const who=await setup();await publishRule();const p=await bundle().preview(selected());await publishRule(rule({discountBps:1200}));await expect(bundle().quote(who(),selected(),p.fingerprint,randomUUID())).rejects.toThrow(/changed/);
 const fresh=await bundle().preview(selected()),q=await bundle().quote(who(),selected(),fresh.fingerprint,randomUUID()),proof=bundlePayment(q);
 await expect(bundleWriter().apply({...proof,amountMinor:'1'})).rejects.toThrow(/match/);await expect(bundleWriter().apply({...proof,periodEnd:proof.periodEnd!+1})).rejects.toThrow(/match/);
 const line=(q.lines as QuoteSnapshot[])[0]!;await expect(writer().apply(payment(line))).rejects.toThrow(/aggregate/);expect((await db.query('select id from commercial_grants')).rows).toHaveLength(0);
 const offer=await publish(0,3,'100.00',0),single=await service().quote(who(),'current',offer.id,randomUUID());await writer().apply(payment(single));
 await expect(bundle().quote(who(),selected(),fresh.fingerprint,randomUUID())).rejects.toThrow(/dates differ/);
});
it('rejects discounts below existing calculator costs and expired/withdrawn component plans',async()=>{
 const who=await setup();await expect(publishRule(rule({discountBps:9900}))).rejects.toThrow(/cost review/);
 // Simulate an already published rule made unaffordable by a later component change.
 await publishRule(rule({discountBps:2000}));await publish(0,1,'16.00',0);const p=await bundle().preview(selected());expect(p.eligibleForSale).toBe(false);await expect(bundle().quote(who(),selected(),p.fingerprint,randomUUID())).rejects.toThrow(/cost review/);
 await publish(0,1,'100.00',0);await publishRule(rule({validUntil:now+1000}));now+=1001;expect((await bundle().preview(selected())).discountBps).toBe(0);
 const a=await publish(1);await withdraw(a);await expect(bundle().preview(selected())).rejects.toThrow(/unavailable/);
 await db.query("update applications set status='disabled' where code=$1",[scopes[2]]);await expect(bundle().preview(selected([scopes[0]!,scopes[2]!]))).rejects.toThrow(/registered/);
});
it('rolls back all line grants on a late failure, then retries; refund-before-paid cannot resurrect rights',async()=>{
 const who=await setup();const p=await bundle().preview(selected()),q=await bundle().quote(who(),selected(),p.fingerprint,randomUUID()),proof=bundlePayment(q),w=bundleWriter();
 const failing=(q.lines as QuoteSnapshot[])[1]!;
 const interrupted:Database={...db,withTransaction:fn=>db.withTransaction(c=>fn({query:(sql,values)=>{if(sql.startsWith('insert into commercial_subscription_terms')&&values?.[1]===failing.application)throw Error('fixture late failure');return c.query(sql,values)}}))};
 await expect(new VerifiedBundleSettlementWriter(interrupted,e=>Promise.resolve(e as VerifiedSettlement)).apply(proof)).rejects.toThrow(/fixture/);
 expect((await db.query('select id from commercial_grants')).rows).toHaveLength(0);expect((await db.query('select * from bundle_payments')).rows).toHaveLength(0);

 await w.apply({...proof,eventId:randomUUID(),state:'refunded'});await w.apply(proof);expect((await service().access(who(),'current')).entitled).toBe(false);
});
it('serializes simultaneous bundle and single purchases, preserves aligned renewal and company closure obligations',async()=>{
 const who=await setup(),p=await bundle().preview(selected()),a=await bundle().quote(who(),selected(),p.fingerprint,randomUUID()),b=await bundle().quote(who(),selected(),p.fingerprint,randomUUID());
 const results=await Promise.allSettled([bundleWriter().apply(bundlePayment(a)),bundleWriter().apply(bundlePayment(b))]);expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);
 expect((await db.query('select * from commercial_subscription_terms')).rows).toHaveLength(2);await expect(closeCustomer(db,COMPANY_ISSUER,who().subject,true)).rejects.toThrow(/paid subscription/);
 now+=1000;const next=await bundle().quote(who(),selected(),p.fingerprint,randomUUID());expect(next.periodStart).toBe(a.periodEnd);await bundleWriter().apply(bundlePayment(next));
 expect((await db.query('select * from commercial_subscription_terms')).rows).toHaveLength(4);
});
it('serves overlapping pricing requests on a two-connection staff pool without losing draft histories',async()=>{
 const amounts=['49.00','39.00','39.00'];
 for(const [index,price] of amounts.entries())await draft(index,1,price,0);
 const small=createDatabase({...env,mysql:{...env.mysql,connectionLimit:2}});
 const app=await buildPrivateApp(small,credentials,[],[owner]);
 try{
  const url='/api/v1/platform/pricing/products';
  expect((await app.inject({method:'GET',url})).statusCode).toBe(401);
  const login=await app.inject({method:'POST',url:'/api/v1/auth/login',headers:{origin:'http://127.0.0.1:3100'},payload:{username:owner.id,password:owner.token}});
  const cookie=login.cookies.map(c=>c.name+'='+c.value).join('; ');
  const load=()=>app.inject({method:'GET',url,headers:{cookie}});
  for(const response of await Promise.all([load(),load()])){
   expect(response.statusCode).toBe(200);
   const {products}=response.json<{data:{products:Awaited<ReturnType<SubscriptionCatalog['history']>>[]}}>().data;
   expect(products.map(p=>p.productCode)).toEqual(companyApplications.map(a=>a.priceProductCode));
   for(const [index,product] of products.entries()){
    expect(product.plans.map(p=>p.months)).toEqual([1,3,12,24]);
    expect(product.plans.every(p=>p.history.publishedPriceId===null)).toBe(true);
    expect(product.plans.map(p=>p.history.versions.map(v=>v.price))).toEqual([[amounts[index]],[],[],[]]);
   }
  }
 }finally{await app.close();await small.close()}
});
it('enforces private capability, staff scopes, origin and action shape through actual HTTP routes',async()=>{
 await setup();const app=await buildPrivateApp(db,credentials,[],[owner]);
 try{
 const header={authorization:'Bearer '+credentials[0]!.token};expect((await app.inject({method:'POST',url:'/v1/bundles',headers:header,payload:{action:'preview',...selected(),discountBps:9999}})).statusCode).toBe(400);
 expect((await app.inject({method:'POST',url:'/v1/bundles',payload:{action:'catalog'}})).statusCode).toBe(401);
 expect((await app.inject({method:'POST',url:'/v1/bundles',headers:header,payload:{action:'catalog'}})).json<{applications:unknown[]}>().applications).toHaveLength(3);
 const login=await app.inject({method:'POST',url:'/api/v1/auth/login',headers:{origin:'http://127.0.0.1:3100'},payload:{username:owner.id,password:owner.token}});const cookie=login.cookies.map(c=>c.name+'='+c.value).join('; ');
 const previewPath='/api/v1/platform/pricing/bundles/preview';
 const proposal={...selected(),discountBps:800,source:'latest'};
 expect((await app.inject({method:'POST',url:previewPath,headers:{cookie,origin:'https://foreign.example'},payload:proposal})).statusCode).toBe(403);
 const read=await app.inject({method:'POST',url:previewPath,headers:{cookie,origin:'http://127.0.0.1:3100'},payload:proposal});
 expect(read.json()).toMatchObject({data:{checkoutAvailable:false,amountMinor:'18400'}});
 expect(read.body).not.toContain('supportHourlyCost');
 const path='/api/v1/platform/pricing/bundles/versions',payload={rule:rule(),expectedRevision:0,idempotencyKey:randomUUID()};
 expect((await app.inject({method:'POST',url:path,headers:{cookie,origin:'https://foreign.example'},payload})).statusCode).toBe(403);
 expect((await app.inject({method:'POST',url:path,headers:{cookie,origin:'http://127.0.0.1:3100'},payload})).statusCode).toBe(200);
 const old=await buildPrivateApp(db,[{...credentials[0]!,permissions:['catalog','commercial']}]);try{expect((await old.inject({method:'POST',url:'/v1/bundles',headers:header,payload:{action:'catalog'}})).statusCode).toBe(403)}finally{await old.close()}
 }finally{await app.close()}
});
it('adds a fourth registered product without introducing combination-specific pricing or grant code',async()=>{
 const who=await setup();const future={...companyApplications[0]!,application:'future-app',name:'Fourth app fixture',productKey:'future',accessKey:'future-access',basePath:'/future/',priceProductCode:'future-app:access'};
 companyApplications.push(future);
 try{
  await db.query("insert into applications(code,name,status) values($1,$2,'active')",[future.application,future.name]);
  await db.query('insert into company_application_products(application_code,issuer,product_key,catalog_id,access_key,base_path,price_product_code) values($1,$2,$3,$4,$5,$6,$7)',[future.application,COMPANY_ISSUER,future.productKey,future.catalogId,future.accessKey,future.basePath,future.priceProductCode]);
  await publish(3,12,'200.00',0);
  const choice=selected([scopes[1]!,future.application],12),expanded=[...scopes,future.application];const saved=await rules().save(owner.id,randomUUID(),rule({...choice,intervalMonths:12,discountBps:1500}),0,expanded);await rules().publish(owner.id,randomUUID(),String(saved.versionId),null,'Fourth-product fixture review',expanded,(await rules().preview({...choice,discountBps:1500,source:'published'},expanded)).fingerprint);
  const preview=await bundle().preview(choice);expect(preview.amountMinor).toBe('25500');
  const quote=await bundle().quote(who(),choice,preview.fingerprint,randomUUID());await bundleWriter().apply(bundlePayment(quote));
  const rows=await db.query<{application:string}>('select application from commercial_subscription_terms order by application');expect(rows.rows.map(r=>r.application)).toEqual(['atlas-simulation','future-app']);
  expect((await bundle().catalog()).applications.map(a=>a.application)).toContain(future.application);
 }finally{companyApplications.pop()}
});

it('bounds outstanding quotes per company identity while permitting exact retries',async()=>{
 const who=await setup(),p=await bundle().preview(selected()),key=randomUUID(),first=await bundle().quote(who(),selected(),p.fingerprint,key);
 for(let i=1;i<20;i++)await bundle().quote(who(),selected(),p.fingerprint,randomUUID());
 await expect(bundle().quote(who(),selected(),p.fingerprint,randomUUID())).rejects.toThrow(/Too many/);
 expect(await bundle().quote(who(),selected(),p.fingerprint,key)).toEqual(first);
 expect((await db.query('select count(*) n from bundle_quotes')).rows[0]!.n).toBe(20);
});
it('allows each provider receipt to fund one purchase across single-app and bundle sales in either order',async()=>{
 await setup();const special=await publish(2,1,'200.00',0),p=await bundle().preview(selected());
 for(const order of ['bundle-first','single-first']){
  const a=await customer(),b=await customer(),q=await bundle().quote(a(),selected(),p.fingerprint,randomUUID()),single=await service().quote(b(2),'current',special.id,randomUUID()),proof=bundlePayment(q),singleProof=payment(single,{provider:proof.provider,paymentId:proof.paymentId});
  expect(proof.amountMinor).toBe(singleProof.amountMinor);
  if(order==='bundle-first'){await bundleWriter().apply(proof);await expect(writer().apply(singleProof)).rejects.toThrow(/receipt/);expect((await service().access(b(2),'current')).entitled).toBe(false);}
  else{await writer().apply(singleProof);await expect(bundleWriter().apply(proof)).rejects.toThrow(/receipt/);expect((await service().access(a(),'current')).entitled).toBe(false);}
 }
});
it('reads newly published prices and rule versions even after a transaction has an older MySQL snapshot',async()=>{
 await setup();await publishRule();let ready!:()=>void,release!:()=>void;const started=new Promise<void>(r=>{ready=r}),hold=new Promise<void>(r=>{release=r});
 const stale:Database={...db,withTransaction:fn=>db.withTransaction(async c=>{await c.query('select count(*) n from pricing_versions');ready();await hold;return fn(c)})};
 const pending=new BundleService(stale,()=>now).preview(selected());await started;
 try{await publish(0,1,'150.00',0);await publishRule(rule({discountBps:2000}));}finally{release()}
 const result=await pending;expect(result.subtotalMinor).toBe('25000');expect(result.discountBps).toBe(2000);expect(result.amountMinor).toBe('20000');
});
it('refuses overlapping settlement even when a previous consistent read predates another payment',async()=>{
 const who=await setup(),p=await bundle().preview(selected()),a=await bundle().quote(who(),selected(),p.fingerprint,randomUUID()),b=await bundle().quote(who(),selected(),p.fingerprint,randomUUID());
 let ready!:()=>void,release!:()=>void;const started=new Promise<void>(r=>{ready=r}),hold=new Promise<void>(r=>{release=r});
 const stale:Database={...db,withTransaction:fn=>db.withTransaction(async c=>{await c.query('select count(*) n from commercial_subscription_terms');ready();await hold;return fn(c)})};
 const waiting=new VerifiedBundleSettlementWriter(stale,e=>Promise.resolve(e as VerifiedSettlement)).apply(bundlePayment(b));await started;
 try{await bundleWriter().apply(bundlePayment(a));}finally{release()}
 await expect(waiting).rejects.toThrow(/overlap/);expect((await db.query('select count(*) n from commercial_subscription_terms')).rows[0]!.n).toBe(2);
});

it('keeps draft allocations separate, binds review to live components and lets an owner withdraw without live prices',async()=>{
 await setup();
 const input=rule({applications:scopes,discountBps:800});
 const live={...input,source:'published' as const};
 await expect(rules().preview(live,scopes.slice(1))).rejects.toThrow(/scope/);
 const reviewed=await rules().preview(live,scopes);
 expect(reviewed).toMatchObject({subtotalMinor:'30000',amountMinor:'27600',discountMinor:'2400',eligibleForSale:true});
 await draft(0,1,'120.01',7);
 const latest=await rules().preview({...live,source:'latest'},scopes);
 expect(latest.lines.find(l=>l.application===scopes[0])).toMatchObject({trialDays:7,published:false,listAmountMinor:'12001'});
 expect(latest.lines.reduce((sum,l)=>sum+BigInt(l.amountMinor),0n)).toBe(BigInt(latest.amountMinor));
 expect((await rules().preview(live,scopes)).fingerprint).toBe(reviewed.fingerprint);
 const saved=await rules().save(owner.id,randomUUID(),input,0,scopes);
 const apply=(id:string,fp:string)=>rules().publish(owner.id,randomUUID(),id,null,'Synthetic published price review',scopes,fp);
 await expect(apply(String(saved.versionId),latest.fingerprint)).rejects.toThrow(/changed/);
 const replacement=await publish(0,1,'120.01',7);
 await expect(apply(String(saved.versionId),reviewed.fingerprint)).rejects.toThrow(/changed/);
 const next=await rules().save(owner.id,randomUUID(),input,1,scopes);
 const fresh=await rules().preview(live,scopes);
 await expect(apply(String(saved.versionId),fresh.fingerprint)).rejects.toThrow(/changed/);
 await apply(String(next.versionId),fresh.fingerprint);
 const customerReview=await bundle().preview(selected(scopes));
 expect(customerReview.amountMinor).toBe(fresh.amountMinor);
 for(const line of customerReview.lines)expect(fresh.lines.find(item=>item.application===line.application)).toMatchObject(line);
 await withdraw(replacement);
 await expect(rules().preview(live,scopes)).rejects.toThrow();
 await publishRule({...input,available:false});
});

it('projects access only in the calling app and never issues an introductory trial after a paid or refunded bundle',async()=>{
 const who=await setup(),app=await buildPrivateApp(db,credentials);
 try{
  const features=async(index:number)=>{
   const r=await app.inject({method:'POST',url:'/v1/commercial',headers:{authorization:'Bearer '+credentials[index]!.token},
     payload:{action:'features',version:'current',subject:who().subject}});
   expect(r.statusCode).toBe(200);
   return r.json<{application:string;features:string[];basis:string}>();
  };
  const base=await features(0);
  expect(base.features).toContain('csv-export');
  expect(base.features).not.toContain('scenario-comparison-zip');
  const p=await bundle().preview(selected()),q=await bundle().quote(who(),selected(),p.fingerprint,randomUUID());
  const w=bundleWriter(),proof=bundlePayment(q);
  await w.apply(proof);
  expect((await features(0)).features).toContain('scenario-comparison-zip');
  expect((await features(1)).features).toContain('research-download');
  expect((await features(2)).features).not.toContain('research-download');
  const offer=await publish(1,12,'150.00',7);
  await expect(service().startTrial(who(1),'current',offer.id)).rejects.toThrow(/first purchase/);
  await w.apply({...proof,eventId:randomUUID(),state:'refunded'});
  await expect(service().startTrial(who(1),'current',offer.id)).rejects.toThrow(/first purchase/);
  expect(await features(0)).toEqual(base);
  expect((await features(1)).features).toContain('personal-notes');
  expect((await features(1)).features).not.toContain('concept-details');
  const other=await publish(2,1,'90.00',7);
  const trial=await service().startTrial(who(2),'current',other.id);
  expect((await features(2)).basis).toBe('trial');
  expect((await features(2)).features).toContain('research-download');
  expect((await features(1)).features).not.toContain('research-download');
  expect(trial.expiresAt-trial.startedAt).toBe(7*86400000);
 } finally {await app.close()}
});

it('keeps the comparison ZIP paid-only through a trial, subscription and refund', async () => {
  const who = await customer();
  const offer = await publish(0, 1, '100.00', 7);
  const app = await buildPrivateApp(db, credentials);
  async function coverage() {
    const response = await app.inject({
      method: 'POST', url: '/v1/commercial',
      headers: { authorization: 'Bearer ' + credentials[0]!.token },
      payload: { action: 'features', version: 'v1', subject: who().subject },
    });
    expect(response.statusCode).toBe(200);
    return response.json<{ basis: string; features: string[] }>();
  }
  try {
    const free = await coverage();
    expect(free.features).toContain('csv-export');
    await service().startTrial(who(), 'v1', offer.id);
    const trial = { ...free, basis: 'trial' };
    expect(await coverage()).toEqual(trial);
    const quote = await service().quote(who(), 'v1', offer.id, randomUUID());
    const proof = payment(quote);
    await writer().apply(proof);
    expect(await coverage()).toEqual({ ...free, basis: 'paid', features: [...free.features, 'scenario-comparison-zip'] });
    await writer().apply({ ...proof, eventId: randomUUID(), state: 'refunded' });
    expect(await coverage()).toEqual(trial);
  } finally {
    await app.close();
  }
});

const program=()=>new ReferralProgram(db,()=>now);
function signUp(source:string|null=null, subject:string=randomUUID()){
  return {source,subject,code:randomUUID().replaceAll('-','').slice(-16).toUpperCase(),joinedAt:now};
}
function setting(scope:string,bps:number,expectedRevision=0){
  return {scope,bps,expectedRevision,reason:'Approved fixture, reviewed direct sale only',reviewed:true,idempotencyKey:randomUUID()};
}
it('preserves the original registration event, rejects existing, self and closed identities, and isolates the identity key',async()=>{
  const service:ServiceCredential={...credentials[0]!,application:'company-identity',permissions:['referrals'],token:'r'.repeat(43)};
  const api=await buildPrivateApp(db,[...credentials,service]);
  const ref=signUp(),event=signUp(ref.code);
  const send=(payload:unknown,token=service.token)=>api.inject({method:'POST',url:'/v1/referrals',headers:{authorization:'Bearer '+token},payload:payload as object});
  try{
    expect((await send(ref,credentials[0]!.token)).statusCode).toBe(401);
    expect((await send(ref)).json<{code:string}>().code).toBe(ref.code);
    expect((await send({...ref,source:ref.code})).statusCode).toBe(409);
    expect((await send({...event,source:'0'.repeat(16)})).statusCode).toBe(409);
    expect((await send({...event,amount:1000})).statusCode).toBe(400);
    const simultaneous=await Promise.all(Array.from({length:5},()=>send(event)));
    expect(simultaneous.map(r=>r.statusCode)).toEqual([200,200,200,200,200]);
    expect((await send(event)).statusCode).toBe(200);
    expect((await send({...event,source:null})).statusCode).toBe(409);
    expect((await send(ref)).json<{available:number}>().available).toBe(1);
    const late=signUp();
    const claim={...late,includeInvitation:true,claimCode:ref.code};
    expect((await send({...claim,requestId:randomUUID()})).statusCode).toBe(400);
    expect((await send({...claim,source:event.code})).statusCode).toBe(400);
    expect((await send({...late,includeInvitation:true})).json<{invitation?:{code:string|null;active:boolean}}>().invitation).toEqual({code:null,active:false});
    expect((await send(claim)).json<{invitation?:{code:string|null;active:boolean}}>().invitation).toEqual({code:ref.code,active:true});
    expect((await send({...late,includeInvitation:true})).json<{invitation?:{code:string|null;active:boolean}}>().invitation).toEqual({code:ref.code,active:true});
    expect((await send(late)).json<{invitation?:{code:string|null;active:boolean}}>().invitation).toBeUndefined();
    expect((await send({...late,source:ref.code})).statusCode).toBe(409);
    expect((await send({...claim,claimCode:event.code})).statusCode).toBe(409);
    const old=await customer();
    expect((await send(signUp(ref.code,old().subject))).statusCode).toBe(409);
    await closeCustomer(db,COMPANY_ISSUER,ref.subject,true);
    expect((await send(signUp(ref.code))).statusCode).toBe(409);
    expect((await send(ref)).statusCode).toBe(409);
    expect((await send(claim)).statusCode).toBe(409);
    expect((await send({...late,includeInvitation:true})).json<{invitation?:{code:string|null;active:boolean}}>().invitation).toEqual({code:ref.code,active:false});
  }finally{await api.close()}
});
it('assigns one invitation at most under races, retries, cycles and owner unlink',async()=>{
  const p=program(), [a,b,c,d,e]=[signUp(),signUp(),signUp(),signUp(),signUp()] as const;
  for (const event of [a,b,c,d,e]) await p.register(event);
  await expect(p.claim(c.subject,c.code)).rejects.toThrow();
  await expect(p.claim(c.subject,'0'.repeat(16))).rejects.toThrow();
  await expect(p.claim(c.subject,'bad')).rejects.toThrow();
  const race=await Promise.allSettled([p.claim(c.subject,a.code),p.claim(c.subject,b.code)]);
  expect(race.filter(x=>x.status==='fulfilled')).toHaveLength(1);
  const winner=race[0].status==='fulfilled'?a:b;
  await p.claim(c.subject,winner.code);
  expect((await p.profile(winner.subject)).available).toBe(1);
  await p.register(c);
  await expect(p.claim(winner.subject,c.code)).rejects.toThrow();
  const cross=await Promise.allSettled([p.claim(d.subject,e.code),p.claim(e.subject,d.code)]);
  expect(cross.filter(x=>x.status==='fulfilled')).toHaveLength(1);
  const {decisions}=switches();
  const review=await decisions.preview(owner.id,{kind:'unlink',code:c.code,reason:reviewReason});
  await decisions.confirm(owner.id,review.id);
  expect((await p.profile(c.subject,true)).invitation).toEqual({code:winner.code,active:false});
  await expect(p.claim(c.subject,winner.code)).rejects.toThrow();
  await expect(p.claim(c.subject,d.code)).rejects.toThrow();
  await closeCustomer(db,COMPANY_ISSUER,c.subject,true);
  await expect(p.claim(c.subject,d.code)).rejects.toThrow();
});
it('queues code-free accounts by claim time, never by their earlier registration date',async()=>{
  const p=program(), who=await customer(), sponsor=signUp(null,who().subject), late=signUp();
  await p.register(late);
  await p.register(sponsor);
  now+=10;
  await p.register(signUp(sponsor.code));
  now+=10;
  await p.update(owner.id,setting('discount',1100));
  await p.claim(late.subject,sponsor.code);
  expect(await p.profile(sponsor.subject)).toMatchObject({nextBps:3000,available:2});
  const monthly=await publish(0,1,'49.00');
  const q=await service().quote(who(),'v1',monthly.id,randomUUID());
  expect(q.referral).toMatchObject({bps:3000});
  expect(await p.profile(sponsor.subject)).toMatchObject({nextBps:1100,available:1});
});
it('uses the late confirmation time, preserves personal decisions and never reattributes an earlier order',()=>reviewedFixture(async()=>{
  const p=program(), a=signUp(), b=signUp(), c=signUp(), {master,decisions}=switches();
  for (const event of [a,b,c]) await p.register(event);
  const personal=await decisions.preview(owner.id,{kind:'personal',enabled:true,code:a.code,version:0,reason:reviewReason});
  await decisions.confirm(owner.id,personal.id);
  const who=await customer(b.subject),m=await publish(0,1,'49.00');
  const quote=async()=>payment(await service().quote(who(),'v1',m.id,randomUUID()));
  const prior=await quote();
  now+=5;await master(true);await p.update(owner.id,setting('discount',1400));now+=10;
  await p.claim(b.subject,a.code);
  await writer().apply(prior);
  expect(await p.profile(a.subject)).toMatchObject({nextBps:1400,paidInvitees:0,commissionMinor:'0'});
  await writer().apply(await quote());
  expect(await p.profile(a.subject)).toMatchObject({paidInvitees:1,commissionMinor:'980'});
  expect((await p.profile(b.subject)).commissionBps).toBe(2000);
  const off=await decisions.preview(owner.id,{kind:'personal',enabled:false,code:a.code,version:1,reason:reviewReason});
  await decisions.confirm(owner.id,off.id);
  await p.claim(a.subject,c.code);
  await expect(p.claim(c.subject,b.code)).rejects.toThrow();
  expect((await p.profile(a.subject)).commissionBps).toBe(0);
}));
it('preserves earned percentages through rate changes, competing quotes, expiry, renewal and refund',async()=>{
  const p=program(), who=await customer(), ref=signUp(null,who().subject);
  await p.register(ref);await p.register(signUp(ref.code));
  const change=setting('discount',1250);
  expect(await p.update(owner.id,change)).toEqual(await p.update(owner.id,change));
  await expect(p.update(owner.id,setting('discount',5500))).rejects.toThrow();
  await expect(p.update(owner.id,setting('discount',10000,1))).rejects.toThrow();
  expect(await p.profile(ref.subject)).toMatchObject({available:1,discountBps:1250,nextBps:3000});
  const monthly=await publish(0,1,'49.00'), annual=await publish(0,12,'449.00');
  expect((await service().quote(who(),'v1',annual.id,randomUUID())).amountMinor).toBe('43778');
  now+=900001;
  const quote=(key:string)=>service().quote(who(),'v1',monthly.id,key);
  const results=await Promise.all([quote(randomUUID()),quote(randomUUID())]);
  expect(results.map(q=>q.amountMinor).sort()).toEqual(['3430','4900']);
  now+=900001;
  const key=randomUUID(), q=await quote(key);
  expect(await quote(key)).toEqual(q);
  expect(q.referral).toMatchObject({bps:3000,beforeMinor:'4900',discountMinor:'1470'});
  const proof=payment(q);
  await writer().apply(proof);await writer().apply({...proof,state:'refunded',eventId:randomUUID()});
  expect((await p.profile(ref.subject)).available).toBe(0);
  await p.register(signUp(ref.code));
  expect((await quote(randomUUID())).amountMinor).toBe('4900');
  now=q.periodEnd!;
  const next=await publish(0,1,'49.00');
  expect((await service().quote(who(),'v1',next.id,randomUUID())).amountMinor).toBe('4288');
});
it('applies one reward after the bundle discount, allocates exact fen and prevents reuse',async()=>{
  const who=await setup(), ref=signUp(null,who().subject),p=program();
  await p.register(ref);await p.register(signUp(ref.code));await publishRule();
  const preview=await bundle().preview(selected()),key=randomUUID();
  const q=await bundle().quote(who(),selected(),preview.fingerprint,key);
  expect(q).toMatchObject({subtotalMinor:'20000',discountMinor:'7400',amountMinor:'12600',referral:{bps:3000,beforeMinor:'18000',discountMinor:'5400'}});
  expect(await bundle().quote(who(),selected(),preview.fingerprint,key)).toEqual(q);
  const paid=bundlePayment(q);
  await bundleWriter().apply(paid);
  await bundleWriter().apply({...paid,state:'refunded',eventId:randomUUID()});
  expect((await p.profile(who().subject)).available).toBe(0);
  expect((await p.settings()).entries).toHaveLength(0);
});
async function eligibleReferrer(){
  const p=program(),sponsor=signUp(),ref=signUp(sponsor.code);
  await p.register(sponsor);await switches().master(true);await p.register(ref);
  return ref;
}
async function finalFixture(){
  // Test-only simulation of external reconciliation. No production or staff bypass.
  await db.query(`update referral_quotes set final_ms=$1,final_reference=concat('fixture-',quote_id)
    where provider in ('verified-fixture','bundle-fixture') and sale_state='paid' and eligible_ms<=$1`,[now]);
}
it('rejects legacy rates and overrides that would bypass customer eligibility',()=>reviewedFixture(async()=>{
  const p=program(),ref=signUp();await p.register(ref);
  await expect(p.update(owner.id,setting('agent-1',2000))).rejects.toThrow();
  await expect(p.update(owner.id,setting('member-'+ref.code,2000))).rejects.toThrow();
  expect(await p.profile(ref.subject)).not.toHaveProperty('agent');
  const member=await eligibleReferrer(),scope='member-'+member.code;
  expect((await p.settings()).members).toHaveLength(1);
  await p.update(owner.id,setting(scope,1550));
  expect((await p.profile(member.subject)).commissionBps).toBe(1550);
  await p.update(owner.id,setting(scope,0,1));
  expect((await p.profile(member.subject)).commissionBps).toBe(0);
  expect((await db.query('select user_id from agent_profiles')).rows).toHaveLength(0);
}));
it('keeps fee reserves and the approved margin on the full customer charge after a commission',()=>reviewedFixture(async()=>{
  const p=program(),ref=await eligibleReferrer(),buyer=signUp(ref.code);
  await p.register(buyer);
  const who=await customer(buyer.subject),offer=await publish(0,1,'30.00');
  // 3000 fen less 600 direct costs, 30 fee reserve, and 600 commission
  // yields 1770, below 60% of 3000. A floor on the net 2400 would pass.
  await expect(service().quote(who(),'v1',offer.id,randomUUID())).rejects.toThrow(/cost review/);
  await p.update(owner.id,setting('member-'+ref.code,1900));
  const accepted=await service().quote(who(),'v1',offer.id,randomUUID());
  expect(accepted.amountMinor).toBe('3000');
  await writer().apply(payment(accepted));
  expect((await p.profile(ref.subject)).commissionMinor).toBe('570');
}));
it('accrues once per aggregate sale, freezes individual rates and reverses once',()=>reviewedFixture(async()=>{
  await setup();
  const p=program(),ref=await eligibleReferrer(),scope='member-'+ref.code;
  await p.update(owner.id,setting(scope,2000));
  const buyer=signUp(ref.code);
  await p.register(buyer);const who=await customer(buyer.subject);
  await publishRule();
  const preview=await bundle().preview(selected()), q=await bundle().quote(who(),selected(),preview.fingerprint,randomUUID());
  expect(await p.profile(ref.subject)).toMatchObject({available:1,commissionMinor:'0'});
  await p.update(owner.id,setting(scope,1500,1));
  const sale=bundlePayment(q);
  await expect(bundleWriter().apply({...sale,amountMinor:'1'})).rejects.toThrow();
  await bundleWriter().apply(sale);await bundleWriter().apply({...sale,eventId:randomUUID()});
  expect(await p.profile(ref.subject)).toMatchObject({commissionMinor:'3600',commissionBps:1500});
  const renewal=await bundle().quote(who(),selected(),preview.fingerprint,randomUUID());
  const renewed=bundlePayment(renewal);await bundleWriter().apply(renewed);
  expect((await p.settings()).entries).toHaveLength(2);
  for(let n=0;n<2;n++)await bundleWriter().apply({...sale,eventId:randomUUID(),state:'refunded'});
  expect((await p.settings()).entries).toHaveLength(3);
  expect((await p.profile(ref.subject)).commissionMinor).toBe('2700');
  expect((await p.profile(ref.subject)).paidInvitees).toBe(1);
  await bundleWriter().apply({...renewed,eventId:randomUUID(),state:'refunded'});
  expect((await p.profile(ref.subject)).paidInvitees).toBe(0);
}));
it('spreads consecutive earned months over a quarter and never stacks them across products',async()=>{
  const who=await customer(),ref=signUp(null,who().subject),p=program();
  await p.register(ref);
  for(let n=0;n<3;n++)await p.register(signUp(ref.code));
  const m=await publish(0,1,'49.00'),other=await publish(1,3,'117.00');
  const one=await service().quote(who(),'v1',m.id,randomUUID());
  await writer().apply(payment(one));
  const quarter=await service().quote(who(1),'current',other.id,randomUUID());
  expect(quarter).toMatchObject({amountMinor:'9360',referral:{monthlyBps:[0,3000,3000],discountMinor:'2340'}});
  await writer().apply(payment(quarter));
  expect((await p.profile(ref.subject)).available).toBe(0);
});
it('holds verified commission, settles only once, offsets refunds and cancels stale pending requests',()=>reviewedFixture(async()=>{
  const p=program(),ref=await eligibleReferrer();
  const buyer=signUp(ref.code);await p.register(buyer);
  const who=await customer(buyer.subject),m=await publish(0,1,'49.00');
  const pay=async()=>{const q=await service().quote(who(),'v1',m.id,randomUUID());const proof=payment(q);await writer().apply(proof);return proof};
  const first=await pay(),second=await pay(),payout=new Payouts(db,()=>now);
  await expect(payout.request(ref.subject,randomUUID())).rejects.toThrow();
  expect(await p.profile(ref.subject)).toMatchObject({available:1,heldMinor:'1960',availableMinor:'0'});
  now+=8*86400000;
  expect(await p.profile(ref.subject)).toMatchObject({paidInvitees:1,reviewMinor:'1960',heldMinor:'1960',availableMinor:'0',schedule:[]});
  await expect(payout.request(ref.subject,randomUUID())).rejects.toThrow();
  await expect(closeCustomer(db,COMPANY_ISSUER,ref.subject,true)).rejects.toThrow(/responsibilities/);
  await finalFixture();
  const id=String((await db.query('select user_id from customer_external_identities where subject=$1',[ref.subject])).rows[0]!.user_id);
  await allowCashout();
  const key=randomUUID();await Promise.all([payout.request(ref.subject,key),payout.request(ref.subject,key)]);
  await expect(payout.request(ref.subject,randomUUID())).rejects.toThrow();
  const clear={payeeId:id,id:key,confirmed:true,reference:'external-0001',amountMinor:'1960'};
  await writer().apply({...second,state:'refunded',eventId:randomUUID()});
  await expect(payout.clear(owner.id,clear)).rejects.toThrow();
  clear.id=randomUUID();clear.amountMinor='980';
  await payout.request(ref.subject,clear.id);
  await expect(payout.clear(owner.id,{...clear,amountMinor:'10'})).rejects.toThrow();
  const [cleared,replay]=await Promise.all([payout.clear(owner.id,clear),payout.clear(owner.id,clear)]);
  expect(replay).toEqual(cleared);
  expect((await db.query("select event_id from staff_audit_events where action='commission.cleared'")).rows).toHaveLength(1);
  expect((await p.profile(ref.subject)).availableMinor).toBe('0');
  await writer().apply({...first,state:'refunded',eventId:randomUUID()});
  expect((await p.profile(ref.subject)).availableMinor).toBe('-980');
}));
it('requires scoped admin delegation, appends calendar grants without money and revokes authority immediately',async()=>{
  const admin={id:'staff-one',role:'admin' as const,applications:[scopes[0]!],token:'d'.repeat(43)};
  const staff=[owner,admin],app=await buildPrivateApp(db,credentials,[],staff);
  const ref=signUp();await program().register(ref);
  const origin='http://127.0.0.1:3100',url='/api/v1/platform/subscription-benefits';
  const login=async(user:typeof admin|typeof owner)=>(await app.inject({method:'POST',url:'/api/v1/auth/login',headers:{origin},payload:{username:user.id,password:user.token}})).cookies.map(c=>c.name+'='+c.value).join('; ');
  try{
    const a=await login(admin),o=await login(owner);
    const send=(cookie:string,payload:object,site=origin)=>app.inject({method:'POST',url,headers:{cookie,origin:site},payload});
    const common={application:scopes[0]!,reason:'Reviewed demo fixture',revision:0};
    const permit={...common,kind:'delegate',admin:admin.id,enabled:true,idempotencyKey:randomUUID()};
    const gift={...common,kind:'gift',code:ref.code,months:2,idempotencyKey:randomUUID()};
    expect((await send('',gift)).statusCode).toBe(401);
    expect((await send(a,gift)).statusCode).toBe(403);
    expect((await send(a,permit)).statusCode).toBe(403);
    expect((await send(o,permit,'https://other.example')).statusCode).toBe(403);
    expect((await send(o,permit)).statusCode).toBe(200);
    expect((await send(a,{...gift,application:scopes[1]})).statusCode).toBe(403);
    const granted=await send(a,gift);
    expect(granted.statusCode,granted.body).toBe(200);
    expect((await send(a,gift)).json<{data:unknown}>().data).toEqual(granted.json<{data:unknown}>().data);
    const who={application:scopes[0]!,issuer:COMPANY_ISSUER,subject:ref.subject};
    now=Date.now()+1000;
    expect(featureCoverage(await service().access(who,'v1')).features).toContain('scenario-comparison-zip');
    expect((await db.query('select id from commercial_grants')).rows.length).toBe(0);
    expect((await send(o,{...permit,revision:1,enabled:false,idempotencyKey:randomUUID()})).statusCode).toBe(200);
    expect((await send(a,{...gift,idempotencyKey:randomUUID()})).statusCode).toBe(403);
    const view=await new Benefits(db).dashboard(owner,staff);
    expect(view.products[0]!.history).toHaveLength(1);
    const end=Number(view.products[0]!.history[0]!.ends);
    await customer(ref.subject);
    const d=await publish(0,1,'49.00');
    expect((await service().quote(who,'v1',d.id,randomUUID())).periodStart).toBe(end);
    now=end;expect((await service().access(who,'v1')).entitled).toBe(false);
  }finally{await app.close()}
});
it('pins usage limits when a price or budget changes in the same millisecond as acceptance',async()=>{
  const buyer=(await customer())(),benefits=new Benefits(db,()=>now);
  const configure=(revision:number,monthly:number)=>benefits.change(owner,[owner],{
    kind:'limits',application:buyer.application,revision,idempotencyKey:randomUUID(),reason:'Fixture usage policy change',
    limits:{monthly,shareBps:500,demo:0,storageMiB:monthly*2,storageRate:monthly*3}
  });
  await configure(0,24);
  const first=await publish(0,1,'49.00'),key=randomUUID();
  const original=await service().quote(buyer,'current',first.id,key);
  await configure(1,12); // No clock advance. The accepted quote must retain revision one.
  const next=await publish(0,1,'59.00');
  expect(await service().quote(buyer,'current',first.id,key)).toEqual(original);
  await expect(service().quote(buyer,'current',first.id,randomUUID())).rejects.toThrow(/changed/);
  const proof=payment(original);
  now=original.expiresAt+1; // provider confirms on time, callback arrives late
  await writer().apply(proof);
  expect(await balance(db,buyer.subject,buyer.application,now)).toMatchObject({monthly:24,storageMiB:48,storageRate:72});
  const renewal=await service().quote(buyer,'current',next.id,randomUUID());
  expect(renewal).toMatchObject({amountMinor:'5900',periodStart:original.periodEnd});
  await writer().apply(payment(renewal));
  expect((await service().access(buyer,'current')).grant).toMatchObject({priceVersionId:first.id,periodEnd:original.periodEnd});
  expect((await db.query('select cast(amount_minor as char) price,interval_months months from commercial_subscription_terms order by period_start')).rows)
    .toEqual([{price:'4900',months:1},{price:'5900',months:1}]);
  expect(await balance(db,buyer.subject,buyer.application,renewal.periodStart!)).toMatchObject({monthly:12,storageMiB:24,storageRate:36,remaining:36});
});

it('preserves each accepted bundle line and the default usage policy through a later rule and first budget',async()=>{
  const who=await setup(),key=randomUUID();
  await publishRule();
  const preview=await bundle().preview(selected());
  const old=await bundle().quote(who(),selected(),preview.fingerprint,key);
  const benefits=new Benefits(db,()=>now);
  await benefits.change(owner,[owner],{kind:'limits',application:who().application,revision:0,idempotencyKey:randomUUID(),
    reason:'First product budget after acceptance',limits:{monthly:17,shareBps:500,demo:0,storageMiB:55,storageRate:15}});
  await publishRule(rule({discountBps:1500}));
  expect(await bundle().quote(who(),selected(),preview.fingerprint,key)).toEqual(old);
  await expect(bundle().quote(who(),selected(),preview.fingerprint,randomUUID())).rejects.toThrow(/changed/);
  await bundleWriter().apply(bundlePayment(old));
  expect(old.amountMinor).toBe('18000');
  expect(JSON.stringify(old)).not.toContain('usagePolicyRevision');
  expect(await balance(db,who().subject,who().application,now)).toMatchObject({monthly:100,storageMiB:0});
  const current=await bundle().preview(selected());
  const next=await bundle().quote(who(),selected(),current.fingerprint,randomUUID());
  expect(next).toMatchObject({amountMinor:'17000',periodStart:old.periodEnd});
  await bundleWriter().apply(bundlePayment(next));
  expect(await balance(db,who().subject,who().application,Number(old.periodEnd))).toMatchObject({monthly:17,storageMiB:55});
  expect((await balance(db,who(1).subject,who(1).application,Number(old.periodEnd))).monthly).toBe(100);
});

it('retains the old quote format and rejects missing explicit budget revisions without a partial grant',async()=>{
  const buyer=(await customer())(),price=await publish(0,1,'49.00'),benefits=new Benefits(db,()=>now);
  const earlier=await service().quote(buyer,'current',price.id,randomUUID());
  // Emulate a persisted quote from before policy revision pinning, on this disposable schema only.
  await db.query("update commercial_quotes set snapshot=json_remove(snapshot,'$.usagePolicyRevision') where id=$1",[earlier.quoteId]);
  now+=10;
  await benefits.change(owner,[owner],{kind:'limits',application:buyer.application,revision:0,idempotencyKey:randomUUID(),
    reason:'Change after legacy quote',limits:{monthly:12,shareBps:500,demo:0,storageMiB:12,storageRate:12}});
  await writer().apply(payment(earlier));
  expect((await balance(db,buyer.subject,buyer.application,now)).monthly).toBe(100);
  const renewal=await service().quote(buyer,'current',price.id,randomUUID());
  await db.query("update commercial_quotes set snapshot=json_set(snapshot,'$.usagePolicyRevision',999) where id=$1",[renewal.quoteId]);
  await expect(writer().apply(payment(renewal))).rejects.toThrow(/reconciliation/);
  expect((await db.query('select id from commercial_grants')).rows).toHaveLength(1);
  expect((await db.query('select id from benefit_terms')).rows).toHaveLength(1);
});

it('uses signup time for delayed referral months and quote time for revised direct commission and refunds',()=>reviewedFixture(async()=>{
  const p=program(),ref=await eligibleReferrer(),early=signUp(ref.code);
  now+=10;
  await p.update(owner.id,setting('discount',1000));
  await p.register(early); // durable registration reached Credits after the rate edit
  const late=signUp(ref.code);
  await p.register(late);
  expect(await p.profile(ref.subject)).toMatchObject({available:2,nextBps:3000,discountBps:1000});
  const buyer=(await customer(early.subject))(),price=await publish(0,1,'49.00');
  const key=randomUUID(),first=await service().quote(buyer,'current',price.id,key);
  await p.update(owner.id,setting('member-rate',1500));
  const proof=payment(first);
  await writer().apply(proof);await writer().apply({...proof,eventId:randomUUID()});
  expect((await p.profile(ref.subject)).commissionMinor).toBe('980');
  const renewal=await service().quote(buyer,'current',price.id,randomUUID());
  await writer().apply(payment(renewal));
  expect((await p.profile(ref.subject)).commissionMinor).toBe('1715');
  await p.update(owner.id,setting('member-rate',1000,1));
  await writer().apply({...proof,eventId:randomUUID(),state:'refunded'});
  expect((await p.profile(ref.subject)).commissionMinor).toBe('735');
}));

it('budgets in subscription months, locks pending usage, freezes at lapse and reverses refunded units',async()=>{
  const who=await customer(),app=who(),ref=signUp(null,app.subject);await program().register(ref);
  const read=()=>balance(db,app.subject,app.application,now);
  const use={id:randomUUID(),resource:'ai' as const,action:'reserve' as const,units:65};
  await expect(meter(db,app,use,now)).rejects.toThrow();
  const limits={monthly:100,shareBps:500,demo:10,storageMiB:128,storageRate:20};
  const benefits=new Benefits(db,()=>now);
  await benefits.change(owner,[owner],{kind:'limits',application:app.application,limits,revision:0,idempotencyKey:randomUUID(),reason:'Approved test budget'});
  const d=await publish(0,3,'147.00');
  const q=await service().quote(app,'v1',d.id,randomUUID());
  const proof=payment(q);await writer().apply(proof);
  expect(await read()).toMatchObject({active:true,monthly:100,remaining:100,storageMiB:128});
  const included={id:randomUUID(),resource:'storage' as const,action:'reserve' as const,volumeMiB:128,hours:360};
  expect(await meter(db,app,included,now)).toMatchObject({state:'reserved',units:0});
  const storage={...included,id:randomUUID(),volumeMiB:128+1024};
  await expect(meter(db,app,{...storage,units:1},now)).rejects.toThrow();
  expect(await meter(db,app,storage,now)).toMatchObject({state:'reserved',units:10});
  expect(await meter(db,app,storage,now)).toMatchObject({state:'replay',units:10});
  await expect(meter(db,app,{...storage,hours:30},now)).rejects.toThrow();
  await expect(meter(db,app,{...storage,id:randomUUID(),volumeMiB:102400},now)).rejects.toThrow();
  expect((await read()).remaining).toBe(90);
  await meter(db,app,{resource:'storage',action:'settle',id:storage.id,units:0},now);
  const ids=[use.id,randomUUID()];
  const concurrent=await Promise.allSettled(ids.map(id=>meter(db,app,{...use,id},now)));
  expect(concurrent.filter(v=>v.status==='fulfilled')).toHaveLength(1);
  use.id=ids[concurrent.findIndex(v=>v.status==='fulfilled')]!;
  expect((await meter(db,app,use,now)).state).toBe('replay');
  await expect(meter(db,who(1),use,now)).rejects.toThrow();
  await expect(meter(db,app,{...use,action:'settle',units:66},now)).rejects.toThrow();
  for(let i=0;i<2;i++)await meter(db,app,{...use,action:'settle',units:40},now);
  now+=33*86400000;
  expect((await read()).remaining).toBe(160);
  now=q.periodEnd!;expect(await read()).toMatchObject({active:false,remaining:260});
  await expect(meter(db,app,{...use,id:randomUUID()},now)).rejects.toThrow();
  await benefits.change(owner,[owner],{kind:'gift',application:app.application,months:1,code:ref.code,revision:1,idempotencyKey:randomUUID(),reason:'Demo grant fixture'});
  expect(await read()).toMatchObject({active:true,remaining:270,kind:'complimentary'});
  await writer().apply({...proof,state:'refunded',eventId:randomUUID()});
  expect((await read()).remaining).toBe(-30);
  await expect(meter(db,app,{...use,id:randomUUID()},now)).rejects.toThrow();
});

const reviewReason='Synthetic commission review in isolated database';
async function reviewedFixture(test:()=>Promise<void>){
  const old=process.env.CREDITS_MEMBER_COMMISSION_REVIEW;
  try{
    process.env.CREDITS_MEMBER_COMMISSION_REVIEW='fixture-only';
    await test();
  }finally{
    if(old===undefined)delete process.env.CREDITS_MEMBER_COMMISSION_REVIEW;
    else process.env.CREDITS_MEMBER_COMMISSION_REVIEW=old;
  }
}
function switches(){
  const service=new ReferralDecisions(db,()=>now);
  async function master(enabled:boolean){
    const {master}=await service.list();
    const r=await service.preview(owner.id,{kind:'members',enabled,revision:master.revision,reason:reviewReason});
    return service.confirm(owner.id,r.id);
  }
  async function override(code:string,enabled:boolean){
    const {master,rows}=await service.list(code);
    return service.preview('admin',{kind:'code',code,revision:master.revision,version:rows[0]!.version,enabled,reason:reviewReason});
  }
  return {master,override,decisions:service};
}
it('accepts one revision and one audit event for each pair of competing policy edits',()=>reviewedFixture(async()=>{
  async function oneWinner(changes:Promise<unknown>[]){
    const results=await Promise.allSettled(changes);
    expect(results.filter(r=>r.status==='fulfilled')).toHaveLength(1);
    expect(results.find(r=>r.status==='rejected')).toMatchObject({reason:{code:'conflict'}});
  }
  const decisions=switches().decisions;
  const reviews=await Promise.all(['first','second'].map(reason=>decisions.preview(owner.id,{
    kind:'members',enabled:true,revision:0,reason,
  })));
  await oneWinner(reviews.map(r=>decisions.confirm(owner.id,r.id)));
  await oneWinner([700,900].map(bps=>program().update(owner.id,setting('discount',bps))));
  await oneWinner([10,14].map(days=>setSafetyPeriod(db,owner.id,{
    days,confirmed:true,revision:0,reason:reviewReason,idempotencyKey:randomUUID(),
  })));
  const {rows}=await db.query('select action,count(*) n from staff_audit_events group by action order by action');
  expect(rows.map(r=>[r.action,Number(r.n)])).toEqual([['commission.hold',1],['commission.members',1],['referral.rate',1]]);
  expect((await decisions.list()).master.revision).toBe(1);
  expect((await db.query('select id from referral_reviews where confirmed_ms is not null')).rows).toHaveLength(1);
}));

it('requires two authorized steps, invalidates stale previews and resets all direct code overrides in either direction',()=>reviewedFixture(async()=>{
  const p=program(),a=signUp(),b=signUp(a.code),c=signUp(b.code);
  for(const record of [a,b,c])await p.register(record);
  const {master,override,decisions}=switches();
  delete process.env.CREDITS_MEMBER_COMMISSION_REVIEW;
  await expect(master(true)).rejects.toThrow();
  await expect(override(a.code,true)).rejects.toThrow();
  process.env.CREDITS_MEMBER_COMMISSION_REVIEW='fixture-only';
  const first=await override(a.code,true);
  expect((await p.profile(b.subject)).commissionBps).toBe(0);
  await expect(decisions.confirm('other',first.id,'code')).rejects.toThrow();
  await expect(decisions.confirm('admin',first.id)).rejects.toThrow();
  await Promise.all([decisions.confirm('admin',first.id,'code'),decisions.confirm('admin',first.id,'code')]);
  expect(await p.profile(b.subject)).toMatchObject({commissionBps:0});
  now+=10;
  const on=signUp(a.code),delayedOn=signUp(a.code);
  await p.register(on);
  expect(await p.profile(on.subject)).toMatchObject({commissionBps:2000});
  expect((await p.profile(a.subject)).commissionBps).toBe(0);
  const disable=await override(a.code,false);
  now+=10;
  await decisions.confirm('admin',disable.id,'code');
  now+=10;
  const offCohort=signUp(a.code),delayedOff=signUp(a.code);
  await p.register(offCohort);
  expect((await p.profile(offCohort.subject)).commissionBps).toBe(0);
  expect((await p.profile(on.subject)).commissionBps).toBe(2000);
  expect((await p.profile(c.subject)).commissionBps).toBe(0);
  const stale=await override(a.code,true);
  now+=10;await master(true);now+=10;
  await p.register(delayedOn);await p.register(delayedOff);
  expect((await p.profile(delayedOn.subject)).commissionBps).toBe(2000);
  expect((await p.profile(delayedOff.subject)).commissionBps).toBe(0);
  expect((await p.profile(offCohort.subject)).commissionBps).toBe(0);
  const globalOn=signUp(b.code);await p.register(globalOn);now+=10;
  await expect(decisions.confirm('admin',stale.id,'code')).rejects.toThrow();
  expect((await decisions.list()).rows.every(r=>r.enabled&&!r.custom)).toBe(true);
  const off=await override(b.code,false);
  await decisions.confirm('admin',off.id,'code');
  expect((await p.profile(c.subject)).commissionBps).toBe(0);
  const later=signUp(b.code);await p.register(later);
  expect((await p.profile(later.subject)).commissionBps).toBe(0);
  const expires=await override(b.code,true);
  now+=300001;
  await expect(decisions.confirm('admin',expires.id,'code')).rejects.toThrow();
  await master(false);
  expect((await decisions.list()).rows.every(r=>!r.enabled&&!r.custom)).toBe(true);
  expect((await p.profile(b.subject)).available).toBe(3);
  expect((await p.profile(globalOn.subject)).commissionBps).toBe(2000);
  expect((await p.profile(on.subject)).commissionBps).toBe(2000);
  const future=signUp(a.code);await p.register(future);
  expect((await p.profile(future.subject)).commissionBps).toBe(0);
  expect((await db.query('select user_id from agent_profiles')).rows).toHaveLength(0);
}));
it('pays only the direct member on repeat purchases and keeps paid history through shutdown, unlink and refund',()=>reviewedFixture(async()=>{
  const p=program(),a=signUp();
  await p.register(a);
  const {master,override,decisions}=switches();
  const first=await override(a.code,true);
  await decisions.confirm('admin',first.id,'code');
  now+=10;
  const b=signUp(a.code),c=signUp(b.code);await p.register(b);await p.register(c);
  const who=await customer(c.subject),m=await publish(0,1,'49.00');
  const quote=async()=>payment(await service().quote(who(),'v1',m.id,randomUUID()));
  const firstSale=await quote();
  await writer().apply(firstSale);await writer().apply({...firstSale,eventId:randomUUID()});
  await p.update(owner.id,setting('member-rate',1500));
  await writer().apply(await quote());
  expect(await p.profile(b.subject)).toMatchObject({available:1,commissionMinor:'1715',commissionBps:1500});
  expect((await p.profile(a.subject)).commissionMinor).toBe('0');
  const pendingReset=await quote();
  await master(false);
  await writer().apply(pendingReset);
  expect((await p.profile(b.subject)).commissionMinor).toBe('2450');
  const parent=await decisions.preview(owner.id,{kind:'unlink',code:b.code,reason:reviewReason});
  await decisions.confirm(owner.id,parent.id);
  expect((await p.profile(b.subject)).commissionBps).toBe(1500);
  const pending=await quote();
  const unlink=await decisions.preview(owner.id,{kind:'unlink',code:c.code,reason:reviewReason});
  expect(unlink.source).toBe(b.code);
  await decisions.confirm(owner.id,unlink.id);
  await writer().apply(pending);await writer().apply(await quote());
  await p.register(c);
  await expect(p.register({...c,source:a.code})).rejects.toThrow();
  expect((await p.profile(b.subject)).commissionMinor).toBe('2450');
  await master(false);
  now+=8*86400000;
  await finalFixture();
  const id=randomUUID(),payout=new Payouts(db,()=>now);
  await allowCashout();
  await payout.request(b.subject,id);
  const r=(await p.settings()).requests[0]!;
  await payout.clear(owner.id,{id,payeeId:String(r.payeeId),amountMinor:'2450',confirmed:true,reference:'verified-reference'});
  await writer().apply({...firstSale,state:'refunded',eventId:randomUUID()});
  expect(await p.profile(b.subject)).toMatchObject({commissionMinor:'1470',availableMinor:'-980',available:1});
  expect((await db.query('select user_id from agent_profiles')).rows).toHaveLength(0);
}));
it('keeps individual rates independent from either reset, then stops on permanent unlink',()=>reviewedFixture(async()=>{
  const p=program(),a=await eligibleReferrer(),b=signUp(a.code);
  await p.update(owner.id,setting('member-'+a.code,1200));
  await p.register(b);
  const {master,decisions}=switches();
  const who=await customer(b.subject),d=await publish(0,1,'49.00');
  const pay=async()=>writer().apply(payment(await service().quote(who(),'v1',d.id,randomUUID())));
  await master(true);await pay();await master(false);await pay();
  expect(await p.profile(a.subject)).toMatchObject({commissionMinor:'1176',commissionBps:1200});
  const unlink=await decisions.preview(owner.id,{kind:'unlink',code:b.code,reason:reviewReason});
  await decisions.confirm(owner.id,unlink.id);await pay();
  expect(await p.profile(a.subject)).toMatchObject({available:1,commissionMinor:'1176'});
}));


it('separates cross-product code administration from owner decisions at the HTTP boundary',()=>reviewedFixture(async()=>{
  const admin={id:'global-admin',role:'admin' as const,applications:owner.applications,token:'g'.repeat(43)};
  const limited={...admin,id:'scoped-admin',applications:[scopes[0]!],token:'k'.repeat(43)};
  const reviewer={...admin,id:'review-only',readOnlyReviewer:true,pricingPermissions:['read' as const],token:'y'.repeat(43)};
  const app=await buildPrivateApp(db,credentials,[],[owner,admin,limited,reviewer]);
  const p=program(),ref=signUp(),invite=signUp(ref.code);
  await p.register(ref);await p.register(invite);
  const origin='http://127.0.0.1:3100',base='/api/v1/platform/pricing/referrals';
  const login=async(user:typeof owner|typeof admin)=>(await app.inject({method:'POST',url:'/api/v1/auth/login',headers:{origin},payload:{username:user.id,password:user.token}})).cookies.map(c=>c.name+'='+c.value).join('; ');
  try{
    const a=await login(admin),o=await login(owner),l=await login(limited),r=await login(reviewer);
    const post=(cookie:string,path:string,payload:object,site=origin)=>app.inject({method:'POST',url:base+path,headers:{cookie,origin:site},payload});
    const input={code:ref.code,revision:0,version:0,enabled:true,reason:reviewReason};
    for(const cookie of ['',l,r])expect([401,403]).toContain((await post(cookie,'/codes/review',input)).statusCode);
    expect((await post(a,'/codes/review',input,'https://wrong.example')).statusCode).toBe(403);
    const personal={kind:'personal',enabled:true,version:0,code:ref.code,reason:reviewReason};
    for(const cookie of [a,l])expect((await post(cookie,'/review',personal)).statusCode).toBe(403);
    expect([401,403]).toContain((await post(r,'/review',personal)).statusCode);
    const approved=await post(o,'/review',personal);
    expect(approved.statusCode).toBe(200);
    const personalConfirm={id:approved.json<{data:{id:string}}>().data.id,confirmed:true};
    expect((await post(o,'/codes/confirm',personalConfirm)).statusCode).toBe(403);
    expect((await post(a,'/confirm',personalConfirm)).statusCode).toBe(403);
    expect((await post(o,'/confirm',personalConfirm)).statusCode).toBe(200);
    expect((await p.profile(ref.subject)).commissionBps).toBe(2000);
    const reset={kind:'members',enabled:true,revision:0,reason:reviewReason};
    expect((await post(a,'/review',reset)).statusCode).toBe(403);
    expect((await post(a,'/review',{kind:'unlink',code:invite.code,reason:reviewReason})).statusCode).toBe(403);
    const submitted=await post(a,'/codes/review',input);
    expect(submitted.statusCode,submitted.body).toBe(200);
    const {id}=submitted.json<{data:{id:string}}>().data;
    expect((await post(a,'/codes/confirm',{id,confirmed:false})).statusCode).toBe(400);
    expect((await post(l,'/codes/confirm',{id,confirmed:true})).statusCode).toBe(403);
    expect((await post(o,'/codes/confirm',{id,confirmed:true})).statusCode).toBe(403);
    expect((await p.profile(invite.subject)).commissionBps).toBe(0);
    expect((await post(a,'/codes/confirm',{id,confirmed:true})).statusCode).toBe(200);
    expect((await p.profile(invite.subject)).commissionBps).toBe(0);
    now+=5000;
    const next=signUp(ref.code);await p.register(next);
    expect((await p.profile(next.subject)).commissionBps).toBe(2000);
    const decision=await post(o,'/review',reset);
    const confirm={id:decision.json<{data:{id:string}}>().data.id,confirmed:true};
    expect((await post(a,'/confirm',confirm)).statusCode).toBe(403);
    expect((await post(o,'/codes/confirm',confirm)).statusCode).toBe(403);
    expect((await post(o,'/confirm',confirm)).statusCode).toBe(200);
    expect((await db.query("select action from staff_audit_events where action in ('commission.members','commission.invitees')")).rows).toHaveLength(2);
  }finally{await app.close()}
}));

it.each([false,true])('applies only the inviting code with master on, A off and A eligibility=%s',async enabled=>reviewedFixture(async()=>{
  const {master,override,decisions}=switches();
  const p=program(),a=enabled?await eligibleReferrer():signUp();
  if(!enabled)await p.register(a);
  expect((await p.profile(a.subject)).commissionBps).toBe(enabled?2000:0);
  now+=10;await master(true);now+=10;
  const change=await override(a.code,false);
  await decisions.confirm('admin',change.id,'code');
  now+=10;
  const b=signUp(a.code);await p.register(b);
  expect((await decisions.list(b.code)).rows[0]).toMatchObject({custom:false,enabled:true});
  const c=signUp(b.code);await p.register(c);
  expect(await p.profile(b.subject)).toMatchObject({available:1,commissionBps:0});
  expect((await p.profile(c.subject)).commissionBps).toBe(2000);
  const offer=await publish(0,1,'49.00');
  const pay=async(subject:string)=>{
    const buyer=await customer(subject),q=await service().quote(buyer(),'v1',offer.id,randomUUID());
    await writer().apply(payment(q));
  };
  await pay(c.subject);
  expect(await p.profile(b.subject)).toMatchObject({commissionMinor:'0',paidInvitees:1});
  const d=signUp(c.code);await p.register(d);
  now+=10;await master(false);
  await pay(d.subject);await pay(d.subject);
  expect(await p.profile(c.subject)).toMatchObject({commissionBps:2000,commissionMinor:'1960',available:1});
  expect(await p.profile(b.subject)).toMatchObject({commissionMinor:'0',available:1});
  expect(await p.profile(a.subject)).toMatchObject({commissionMinor:'0',available:1});
  const newInvite=signUp(b.code);await p.register(newInvite);
  expect((await p.profile(newInvite.subject)).commissionBps).toBe(0);
  expect((await p.settings()).entries).toHaveLength(2);
}));

it('lets an owner change B independently of A, existing C, future invitees and accepted quotes',()=>reviewedFixture(async()=>{
  const p=program(),a=signUp(),{master,decisions,override}=switches();
  await p.register(a);await master(true);
  const off=await override(a.code,false);await decisions.confirm('admin',off.id,'code');now+=10;
  const b=signUp(a.code),c=signUp(b.code);
  await p.register(b);await p.register(c);
  const row=async()=> (await decisions.list(b.code)).rows[0]!;
  expect(await row()).toMatchObject({ownEnabled:false,ownVersion:0,enabled:true,version:0});
  const personal=async(enabled:boolean)=>decisions.preview(owner.id,{kind:'personal',enabled,code:b.code,version:(await row()).ownVersion,reason:reviewReason});
  const enable=await personal(true),stale=await personal(true);
  const who=await customer(c.subject),d=await publish(0,1,'49.00');
  const quote=async()=>payment(await service().quote(who(),'v1',d.id,randomUUID()));
  const before=await quote();
  await decisions.confirm(owner.id,enable.id);await decisions.confirm(owner.id,enable.id);
  await expect(decisions.confirm(owner.id,stale.id)).rejects.toThrow();
  await writer().apply(before);
  expect(await p.profile(b.subject)).toMatchObject({commissionMinor:'0',paidInvitees:1,commissionBps:2000});
  const order=await quote();
  const future=await override(b.code,false);await decisions.confirm('admin',future.id,'code');
  expect(await row()).toMatchObject({ownEnabled:true,enabled:false});
  now+=10;
  const next=signUp(b.code);await p.register(next);
  expect((await p.profile(next.subject)).commissionBps).toBe(0);
  expect((await p.profile(c.subject)).commissionBps).toBe(2000);
  await master(true);
  const disable=await personal(false);await decisions.confirm(owner.id,disable.id);
  await writer().apply(order);await writer().apply(await quote());
  expect(await p.profile(b.subject)).toMatchObject({commissionMinor:'980',commissionBps:0,paidInvitees:1});
  expect(await row()).toMatchObject({ownEnabled:false,ownVersion:2,enabled:true});
  expect((await p.profile(c.subject)).commissionBps).toBe(2000);
  expect((await p.profile(next.subject)).commissionBps).toBe(0);
  expect((await db.query("select * from staff_audit_events where action='commission.personal'")).rows).toHaveLength(2);
}));
it('holds direct earnings until full China days AND merchant finality, then freezes an open claim before refund I/O',()=>reviewedFixture(async()=>{
  const ref=await eligibleReferrer(),p=program(),buyer=signUp(ref.code);await p.register(buyer);
  const who=await customer(buyer.subject),d=await publish(0,1,'49.00');
  const change={days:6,revision:0,reason:reviewReason,idempotencyKey:randomUUID(),confirmed:true};
  await expect(setSafetyPeriod(db,owner.id,change)).rejects.toThrow();
  const q=await service().quote(who(),'v1',d.id,randomUUID());
  await setSafetyPeriod(db,owner.id,{...change,days:14});
  const paidAt=now,tradeNo='202612150123456789';
  let finished=false,refundStarted=false;
  const orders=new AlipayOrders(db,{
    merchant:{mode:'sandbox',appId:'1234567890123456',sellerId:'2088000000000000'},
    cashier:()=> 'https://example.test/', notification:()=>null,
    trade:order=>Promise.resolve({state:'paid' as const,trade:{orderNo:order.orderNo,merchantConfirmed:true,tradeNo,paidAt,amountMinor:'4900',finished}}),
    refundExists:()=>Promise.resolve(refundStarted),requestRefund:()=>{refundStarted=true;return Promise.reject(new Error('Pending provider'))},
  },[buyer.subject],'fixture-v1',()=>now);
  const {orderNo}=await orders.open(who(),'single',q.quoteId,'fixture-v1');
  expect(await orders.recover(orderNo)).toBe('paid');
  const day=86400000,offset=8*3600000,earliestAt=(Math.floor((paidAt+offset)/day)+8)*day-offset;
  const profile=async()=>p.profile(ref.subject),payouts=new Payouts(db,()=>now);
  expect(await profile()).toMatchObject({safetyDays:14,paidInvitees:1,availableMinor:'0',schedule:[{earliestAt,amountMinor:'980'}]});
  expect(JSON.stringify(await profile())).not.toContain(buyer.subject);
  const final=()=>orders.confirmFinality(orderNo,'fixture-review');
  now=earliestAt-1;finished=true;await expect(final()).rejects.toThrow();
  now++;finished=false;await expect(final()).rejects.toThrow();
  expect(await profile()).toMatchObject({schedule:[],reviewMinor:'980',availableMinor:'0'});
  await expect(payouts.request(ref.subject,randomUUID())).rejects.toThrow();
  finished=true;await final();await final();
  expect(await profile()).toMatchObject({availableMinor:'980',heldMinor:'0'});
  await allowCashout();
  const id=randomUUID();await payouts.request(ref.subject,id);
  const row=(await p.settings()).requests[0]!;
  await expect(orders.refund(orderNo)).rejects.toThrow(/Pending provider/);
  expect(await profile()).toMatchObject({refundMinor:'980',availableMinor:'0',paidInvitees:0,requests:[{state:'void'}]});
  await expect(final()).rejects.toThrow();
  await expect(payouts.clear(owner.id,{id,payeeId:String(row.payeeId),amountMinor:'980',reference:'blocked-transfer',confirmed:true})).rejects.toThrow();
  expect(await orders.recover(orderNo)).toBe('refunded');
  expect(await profile()).toMatchObject({commissionMinor:'0',heldMinor:'0',availableMinor:'0',paidInvitees:0});
}));
