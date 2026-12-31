// Verify the actual private original Vue console against disposable MySQL.
import {SubscriptionCatalog} from '../dist/pricing/subscription-catalog.js';
import {buildPrivateApp} from '../dist/private-api.js';
import {PrepaidReviews} from '../dist/checkout/prepaid-reviews.js';
import {PrepaidLedger} from '../dist/checkout/prepaid-ledger.js';
import {createServer} from 'node:http';
import {COMPANY_ISSUER} from '../dist/company/registry.js';
import {ReferralProgram} from '../dist/referrals/program.js';
import {randomBytes,createDecipheriv} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {Secret,TOTP} from 'otpauth';
import {stageStaffTotp} from '../dist/back-office/staff-totp.js';
import assert from 'node:assert/strict';import {mkdtemp,chmod,rm,mkdir,writeFile,stat} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join,resolve} from 'node:path';import {randomUUID} from 'node:crypto';import mysql from 'mysql2/promise';import {chromium} from 'playwright';
import {buildStaffApp} from '../dist/staff-app.js';import {loadEnv} from '../dist/config/env.js';import {createDatabase} from '../dist/db/pool.js';import {initializeStaffCredentials} from '../dist/back-office/credential-maintenance.js';import {companyApplications} from '../dist/company/registry.js';import {registerCompanyApplications} from './register-company-apps.cjs';
const index=process.argv.indexOf('--console-directory');if(index>=0)process.env.CREDITS_CONSOLE_DIRECTORY=resolve(process.argv[index+1]);assert.ok(process.env.CREDITS_CONSOLE_DIRECTORY&&(await stat(join(process.env.CREDITS_CONSOLE_DIRECTORY,'index.html'))).isFile(),'Built private original console required');
const env=loadEnv();assert.match(env.mysql.database,/(?:^|_)tests?(?:_|$)/);const connection=await mysql.createConnection(env.mysql),db=createDatabase(env),directory=await mkdtemp(join(tmpdir(),'credits-owner-browser-'));await chmod(directory,0o700);const file=join(directory,'staff.json'),origin='http://127.0.0.1:3198';process.env.CREDITS_CONSOLE_ORIGINS=origin;
const owner={id:'first-owner',displayName:'First Owner',token:'o'.repeat(43),applications:companyApplications.map(a=>a.application),pricingPermissions:['read','write','publish']};await initializeStaffCredentials(file,[owner]);
let app,browser,page;const errors=[],externalRequests=[],checks=[];let passed=false,failure=null;await mkdir('artifacts-owners',{recursive:true});
async function reset(){const[rows]=await connection.query("select table_name from information_schema.tables where table_schema=database() and table_type='BASE TABLE' and table_name<>'schema_migrations'");await connection.query('set foreign_key_checks=0');try{for(const row of rows){const table=String(row.TABLE_NAME??row.table_name);assert.match(table,/^[a-z0-9_]+$/i);await connection.query('delete from `'+table+'`');}}finally{await connection.query('set foreign_key_checks=1');}}
async function start(){app=await buildStaffApp(db,file);
 for(const url of ['/api/v1/auth/login','/v1/customer','/v1/commercial','/v1/bundles','/v1/checkout']){
  assert.equal((await app.inject({method:'POST',url})).statusCode,404);
 }
 await app.listen({host:'127.0.0.1',port:3198});}
// Create the in-process service before setting the separate staff-only environment.
await reset();await registerCompanyApplications(connection);
const services=companyApplications.map(({application})=>({
   issuer:COMPANY_ISSUER,application,token:randomBytes(32).toString('base64url'),identityMode:'company',
   onboarding:'self_service',permissions:['commercial','bundles','provision','catalog'],
 }));
const fixture=await buildPrivateApp(db,services);
const key=randomBytes(32), keyFile=join(directory,'totp.key');
await writeFile(keyFile,key.toString('base64url'),{mode:0o600});
Object.assign(process.env,{CREDITS_STAFF_REWARDS_ENABLED:'true',CREDITS_STAFF_TOTP_KEY_FILE:keyFile,CREDITS_STAFF_TOTP_ENROLLMENT_ORIGIN:origin,CREDITS_STAFF_CREATOR_ID:owner.id});
await stageStaffTotp(file,key,owner.id,join(directory,'fixture.png'),'Synthetic browser enrollment');
// Advance only this disposable process between authenticator steps. No service bypass.
const realNow=Date.now;
let elapsed=0;
Date.now=()=>realNow()+elapsed;
async function nextCode(id){
 const factor=JSON.parse(await readFile(file,'utf8')).totpFactors.find(f=>f.operatorId===id);
 const bytes=Buffer.from(factor.encryptedSeed,'base64url');
 const decipher=createDecipheriv('aes-256-gcm',key,bytes.subarray(0,12));
 decipher.setAAD(Buffer.from('credits-staff-totp-v1:'+id));
 decipher.setAuthTag(bytes.subarray(12,28));
 const seed=Buffer.concat([decipher.update(bytes.subarray(28)),decipher.final()]);
 elapsed+=30000;
 return new TOTP({secret:Secret.fromHex(seed.toString('hex'))}).generate({timestamp:Date.now()});
}
// Intercept only an isolated .invalid origin. Chromium sees the real staff
// cookie attributes and Vue assets. Fastify handles every request locally.
async function checkCompanyOwners(){
 app.server.closeAllConnections();await app.close();
 delete process.env.CREDITS_STAFF_REWARDS_ENABLED;
 process.env.CREDITS_STAFF_MEMBERSHIP_PUBLICATION='true';
 const staff='https://staff.example.invalid';
 process.env.CREDITS_STAFF_INVITATION_ORIGIN=staff;
 process.env.CREDITS_CONSOLE_ORIGINS=origin+','+staff;
 const creatorEmail='first@example.test',guest='third@example.test';
 const secret=randomBytes(24).toString('hex'), other=randomBytes(20).toString('hex');
 const temporary=randomBytes(24).toString('hex');
 const verify=async(email,password)=>email===creatorEmail && password===secret?'a'.repeat(64):
   email===guest && password===other?'b'.repeat(64):null;
 app=await buildStaffApp(db,file,{origin:'https://entroqi.com',creatorEmail,verify});
 const tab=await browser.newPage({viewport:{width:1380,height:920}});
 tab.on('pageerror',e=>errors.push(String(e)));
 tab.setDefaultTimeout(10000);
 await tab.route('**/*',async route=>{
   const req=route.request(), url=new URL(req.url());
   if(url.origin!==staff){externalRequests.push(url.origin);return route.abort();}
   if(/\/platform\/(pricing\/referrals|subscription-benefits)/.test(url.pathname))errors.push('Unconfigured benefits requested');
   const headers=await req.allHeaders();
   const result=await app.inject({method:req.method(),url:url.pathname+url.search,
     headers:{...headers,host:url.host},...(req.postData()?{payload:req.postData()}:{} )});
   if(result.statusCode>=500)errors.push(url.pathname+' '+result.statusCode);
   await route.fulfill({status:result.statusCode,headers:Object.fromEntries(
     Object.entries(result.headers).map(([k,v])=>[k,String(v)])),body:result.rawPayload});
 });
 const click=name=>tab.getByRole('button',{name,exact:true}).click();
 const enter=(label,value)=>tab.getByLabel(label,{exact:true}).fill(value);
 const openLogin=async()=>{await tab.goto(staff+'/back-office/login');await tab.getByRole('button',{name:'关联已有所有者账号',exact:true}).waitFor();};
 const fresh=async(id,email,password)=>{
   await enter('公司账号邮箱或操作员账号',email);
   await enter('公司账号密码或操作员凭证',password);
   await enter('动态验证码',await nextCode(id));
   await click('登录积分后台');
   await tab.getByRole('heading',{name:'系统总览',exact:true}).waitFor();
   assert.doesNotMatch(await tab.locator('body').innerText(),/代理商|代理管理|下级代理/);
 };
 await openLogin();
 await click('关联已有所有者账号');
 await enter('公司账号邮箱',creatorEmail);
 await enter('公司账号密码',secret);
 await enter('现有操作员凭证',owner.token);
 await enter('动态验证码',await nextCode(owner.id));
 await click('确认关联');
 await tab.getByRole('status').filter({hasText:'绑定成功'}).waitFor();
 await fresh(owner.id,creatorEmail,secret);
 await click('创建公司所有者');
 await enter('新所有者邮箱',guest);
 await enter('邀请临时密码',temporary);
 await enter('姓名 / 显示名称','Linked Owner');
 await enter('创建原因','Synthetic named owner invitation');
 await enter('当前公司账号密码',secret);
 await enter('新的动态验证码',await nextCode(owner.id));
 await tab.getByRole('checkbox').check();
 await click('确认创建公司所有者');
 await tab.getByRole('status').filter({hasText:guest}).waitFor();
 const qr=tab.getByRole('img',{name:'Microsoft Authenticator 绑定二维码'});
 await qr.waitFor();
 assert.ok(await qr.evaluate(async image=>{await image.decode();return image.naturalWidth===320;}));
 assert.equal(await tab.getByLabel('新所有者独立凭证').count(),0);
 const handover=await tab.content();
 assert.ok(!handover.includes(temporary)&&!handover.includes(secret));
 const record=JSON.parse(await readFile(file,'utf8')).operators.find(op=>op.ownerLogin?.email===guest);
 assert.deepEqual(record.applications,owner.applications);
 assert.deepEqual(record.pricingPermissions,owner.pricingPermissions);
 await click('已完成交付，清除显示');
 assert.equal(await qr.count(),0);
 // A forced navigation must not cancel the pending logout request.
 const ended=tab.waitForResponse(r=>r.url()===staff+'/api/v1/auth/logout' && r.request().method()==='POST');
 await click('退出后台');
 assert.equal((await ended).status(),200);
 await tab.waitForURL(staff+'/back-office/login');
 assert.equal(await tab.evaluate(async()=> (await fetch('/api/v1/auth/me')).status),401);
 await tab.setViewportSize({width:390,height:844});
 await openLogin();
 await click('绑定验证器');
 await enter('公司账号邮箱',guest);
 await enter('公司账号密码',other);
 await enter('邀请临时密码',temporary);
 await enter('动态验证码',await nextCode(record.id));
 await click('确认绑定');
 await tab.getByRole('status').filter({hasText:'绑定成功'}).waitFor();
 await fresh(record.id,guest,other);
 await tab.setViewportSize({width:1380,height:920});
 await tab.goto(staff+'/back-office/owners?create=1');
 await tab.getByRole('cell',{name:'Linked Owner',exact:true}).waitFor();
 assert.doesNotMatch(await tab.locator('body').innerText(),/创建公司所有者|新所有者邮箱|邀请临时密码/);
 await tab.goto(staff+'/back-office/pricing');
 await tab.getByRole('region',{name:'全站会员方案概览'}).waitFor();
 assert.equal(await tab.locator('.plan-choice').count(),0);
 const panel=tab.getByRole('region',{name:'全站会员草稿'});
 const status=panel.getByRole('region',{name:'全站会员发布状态'});
 await status.getByText('全站会员尚未发布').waitFor();
 await click('查看已付款订单');
 await panel.getByText(/共 0 笔/).waitFor();
 for(const [field,value] of [['条款版本','fixture-terms'],['成本依据与日期','仅限隔离测试，不得作为实际成本依据'],['客服时长','1'],['人工每小时','3']]){
   await panel.getByLabel(field).fill(value);
 }
 await click('测算方案');
 await click('仅保存草稿');
 await click('审核发布');
 await status.getByLabel('操作原因').fill('仅限隔离测试环境发布');
 assert.equal(await status.getByRole('button',{name:'确认发布全站会员'}).isDisabled(),true);
 await status.getByRole('checkbox').check();
 await click('确认发布全站会员');
 await status.getByText('已发布 · 修订 1').waitFor();
 for(const total of ['20','228'])assert.ok((await status.innerText()).includes('¥'+total+'.00'));
 // A synthetic transaction in the same disposable database, with no provider call.
 const buyer={issuer:COMPANY_ISSUER,application:'simulation',subject:'disposable-subject-0'};
 const provision=await fixture.inject({method:'POST',url:'/v1/customer',
     headers:{authorization:'Bearer '+services.find(s=>s.application===buyer.application).token},
     payload:{subject:buyer.subject,action:'provision'}});
 assert.equal(provision.statusCode,200);

 const reviews=new PrepaidReviews(db,Date.now,true);
 const {quote,digest}=await reviews.run(buyer,{action:'review',months:12,locale:'zh'});
 await reviews.run(buyer,{action:'confirm',id:quote.id,agreed:true,digest});
 const ledger=new PrepaidLedger(db);
 await ledger.record(buyer,{id:quote.id,paidAt:Date.now(),reference:randomUUID(),currency:'CNY',
   amountMinor:22800,conflictReview:'excluded'});
 await click('审核撤回');
 assert.equal(await status.getByRole('checkbox').isChecked(),false);
 await status.getByLabel('操作原因').fill('仅限隔离测试环境撤回');
 await status.getByRole('checkbox').check();
 await click('确认撤回全站会员');
 await status.getByText('全站会员尚未发布').waitFor();
 checks.push('Named MFA owner published and withdrew both test terms with independent confirmations.');
 await click('历史方案');
 await tab.getByText(/分应用价格仅供查阅/).waitFor();
 assert.equal(await tab.getByRole('button',{name:/仅保存草稿|审核并发布价格/}).count(),0);
 await tab.locator('[aria-label="管理产品"] option').nth(2).waitFor({state:'attached'});
 assert.equal(await tab.locator('details.benefits, section.referrals').count(),0);
 await tab.getByText(/¥29(?:.00)?/).first().waitFor();
 await click('系统总览');
 const summary=tab.getByRole('region',{name:'全站会员概览'});
 await summary.getByText('¥228.00').waitFor();
 await verifyCount(tab,'注册客户数','2');
 await verifyCount(tab,'积分客户数','1');
 await click('客户表');
 const row=tab.getByRole('row').filter({hasText:'River'});
 await row.getByRole('button',{name:/查看订单/}).click();
 const orders=tab.getByRole('region',{name:'全站会员订阅记录'});
 await orders.locator('summary').filter({hasText:/12 个月 · ¥228.00 · 有效/}).click();
 await orders.getByText(quote.id,{exact:false}).waitFor();
 assert.match(await orders.getByLabel('订单号或客户编号').inputValue(),/^[1-9][0-9]*$/);
 const {requestedAt}=await reviews.requestRefund(buyer,{action:'request_refund',id:quote.id,reason:'service',confirmed:true});
 await orders.getByLabel('筛选订单').selectOption('pending');
 await orders.locator('summary').filter({hasText:'待复核'}).click();
 await orders.getByText(/收到退款申请 .*服务问题/).waitFor();
 await ledger.cancellation(buyer,quote.id,randomUUID(),{requestedAt,terminatedAt:Date.now(),cause:'customer',returnedMinor:750});
 await click('查询订单');
 await orders.getByText(/共 0 笔/).waitFor();
 await orders.getByLabel('筛选订单').selectOption('reviewed');
 await orders.locator('summary').filter({hasText:'已停服'}).click();
 await orders.getByText(/复核 · 全额退款/).waitFor();
 await orders.getByText(/已记录退回 ¥7.50.*当时待退 ¥220.50/).waitFor();
 await tab.screenshot({path:'artifacts-owners/order-review.png',fullPage:true});
 await orders.getByLabel('订单号或客户编号').fill('invalid');
 await click('查询订单');
 await orders.getByText('请输入完整的订单号或数字客户编号。').waitFor();
 assert.equal(await orders.locator('summary').count(),0);
 await click('重置');
 await orders.getByLabel('订单号或客户编号').fill(quote.id);
 await click('查询订单');
 await orders.getByText(/共 1 笔/).waitFor();
 assert.ok(!tab.url().includes(quote.id));
 checks.push('Registered and provisioned counts, paid customer drill-down, payment, refund review and order search agree.');
 await tab.context().clearCookies();
 await click('重置');
 await tab.waitForURL(staff+'/back-office/login');
 assert.equal(await tab.getByRole('region',{name:'全站会员订阅记录'}).count(),0);
 checks.push('An expired session at the dashboard root returns to sign-in and clears the order view.');
 await tab.close();
 checks.push('Company-password fixture. Original owner links and invites with separate temporary password. Mobile partner activates, signs in again, sees pricing and cannot open creation. No agent menu.');
}
async function verifyCount(tab,metric,value){
 await tab.locator('.admin-system-overview-list li').filter({hasText:metric}).getByText(value,{exact:true}).waitFor();
}
async function signIn(id,credential,enroll=false){
 await page.goto(origin+'/back-office/login');
 if(enroll)await page.getByRole('button',{name:'绑定验证器',exact:true}).click();
 await page.getByLabel('账号',{exact:true}).fill(id);
 await page.getByLabel('操作员凭证',{exact:true}).fill(credential);
 await page.getByLabel('动态验证码',{exact:true}).fill(await nextCode(id));
 await page.getByRole('button',{name:enroll?'确认绑定':'登录积分后台',exact:true}).click();
 if(enroll)await page.getByText('绑定成功。',{exact:false}).waitFor();
 else await page.getByRole('button',{name:'系统总览',exact:true}).waitFor();
}
const readKey=randomBytes(32).toString('base64url');
let unavailable=false,extraRows=false;
const directoryFixture=createServer(async (req,res)=>{
 if(req.url!=='/v1/identity/registrations'||req.method!=='POST'||req.headers.authorization!=='Bearer '+readKey||unavailable){res.writeHead(503).end();return;}
 const chunks=[];for await(const c of req)chunks.push(c);
 const {search,page:current,applications}=JSON.parse(Buffer.concat(chunks));
 const names=extraRows?Array.from({length:26},(_,i)=>'Customer '+(i+1)):['River','Maple'];
 const users=names.map((displayName,i)=>({
  displayName,subject:'disposable-subject-'+i,registeredAt:'2026-01-01T00:00:00.000Z',
  maskedEmail:displayName.slice(0,2)+'***@example.test',applications:applications??owner.applications,
 })).filter(r=>r.displayName.includes(search));
 res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({issuer:COMPANY_ISSUER,total:users.length,registrations:users.slice((current-1)*25,current*25)}));
});
await new Promise(resolve=>directoryFixture.listen(0,'127.0.0.1',resolve));
process.env.CREDITS_STAFF_DIRECTORY_ORIGIN='http://127.0.0.1:'+directoryFixture.address().port;
process.env.CREDITS_STAFF_DIRECTORY_TOKEN=readKey;
try{
 await start();browser=await chromium.launch({headless:true});page=await browser.newPage({viewport:{width:1400,height:1000}});page.on('pageerror',e=>errors.push(String(e)));page.on('request',r=>{if(!r.url().startsWith(origin)&&!r.url().startsWith('data:'))externalRequests.push(r.url().split('?')[0]);});page.setDefaultTimeout(10000);await signIn(owner.id,owner.token,true);await signIn(owner.id,owner.token);
 await verifyCount(page,'注册客户数','2');
 await verifyCount(page,'积分客户数','0');
 // A transport failure on the separately authorized publication endpoint
 // must not make it look as if there are no drafts or no published offer.
 const unavailableStatus='**/api/v1/platform/pricing/membership/publication';
 await page.route(unavailableStatus,r=>r.fulfill({status:503,body:'{}',contentType:'application/json'}));
 await page.getByRole('button',{name:'定价与收费方案'}).click();
 await page.getByText(/发布状态暂不可用/).waitFor();
 await page.getByRole('region',{name:'全站会员方案概览'}).waitFor();
 assert.equal(await page.getByText('全站会员尚未发布').count(),0);
 await page.unroute(unavailableStatus);
 await page.getByRole('button',{name:'重新载入',exact:true}).click();
 await page.getByText('全站会员尚未发布').waitFor();
 await page.getByRole('button',{name:'系统总览',exact:true}).click();
 checks.push('Draft review stays available during a publication outage without misreporting a sale state.');
 await page.getByRole('region',{name:'全站会员概览'}).getByText('¥0.00').waitFor();
 assert.equal(await page.getByRole('button',{name:/创建 User|代理商/}).count(),0);
 await page.locator('.admin-trend-chart canvas').waitFor({state:'attached'});
 await page.setViewportSize({width:375,height:812});
 await page.getByRole('button',{name:'菜单',exact:true}).waitFor();
 assert.ok(await page.evaluate(()=>document.body.scrollWidth<=innerWidth&&document.querySelector('.back-office-content').getBoundingClientRect().top<160));
 // Protect the first frame above and also require the chart to redraw at its real width.
 await page.waitForFunction(()=>{
   const host=document.querySelector('.admin-trend-chart');
   return host?.clientWidth>0 && host.querySelector('canvas')?.clientWidth===host.clientWidth;
 });
 await page.getByLabel('应用范围').selectOption('simulation');
 await page.getByRole('region',{name:'全站会员概览'}).waitFor({state:'hidden'});
 await page.getByLabel('应用范围').selectOption('all');
 await verifyCount(page,'注册客户数','2');
 await page.setViewportSize({width:1400,height:1000});
 unavailable=true;
 await page.getByRole('button',{name:'刷新数据'}).click();
 await verifyCount(page,'注册客户数','暂不可用');
 unavailable=false;
 await page.getByRole('button',{name:'刷新数据'}).click();
 await verifyCount(page,'注册客户数','2');
 checks.push('Compact phone dashboard distinguishes free signups, unavailable directory, credits and all-site membership.');
 const member={subject:'demo-customer',code:'ABCD0123ABCD0123',source:null,joinedAt:Date.now()};
 const program=new ReferralProgram(db);
 await program.register(member);
 await page.getByRole('button',{name:'邀请与佣金',exact:true}).click();
 await page.getByText(/全站会员仅限直接邀请/).waitFor();
 await page.getByText(/佣金安全期 · 当前/).waitFor();
 const companySwitch=page.getByRole('switch',{name:'全站提现'});
 assert.equal(await companySwitch.getAttribute('aria-checked'),'false');
 const ownSwitch=page.getByRole('switch',{name:member.code+' 个人提现许可'});
 await ownSwitch.waitFor();
 for(const width of [1280,375]){
  await page.setViewportSize({width,height:950});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.screenshot({path:'artifacts-owners/withdrawals-'+width+'.png'});
 }
 await page.setViewportSize({width:1400,height:1000});
 await ownSwitch.click();
 assert.equal(await ownSwitch.getAttribute('aria-checked'),'true');
 await page.getByLabel('变更原因',{exact:true}).fill('测试保留站内抵扣');
 await page.getByRole('button',{name:'确认变更提现权限'}).click();
 await page.getByText(/提现权限已保存/).waitFor();
 await page.waitForFunction(()=>document.querySelector('[aria-label$="个人提现许可"]')?.getAttribute('aria-checked')==='false');
 assert.equal(await companySwitch.getAttribute('aria-checked'),'false');
 checks.push('Withdrawal defaults off, per-customer restriction independently persisted after confirmation.');
 assert.equal(await page.getByLabel('调整对象').count(),0);
 await page.getByRole('button',{name:'赠送与用量',exact:true}).click();
 const gifts=page.locator('details.benefits');
 await gifts.getByText(/用量和存储规则只影响新报价和新赠送/).waitFor();
 await gifts.getByLabel('操作依据').fill('Synthetic demonstration grant');
 await gifts.getByLabel('用户本人的邀请码').fill(member.code);
 await gifts.getByLabel('赠送月数').fill('2');
 await gifts.getByRole('button',{name:'体验月 · 1 个月'}).click();
 assert.equal(await gifts.getByLabel('赠送月数').inputValue(),'1');
 assert.ok(!(await program.profile(member.subject)).usage.some(u=>u.active));
 await gifts.getByLabel('赠送月数').fill('2');
 await gifts.getByRole('button',{name:'核对赠送'}).click();
 await gifts.getByRole('button',{name:'确认操作'}).click();
 await gifts.getByText(/已记录。请核对/).waitFor();
 assert.ok((await program.profile(member.subject)).usage.some(u=>u.active&&u.kind==='complimentary'&&u.through>Date.now()+55*86400000));
 await page.getByRole('button',{name:'系统总览',exact:true}).click();
 checks.push('Owner grants two calendar months to a registered account through the console.');
 assert.equal(await page.getByRole('button',{name:'创建 User',exact:true}).count(),0);
 const createButton=page.getByRole('button',{name:'创建公司所有者',exact:true});
 await createButton.click();
 await page.getByLabel('新所有者账号',{exact:true}).fill('second-owner');
 await page.getByLabel('姓名 / 显示名称',{exact:true}).fill('Second Owner');
 await page.getByLabel('当前所有者凭证',{exact:true}).fill(owner.token);
 await page.getByLabel('新的动态验证码',{exact:true}).fill(await nextCode(owner.id));
 await page.getByLabel('创建原因',{exact:true}).fill('Separate named partner account for actual browser verification');
 const confirm=page.getByRole('button',{name:'确认创建公司所有者',exact:true});
 assert.equal(await confirm.isEnabled(),false);
 await page.getByRole('checkbox').check();
 await confirm.click();
 await page.getByRole('status').filter({hasText:'已签发所有者邀请'}).waitFor();
 const qr=page.getByRole('img',{name:'Microsoft Authenticator 绑定二维码'});
 await qr.waitFor();
 assert.ok(await qr.evaluate(async image=>{await image.decode();return image.naturalWidth===320}));
 const secret=page.getByLabel('新所有者独立凭证',{exact:true});
 const partner=await secret.inputValue();
 assert.ok(partner!==owner.token && partner.length===43 && await secret.getAttribute('type')==='password');
 await page.getByRole('button',{name:'已完成交付，清除显示'}).click();
 assert.equal(await secret.count(),0);assert.equal(await qr.count(),0);
 await page.getByRole('cell',{name:'新增所有者',exact:false}).waitFor();
 await page.getByRole('button',{name:'退出后台',exact:true}).click();
 await page.getByLabel('账号',{exact:true}).waitFor();
 await signIn('second-owner',partner,true);
 await signIn('second-owner',partner);
 await verifyCount(page,'注册客户数','2');
 await page.getByRole('region',{name:'全站会员概览'}).getByText('¥0.00').waitFor();
 assert.equal(await createButton.count(),0);
 const ownerRead=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/v1/platform/owner-administration');
 await page.goto(origin+'/back-office/owners?create=1');
 assert.equal((await ownerRead).status(),200);
 await page.getByRole('heading',{name:'所有者与操作记录',level:1,exact:true}).waitFor();
 await page.getByRole('cell',{name:'Second Owner',exact:true}).waitFor();
 assert.equal(await page.getByLabel('新所有者账号').count(),0);
 assert.equal(await createButton.count(),0);
 assert.equal(await page.locator('body').innerText().then(t=>t.includes('创建公司所有者')),false);
 checks.push('One-time QR and independent credential cleared. Fresh-code partner sign-in succeeds. Dashboard and direct URL omit creation.');
 // Seed a historical contract through the fixture, then verify the staff API blocks legacy writes.
 const base=companyApplications[0].priceProductCode,price='29.00';
 const historic={productCode:base,label:'Named-owner fixture',billingType:'subscription',unit:'month',price,expectedRevision:0,scenario:{retailPrice:price,salesVolume:'1',monthlyFixedCost:'0',supportMinutes:'1',supportHourlyCost:'60',paymentFixedFee:'0',paymentFeeBps:0,taxReserveBps:0,refundReserveBps:0,targetMarginBps:6000,expenses:[]},validUntil:Date.now()+86400000,evidenceNote:'Explicit synthetic browser fixture costs; not a live company price',terms:{schemaVersion:2,model:'subscription',intervalMonths:1,available:true,trial:{enabled:false,days:0},renewal:'manual'}};
 const catalog=new SubscriptionCatalog(db);
 const draft=await catalog.createDraft('second-owner',randomUUID(),historic);
 await catalog.publish('second-owner',randomUUID(),base,1,draft.priceVersionId,null,'Synthetic historical fixture');
 for(const [path,body] of [
   ['versions',{...historic,expectedRevision:1}],
   ['referrals',{scope:'discount',bps:1700,expectedRevision:0,reviewed:true,reason:'Legacy rate change forbidden'}],
   ['products/'+encodeURIComponent(base)+'/publish',{intervalMonths:1,priceVersionId:draft.priceVersionId,
      expectedPublishedId:null,note:'Denied publication'}],
   ['bundles/versions',{expectedRevision:0,rule:{applications:owner.applications,intervalMonths:1,discountBps:100,
      available:true,label:'Test',evidenceNote:'Disposable fixture',validUntil:historic.validUntil}}],
 ]){
   const code=await page.evaluate(async({path,payload})=>(await fetch('/api/v1/platform/pricing/'+path,
     {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(payload)})).status,
     {path,payload:{...body,idempotencyKey:randomUUID()}});
   assert.equal(code,403,path);
 }
 await page.getByRole('button',{name:'刷新记录',exact:true}).click();await page.getByRole('cell',{name:'发布价格',exact:false}).waitFor();assert.ok((await page.locator('body').innerText()).includes('¥29.00'));await page.getByLabel('按操作者筛选',{exact:true}).selectOption('second-owner');await page.getByText('共3条',{exact:false}).waitFor();checks.push('Legacy writes denied. Historical price draft/publication appears under the partner with period, amount and independent actor filtering.');
 await page.screenshot({path:'artifacts-owners/original-owner-audit.png',fullPage:true});app.server.closeAllConnections();await app.close();await start();await signIn('second-owner',partner);await page.getByRole('button',{name:'所有者与操作记录',exact:true}).click();await page.getByRole('cell',{name:'发布价格',exact:false}).waitFor();checks.push('Both named owner authority and actual MySQL audit history survive a service restart.');
 const table=page.getByRole('button',{name:'客户表',exact:true});
 await table.click();
 await page.getByText('共 2 位客户',{exact:false}).waitFor();
 assert.equal(await table.count(),1);
 assert.equal(await page.getByText('River (Ri***@example.test)',{exact:true}).count(),1);
 assert.equal(await page.getByText('Maple (Ma***@example.test)',{exact:true}).count(),1);
 assert.equal(await page.getByText('未开通',{exact:true}).count(),2);
 await page.getByPlaceholder('按客户名称搜索').fill('River');
 await page.getByText('共 1 位客户',{exact:false}).waitFor();
 assert.equal(await page.getByText('Maple (Ma***@example.test)',{exact:true}).count(),0);
 unavailable=true;
 const refresh=page.getByRole('button',{name:'刷新',exact:true});
 await refresh.click();
 await page.getByText('客户表暂不可用，请刷新重试。',{exact:true}).waitFor();
 unavailable=false;
 await refresh.click();
 await page.getByText('共 1 位客户',{exact:false}).waitFor();
 extraRows=true;
 await page.getByPlaceholder('按客户名称搜索').clear();
 await page.getByText('共 26 位客户',{exact:false}).waitFor();
 await page.locator('.n-pagination-item').filter({hasText:/^2$/}).click();
 await page.getByText('Customer 26 (Cu***@example.test)',{exact:true}).waitFor();
 await page.getByRole('button',{name:'系统总览',exact:true}).click();
 checks.push('The existing customer table shows free registrations once, searches and recovers from a failed read without provisioning.');
 const[counts]=await connection.query('select count(*) n from users');assert.equal(Number(counts[0].n),0);
 extraRows=false;
 await checkCompanyOwners();
 assert.deepEqual(errors,[]);assert.deepEqual(externalRequests,[]);passed=true;
}catch(e){failure='Failed after '+checks.length+' completed checks';throw e;}
finally{directoryFixture.close();Date.now=realNow;await writeFile('artifacts-owners/report.json',JSON.stringify({status:passed?'passed':'failed',mode:'actual_private_original_vue',checks,errors,externalRequests,failure,identities:'disposable fixtures only',liveOwnerCreated:false},null,2)+'\n');await browser?.close();await fixture.close();await app?.close();await db.close();await connection.end();await rm(directory,{recursive:true,force:true});}
