// Actual browser, original private Vue UI and real disposable MySQL.
// Public CI exercises the session/API contract without pretending to build private UI.
import {ReferralProgram} from '../dist/referrals/program.js';
import {chromium} from 'playwright';import assert from 'node:assert/strict';import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';import {mkdir,writeFile,stat} from 'node:fs/promises';import {resolve} from 'node:path';import mysql from 'mysql2/promise';
import {buildPrivateApp} from '../dist/private-api.js';import {loadEnv} from '../dist/config/env.js';import {createDatabase} from '../dist/db/pool.js';
import {companyApplications,COMPANY_ISSUER} from '../dist/company/registry.js';import {VerifiedSettlementWriter,CommercialService} from '../dist/pricing/commercial-service.js';
const fullUI=process.argv.includes('--full-ui'),di=process.argv.indexOf('--console-directory');if(di>=0)process.env.CREDITS_CONSOLE_DIRECTORY=resolve(process.argv[di+1]);
if(fullUI&&(!process.env.CREDITS_CONSOLE_DIRECTORY||!(await stat(resolve(process.env.CREDITS_CONSOLE_DIRECTORY,'index.html'))).isFile()))throw new Error('Built original private Vue console is required');
const env=loadEnv();if(!/(?:^|_)tests?(?:_|$)/.test(env.mysql.database))throw new Error('Disposable test database required');
const connection=await mysql.createConnection(env.mysql);try{const[tables]=await connection.query("select table_name from information_schema.tables where table_schema=database() and table_type='BASE TABLE' and table_name<>'schema_migrations'");await connection.query('set foreign_key_checks=0');try{for(const row of tables){const n=String(row.TABLE_NAME??row.table_name);if(!/^[a-z0-9_]+$/i.test(n))throw new Error('Unexpected table');await connection.query('delete from `'+n+'`');}}finally{await connection.query('set foreign_key_checks=1')}await createRequire(import.meta.url)('./register-company-apps.cjs').registerCompanyApplications(connection)}finally{await connection.end()}
const db=createDatabase(env),origin='http://127.0.0.1:3197';process.env.CREDITS_CONSOLE_ORIGINS=origin;
const services=companyApplications.map((r,i)=>({token:String(i+1).repeat(43),application:r.application,issuer:COMPANY_ISSUER,identityMode:'company',onboarding:'self_service',permissions:['catalog','commercial','provision','balance']}));
const owner={id:'browser-fixture-owner',token:'o'.repeat(43),applications:companyApplications.map(r=>r.application),pricingPermissions:['read','write','publish']};
const app=await buildPrivateApp(db,services,[],[owner]),base=companyApplications[0].priceProductCode,checks=[],errors=[],externalRequests=[];let browser,page,passed=false,failure=null;
const periods=[{months:1,label:'月付',id:'monthly',price:'100.00'},{months:3,label:'季付',id:'quarterly',price:'259.00'},{months:12,label:'年付',id:'yearly',price:'899.00'},{months:24,label:'两年付',id:'biennial',price:'1499.00'}];
await mkdir('artifacts-pricing',{recursive:true});
try{
 await app.listen({host:'127.0.0.1',port:3197});browser=await chromium.launch({headless:true,args:['--no-sandbox','--disable-gpu']});const context=await browser.newContext({viewport:{width:1440,height:1200}});
 await context.route('**/*',route=>{if(new URL(route.request().url()).origin===origin)return route.continue();externalRequests.push(route.request().url());return route.abort()});page=await context.newPage();page.setDefaultTimeout(20000);page.on('pageerror',e=>errors.push(e.message));
 if(fullUI){await page.goto(origin+'/back-office/login');await page.getByLabel('账号',{exact:true}).fill(owner.id);await page.getByLabel('操作员凭证',{exact:true}).fill(owner.token);await page.getByRole('button',{name:'登录积分后台',exact:true}).click();await page.getByRole('button',{name:'定价与收费方案',exact:true}).click();assert.equal(await page.getByLabel('授权的软件版本 / Atlas 版次',{exact:true}).count(),0)}
 else{await page.goto(origin+'/health');await page.evaluate(async owner=>{const r=await fetch('/api/v1/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:owner.id,password:owner.token})});if(!r.ok)throw new Error('Staff login failed')},owner)}
 const call=(path,body)=>page.evaluate(async({path,body})=>{const r=await fetch('/api/v1/platform/pricing'+path,{method:body?'POST':'GET',headers:body?{'content-type':'application/json'}:{},...(body?{body:JSON.stringify(body)}:{})});if(!r.ok)throw new Error('Staff pricing API failed '+r.status+' '+await r.text());return(await r.json()).data},{path,body});
 if(fullUI){
  const openMembership=()=>page.getByRole('button',{name:'全站会员',exact:true}).click();
  const membershipPanel=page.getByRole('region',{name:'全站会员草稿'});
  const results=membershipPanel.getByRole('region',{name:'全站会员测算结果'});
  const back=()=>page.getByRole('button',{name:'分应用方案',exact:true}).click();
  const saveReview=membershipPanel.getByRole('button',{name:'仅保存草稿'});
  const overview=membershipPanel.getByRole('region',{name:'全站会员方案概览'});
  await overview.waitFor();
  assert.equal(await page.locator('.plan-choice,.product-picker').count(),0);
  assert.equal(await page.getByRole('button',{name:'全站会员',exact:true}).getAttribute('aria-pressed'),'true');
  assert.deepEqual(await overview.locator('article strong').allTextContents(),['月付','年付']);
  assert.deepEqual(await overview.locator('article b').allTextContents(),['¥20.00','¥19.00']);
  assert.deepEqual(await overview.locator('article > span').allTextContents(),['一次预付 ¥20.00','一次预付 ¥228.00']);
  assert.deepEqual(await overview.locator('article > small').allTextContents(),['受邀首付 ¥16.00','受邀首付 ¥224.20 · 首月 ¥15.20']);
  assert.deepEqual(await overview.locator('.reward-rules strong').allTextContents(),['开启 · 20%','关闭 · 15%','默认仅站内抵扣','人工审核']);
  assert.doesNotMatch(await overview.innerText(),/两年付|可购买|¥49/);
  assert.ok(await overview.locator('.terms').evaluate(row=>
    Math.abs(row.lastElementChild.getBoundingClientRect().right-row.getBoundingClientRect().right)<2
  ),'The two current offers must span the entire row');
  await page.screenshot({path:'artifacts-pricing/membership-default.png'});
  const discount=membershipPanel.getByLabel('启用受邀人首购首月优惠');
  await discount.uncheck();
  assert.equal(await overview.locator('article > small').count(),0);
  await discount.check();
  const half=membershipPanel.getByLabel('年付月均价（元）',{exact:true});
  await half.fill('19.01');
  assert.match(await overview.locator('article').nth(1).innerText(),/228.12/);
  assert.match(await overview.locator('article').nth(1).innerText(),/15.21/);
  await half.fill('19.00');
  await membershipPanel.getByLabel('年付月均价（元）',{exact:true}).waitFor();
  assert.match(await page.locator('.pricing-page .page-head p').innerText(),/预付 1 或 12 个月，到期手动续订/);
  assert.equal(await membershipPanel.getByLabel('年付月均价（元）',{exact:true}).inputValue(),'19.00');
  assert.ok(await membershipPanel.getByLabel('启用受邀人首购首月优惠').isChecked());
  assert.ok(!await membershipPanel.getByLabel('启用直接邀请逐月奖励').isChecked());
  for (const [label,value] of [['全站月费','24.00'],['条款版本','fixture-1'],['成本依据与日期','仅用于隔离环境的成本测算示例'],
    ['客服时长','6'],['人工每小时','60'],['单价（CNY）','4'],['逐月奖励比例','50'],['受邀人首月减免比例','25']]) {
    await membershipPanel.getByLabel(label).fill(value);
  }
  await membershipPanel.getByText('按量服务 · 另行测算').click();
  await membershipPanel.getByLabel('AI 调用成本').fill('90');
  await membershipPanel.getByLabel('存储与流量成本').fill('10');
  const calculateReview=()=>membershipPanel.getByRole('button',{name:'测算方案'}).click();
  await calculateReview();
  await results.waitFor();
  assert.match(await results.innerText(),/按量服务参考价 ¥125.00/);
  assert.deepEqual(await results.locator('dl').first().locator('dt').allTextContents(),[
    '1 个月 · 预付 ¥24.00','12 个月 · 预付 ¥228.00'
  ]);
  assert.deepEqual(await results.locator('dl').last().locator('dd').allTextContents(),['¥42.00','¥36.00','¥27.00','¥3.00']);
  await results.locator('summary').filter({hasText:'其他测算假设'}).click();
  assert.match(await results.innerText(),/应退本金 ¥16.00.*佣金 ¥4.00/);
  assert.equal(await membershipPanel.getByRole('button',{name:/发布/}).count(),0);
  await membershipPanel.getByLabel('全站月费').fill('23.99');
  await results.waitFor({state:'detached'});
  await membershipPanel.getByLabel('全站月费').fill('24.00');
  await calculateReview();
  await saveReview.click();
  await membershipPanel.getByRole('status').filter({hasText:'已保存修订 1'}).waitFor();
  assert.equal(await saveReview.isDisabled(),true);
  await back();
  await openMembership();
  await results.waitFor();
  assert.equal(await membershipPanel.getByLabel('全站月费').inputValue(),'24.00');
  assert.equal(await membershipPanel.getByLabel('逐月奖励比例').inputValue(),'50');
  await membershipPanel.getByLabel('逐月奖励比例').fill('20');
  await results.waitFor({state:'detached'});
  await calculateReview();
  await results.waitFor();
  assert.match(await results.innerText(),/12 个月 · 预付 ¥228.00/);
  assert.deepEqual(await results.locator('dl').last().locator('dd').allTextContents(),['¥42.00','¥36.00','¥32.40','¥22.80']);
  await saveReview.click();
  await membershipPanel.getByRole('status').filter({hasText:'已保存修订 2'}).waitFor();
  await back();
  await openMembership();
  await results.waitFor();
  assert.equal(await membershipPanel.getByLabel('逐月奖励比例').inputValue(),'20');
  assert.deepEqual((await call('/membership')).map(row=>row.review.proposal.comparison.commissionBps),[2000,5000]);
  await membershipPanel.getByLabel('支付费率').fill('1.25');
  await calculateReview();
  await results.waitFor();
  assert.match(await results.innerText(),/12 个月 · 预付 ¥228.00/);
  assert.deepEqual(await results.locator('dl').last().locator('dd').allTextContents(),['¥41.10','¥35.10','¥31.50','¥21.97']);
  page.once('dialog',dialog=>dialog.accept());
  await membershipPanel.getByRole('button',{name:'重新载入'}).click();
  await page.waitForFunction(()=>document.querySelector('section.membership input[type=number]')?.value==='0');
  await page.setViewportSize({width:390,height:844});
  assert.ok(await membershipPanel.evaluate(el=>el.scrollWidth<=el.clientWidth+1),'Membership form must fit its container');
  await page.setViewportSize({width:1440,height:1200});
  await back();
  await page.waitForFunction(()=>document.querySelectorAll('.plan-choice').length===4);
  assert.equal(await page.locator('.product-picker select option').count(),3);
  checks.push('Owner monthly review, invalidation, saved revision, comparisons and refund');
  // Disposable credentials and registrar only. No live account or external payment.
  process.env.CREDITS_MEMBER_COMMISSION_REVIEW='fixture-only';
  const program=new ReferralProgram(db),code='90ABCDEF01234567',second='90ABCDEF01234568';
  await program.register({subject:'referrer',source:null,code,joinedAt:Date.now()});
  const panel=page.locator('section.referrals'),controls=panel.locator('.referral-controls');
  await panel.getByText(/个人中心补填一次/).waitFor();
  await panel.getByText(/首次确认成功时的比例计算。已获得的优惠月保留原比例/).waitFor();
  await controls.locator('summary').click();
  const reason=controls.getByLabel('变更依据');
  // A different customer's switch can already be on while the reviewed row reloads.
  const codeSwitch=(customer,setting,checked)=>controls.getByRole('switch',{
    name:'推荐码 '+customer+' '+setting,exact:true,checked,
  });
  const toggle=codeSwitch(code,'受邀人佣金');
  await reason.fill('Isolated code control');
  await toggle.click();
  assert.equal(await toggle.getAttribute('aria-checked'),'false');
  await controls.getByRole('button',{name:'确认此码设置'}).click();
  await controls.getByText(/该推荐码的设置已保存/).waitFor();
  await codeSwitch(code,'受邀人佣金',true).waitFor();
  await program.register({subject:'invited',code:second,source:code,joinedAt:Date.now()});
  assert.equal((await program.profile('invited')).commissionBps,2000);
  await reason.fill('Reset future signups');
  await controls.getByRole('switch',{name:'全部开启'}).click();
  await controls.getByRole('button',{name:'取消'}).click();
  await controls.getByRole('switch',{name:'全部开启'}).click();
  await controls.getByRole('button',{name:'确认全部重置'}).click();
  await controls.getByRole('switch',{name:'全部关闭'}).waitFor();
  await reason.fill('Disable future signups');
  await controls.getByRole('switch',{name:'全部关闭'}).click();
  await controls.getByRole('button',{name:'确认全部重置'}).click();
  await controls.getByRole('switch',{name:'全部开启'}).waitFor();
  assert.equal(await toggle.getAttribute('aria-checked'),'false');
  assert.equal((await program.profile('invited')).commissionBps,2000);
  await reason.fill('Remove relationship');
  await controls.getByLabel('被推荐人的推荐码').fill(second);
  await controls.getByRole('button',{name:'核对解除关系'}).click();
  await controls.getByRole('button',{name:'确认解除关系'}).click();
  await controls.getByText(/关系已解除/).waitFor();
  assert.equal((await program.profile('invited')).commissionBps,2000);
  const own=codeSwitch(code,'本人佣金资格');
  await codeSwitch(second,'本人佣金资格',true).waitFor();
  await reason.fill('Individual override only');
  await own.click();
  assert.equal(await own.getAttribute('aria-checked'),'false');
  await controls.getByRole('button',{name:'确认本人资格'}).click();
  await controls.getByText(/本人佣金资格已保存/).waitFor();
  await codeSwitch(code,'本人佣金资格',true).waitFor();
  assert.equal(await own.getAttribute('aria-checked'),'true');
  assert.equal(await toggle.getAttribute('aria-checked'),'false');
  assert.equal((await program.profile('referrer')).commissionBps,2000);
  await reason.fill('Reverse personal eligibility only');
  await own.click();
  assert.equal(await own.getAttribute('aria-checked'),'true');
  await controls.getByRole('button',{name:'确认本人资格'}).click();
  await codeSwitch(code,'本人佣金资格',false).waitFor();
  assert.equal(await toggle.getAttribute('aria-checked'),'false');
  assert.equal((await program.profile('referrer')).commissionBps,0);
  assert.equal((await program.profile('invited')).commissionBps,2000);
  await codeSwitch(second,'本人佣金资格',true).waitFor();
  await controls.locator('summary').click();
  await panel.getByText(/佣金安全期 · 当前/).click();
  await panel.getByLabel('安全期（天）').fill('14');
  await panel.getByLabel('安全期调整依据').fill('Confirmed synthetic policy');
  await panel.getByRole('checkbox',{name:'已核对退款期限与安全期'}).check();
  await panel.getByRole('button',{name:'保存安全期'}).click();
  await panel.getByText(/安全期已保存/).waitFor();
  assert.equal((await program.profile('invited')).safetyDays,14);
  assert.doesNotMatch(await panel.innerText(),/代理|代理商/);
  await panel.getByRole('button',{name:'刷新规则'}).click();
  await panel.getByLabel('调整对象').selectOption('member-'+second);
  await panel.getByText(/已计提的佣金保持原比例/).waitFor();
  await panel.getByLabel('个人佣金比例（%）').fill('17.5');
  await panel.getByLabel('调整原因').fill('Direct sales fixture');
  await panel.getByRole('checkbox',{name:/已核对推广资格/}).check();
  await panel.getByRole('button',{name:'确认调整'}).click();
  await panel.getByText(/已更新至 17.50%/).waitFor();
  assert.equal((await program.profile('invited')).commissionBps,1750);
  // Both registrations precede the edits. The first successful invitation
  // claim picks the rate, even when an earlier unclaimed account is older.
  const pending='late-participant',paused='paused-participant';
  await program.register({subject:pending,code:'90ABCDEF01234569',source:null,joinedAt:Date.now()});
  await program.register({subject:paused,code:'90ABCDEF0123456A',source:null,joinedAt:Date.now()});
  await panel.getByLabel('调整对象').selectOption('discount');
  const setDiscount=async percent=>{
    await panel.getByLabel('推荐减免比例（%）').fill(percent);
    await panel.getByLabel('调整原因').fill('Synthetic prospective discount');
    const save=panel.getByRole('button',{name:'确认调整'});
    assert.equal(await save.isEnabled(),false);
    await panel.getByRole('checkbox',{name:/今后首次接受的邀请生效/}).check();
    await save.click();
    await panel.getByText('用户推荐奖励已更新至 '+Number(percent).toFixed(2)+'%。',{exact:false}).waitFor();
  };
  await setDiscount('15.25');
  await program.claim(pending,second);
  assert.equal((await program.profile('invited')).nextBps,1525);
  await setDiscount('0');
  await program.claim(paused,second);
  await program.claim(pending,second);
  assert.deepEqual((await program.profile(paused,true)).invitation,{code:second,active:true});
  const preserved=await program.profile('invited');
  assert.deepEqual([preserved.available,preserved.nextBps,preserved.discountBps],[1,1525,0]);
  assert.equal((await program.profile('referrer')).nextBps,3000);
  checks.push('The console applies the current rate at first profile confirmation. Zero keeps invitations available without a new reward. Previously earned months are unchanged.');
  delete process.env.CREDITS_MEMBER_COMMISSION_REVIEW;
  checks.push('Personal eligibility on and off, independent code and master settings, existing invitee preserved, unlink and individual rate.');
 }
 const offers=async()=>{const r=await fetch(origin+'/v1/offers/'+encodeURIComponent(base),{headers:{authorization:'Bearer '+services[0].token}});assert.equal(r.status,200);return r.json()};
 const pick=async label=>{await page.locator('.plan-choice').filter({has:page.getByText(label,{exact:true})}).click()};
 const confirm=async(withdraw=false)=>{await page.getByLabel('发布原因',{exact:true}).fill(withdraw?'Owner confirms withdrawal while preserving paid periods':'Owner confirms this app and subscription price');const button=page.getByRole('button',{name:withdraw?'确认停售并生效':'确认发布价格并生效',exact:true});assert.equal(await button.isEnabled(),false);await page.getByRole('checkbox',{name:'我已核对应用、付款周期、总价和可购买状态',exact:true}).check();await button.click();await page.getByText('已确认发布并生效。已支付用户的价格与到期日保持不变。',{exact:true}).waitFor()};
 const createAPI=async (p,product=base)=>{const h=await call('/products/'+encodeURIComponent(product)),selected=h.plans.find(row=>row.months===p.months);const draft=await call('/versions',{productCode:product,label:'Explicit browser fixture',billingType:'subscription',unit:p.id,price:p.price,expectedRevision:selected.history.revision,scenario:{retailPrice:p.price,salesVolume:'10',monthlyFixedCost:'50',supportMinutes:'1',supportHourlyCost:'60',paymentFixedFee:'0',paymentFeeBps:0,taxReserveBps:0,refundReserveBps:0,targetMarginBps:6000,expenses:[]},validUntil:Date.now()+86400000,evidenceNote:'Explicit isolated fixture full-period service costs',terms:{schemaVersion:2,model:'subscription',intervalMonths:p.months,available:true,trial:{enabled:p.months===1,days:p.months===1?14:0},renewal:'manual'},idempotencyKey:randomUUID()});return{draft,head:selected.history.publishedPriceId}};
 if(!fullUI){const result=await call('/calculate',{retailPrice:'100.00',salesVolume:'10',monthlyFixedCost:'50',supportMinutes:'30',supportHourlyCost:'20',paymentFixedFee:'0',paymentFeeBps:200,taxReserveBps:100,refundReserveBps:100,targetMarginBps:6000,expenses:[{label:'Compute fixture',category:'infrastructure',quantity:'2',unitSize:'1',unitRate:'3',currency:'CNY',fxToCny:'1'}],ai:{currency:'USD',fxToCny:'7',inputTokens:'1000000',cachedInputTokens:'0',cacheWriteTokens:'0',outputTokens:'0',inputPerMillion:'2',cachedPerMillion:'0',cacheWritePerMillion:'0',outputPerMillion:'0',requests:'0',requestFee:'0'}});assert.equal(result.contributionRounded,'66.00');assert.equal(result.estimatedMonthlyOperatingProfit,'610.00');checks.push('Real browser session calculator returns independently checked66 contribution and610 estimated monthly profit.');}
 for(const p of periods){
  if(fullUI){
   await pick(p.label);await page.getByLabel('本周期总价（人民币）',{exact:true}).fill(p.price);
   if(p.months===1){
    await page.getByLabel('启用免费试用',{exact:true}).check();await page.getByLabel('免费试用天数',{exact:true}).fill('14');
    for(const[label,value]of[['每月销量 / 付费单位数','10'],['每月固定费用（元）','50'],['每个收费单位支持分钟数','30'],['支持人力小时成本（元）','20'],['支付费率（%）','2'],['税费预留（%）','1'],['退款 / 风险预留（%）','1']])await page.getByLabel(label,{exact:true}).fill(value);
    await page.getByRole('button',{name:'添加费用',exact:true}).click();await page.getByLabel('费用名称 1',{exact:true}).fill('Compute fixture');await page.getByLabel('数量',{exact:true}).fill('2');await page.getByLabel('单价',{exact:true}).fill('3');await page.getByLabel('计入 AI API 成本',{exact:true}).check();await page.getByLabel('AI 报价币种',{exact:true}).selectOption('USD');await page.getByLabel('AI 汇率',{exact:true}).fill('7');await page.getByLabel('输入总 token 数',{exact:true}).fill('1000000');await page.getByLabel('未缓存输入 / 百万 token',{exact:true}).fill('2');
    await page.waitForFunction(()=>document.querySelector('.results')?.textContent.includes('66.00')&&document.querySelector('.results')?.textContent.includes('610.00'));
    await page.getByLabel('成本来源、日期、币种及判断依据',{exact:true}).fill('Explicit synthetic fixture full-period costs, FX, support and compute.');await page.getByRole('button',{name:'仅保存草稿',exact:true}).click();await page.getByText('草稿已保存，尚未生效。需要确认发布。',{exact:true}).waitFor();assert.equal((await offers()).plans.length,0);checks.push('Original server calculator retains exact CNY66 contribution/CNY610 profit with FX/AI/itemized costs; saving a draft does not publish.');
   }else{await page.getByLabel('每个收费单位支持分钟数',{exact:true}).fill('1');await page.getByLabel('支持人力小时成本（元）',{exact:true}).fill('60');await page.getByLabel('成本来源、日期、币种及判断依据',{exact:true}).fill('Explicit fixture costs covering the full selected subscription period.');}
   if(p.months===1){
    const savedHistory=async()=>(await call('/products/'+encodeURIComponent(base))).plans.find(plan=>plan.months===1).history;
    const before=await savedHistory();
    assert.equal(before.versions.length,1);
    const loaded=before.versions[0];
    await page.getByRole('button',{name:'载入编辑',exact:true}).click();
    await page.getByRole('button',{name:'审核并发布价格',exact:true}).click();
    const d=page.getByRole('dialog',{name:'确认发布方案',exact:true});
    await d.waitFor();
    const reviewed=await savedHistory();
    assert.equal(reviewed.versions.length,1,'Reopening the saved draft for review must not append another revision');
    assert.equal(reviewed.versions[0].validUntil,loaded.validUntil);
    await d.getByText('价格修订 '+loaded.revision,{exact:true}).waitFor();
    await d.getByRole('button',{name:'取消',exact:true}).click();
    assert.equal((await savedHistory()).publishedPriceId,null);
    checks.push('Reviewing a loaded monthly draft preserves its exact revision and expiry. Cancel leaves it unpublished.');
   }
   await page.getByRole('button',{name:'审核并发布价格',exact:true}).click();await page.getByRole('dialog',{name:'确认发布方案',exact:true}).getByText(/已付周期不补差价/).waitFor();assert.equal((await offers()).plans.length,periods.indexOf(p));await confirm();
   if(p.months===1){
    const result=(await call('/products/'+encodeURIComponent(base))).plans.find(plan=>plan.months===1).history;
    assert.equal(result.versions.length,1);
    assert.equal(result.publishedPriceId,result.versions[0].priceVersionId);
   }
  }else{const {draft,head}=await createAPI(p);assert.equal((await offers()).plans.length,periods.indexOf(p));await call('/products/'+encodeURIComponent(base)+'/publish',{intervalMonths:p.months,priceVersionId:draft.priceVersionId,expectedPublishedId:head,note:'Explicit browser API confirmation',idempotencyKey:randomUUID()});}
 }
 let list=await offers();assert.deepEqual(list.plans.map(p=>p.terms.intervalMonths),[1,3,12,24]);assert.deepEqual(list.plans.map(p=>p.amountMinor),['10000','25900','89900','149900']);assert.ok(!JSON.stringify(list).includes('licensedVersion'));checks.push('Four independent prices only become visible after explicit confirmation/publication.');
 // Explicit disposable customer/payment-proof fixture; no merchant contacted.
 const subject='browser-'+randomUUID(),privateHeaders={authorization:'Bearer '+services[0].token,'content-type':'application/json'};
 assert.equal((await fetch(origin+'/v1/customer',{method:'POST',headers:privateHeaders,body:JSON.stringify({subject,action:'provision'})})).status,200);
 const commercial=new CommercialService(db),who={application:'simulation',issuer:COMPANY_ISSUER,subject},long=list.plans.find(p=>p.terms.intervalMonths===24),quote=await commercial.quote(who,'current',long.priceVersionId,randomUUID());
 await new VerifiedSettlementWriter(db,async input=>input).apply({provider:'browser-fixture',eventId:randomUUID(),paymentId:randomUUID(),quoteId:quote.quoteId,state:'paid',amountMinor:quote.amountMinor,currency:'CNY',paidAt:Date.now(),periodStart:quote.periodStart,periodEnd:quote.periodEnd});
 if(fullUI){
  await page.reload();
  await page.getByRole('region',{name:'全站会员方案概览'}).waitFor();
  await page.getByRole('button',{name:'分应用方案',exact:true}).click();
  await page.getByRole('heading',{name:'客户订阅记录',exact:true}).waitFor();await page.getByText(/两年付 \/ ¥1499.00/).waitFor();
  await pick('两年付');await page.getByRole('button',{name:'停售此周期方案',exact:true}).click();await page.getByRole('heading',{name:'确认停售方案',exact:true}).waitFor();assert.equal((await offers()).plans.length,4);
  await page.getByRole('button',{name:'取消',exact:true}).click();assert.equal((await offers()).plans.length,4);
  await page.getByRole('button',{name:'停售此周期方案',exact:true}).click();await page.getByRole('heading',{name:'确认停售方案',exact:true}).waitFor();await confirm(true);
 }else{
  const history=await call('/products/'+encodeURIComponent(base)),h=history.plans.find(p=>p.months===24).history;
  const stopped=await call('/products/'+encodeURIComponent(base)+'/withdrawal-draft',{intervalMonths:24,expectedPublishedId:h.publishedPriceId,expectedRevision:h.revision,idempotencyKey:randomUUID()});assert.equal((await offers()).plans.length,4);
  await call('/products/'+encodeURIComponent(base)+'/publish',{intervalMonths:24,priceVersionId:stopped.priceVersionId,expectedPublishedId:h.publishedPriceId,note:'Confirmed withdrawal without changing purchased terms',idempotencyKey:randomUUID()});
 }
 list=await offers();assert.deepEqual(list.plans.map(p=>p.terms.intervalMonths),[1,3,12]);assert.equal((await commercial.access(who,'any-future-version')).basis,'paid');
 const contracts=await call('/contracts?application=simulation');assert.equal(contracts.total,1);assert.equal(contracts.rows[0].amountMinor,'149900');assert.equal(Number(contracts.rows[0].periodEnd),quote.periodEnd);
 checks.push('Confirmed withdrawal removes only the two-year plan, cancel does not apply it; real per-customer paid period/price remains unchanged and visible.');
 if(fullUI){
  await pick('两年付');assert.equal(await page.getByLabel('发布后允许购买此方案',{exact:true}).isChecked(),false);await page.getByLabel('本周期总价（人民币）',{exact:true}).fill('1599.00');await page.getByLabel('发布后允许购买此方案',{exact:true}).check();await page.getByRole('button',{name:'审核并发布价格',exact:true}).click();await page.getByRole('dialog',{name:'确认发布方案',exact:true}).waitFor();await confirm();assert.equal((await offers()).plans.find(p=>p.terms.intervalMonths===24).amountMinor,'159900');assert.equal((await call('/contracts?application=simulation')).rows[0].amountMinor,'149900');
  await pick('月付');await page.getByLabel('本周期总价（人民币）',{exact:true}).fill('110.00');assert.equal((await offers()).plans.find(p=>p.terms.intervalMonths===1).amountMinor,'10000');await page.reload();
  await page.getByRole('region',{name:'全站会员方案概览'}).waitFor();
  await page.getByRole('button',{name:'分应用方案',exact:true}).click();
  await page.waitForFunction(()=>document.querySelector('.candidate')?.textContent.includes('100.00'));
  const second=companyApplications[1].priceProductCode;
  const {draft:secondDraft}=await createAPI({...periods[0],price:'50.00'},second);
  const panel=page.getByRole('region',{name:'多应用组合优惠'});
  for(const product of companyApplications.slice(0,2))await panel.getByRole('checkbox',{name:product.name,exact:true}).check();
  await panel.getByLabel('优惠比例（%）',{exact:true}).fill('8');
  await panel.getByText('试算组合价格',{exact:true}).click();
  await panel.getByText(/组合总价 ¥138.00/).waitFor();
  await panel.getByText(/单买 ¥150.00 · 节省 ¥12.00/).waitFor();
  await panel.getByLabel('组合名称',{exact:true}).fill('Synthetic pair');
  await panel.getByLabel('优惠与成本复核说明').fill('Synthetic review, isolated fixture');
  await panel.getByText('保存组合优惠草稿',{exact:true}).click();
  await panel.getByText(/组合优惠草稿已保存/).waitFor();
  await panel.getByText('复核组合发布',{exact:true}).click();
  await panel.getByText(/缺少该周期/).waitFor();
  await call('/products/'+encodeURIComponent(second)+'/publish',{intervalMonths:1,priceVersionId:secondDraft.priceVersionId,expectedPublishedId:null,note:'Synthetic companion approval',idempotencyKey:randomUUID()});
  await panel.getByText('复核组合发布',{exact:true}).click();
  const confirmBundle=page.getByRole('dialog',{name:'确认发布组合优惠'});
  await confirmBundle.getByText(/组合总价 ¥138.00/).waitFor();
  await confirmBundle.getByText(/已付周期保留原优惠/).waitFor();
  await confirmBundle.getByLabel('组合发布原因').fill('Isolated pricing review');
  await confirmBundle.getByRole('checkbox').check();
  await confirmBundle.getByRole('button',{name:'确认发布组合优惠',exact:true}).click();
  await panel.getByText(/组合优惠已确认发布/).waitFor();
  checks.push('The staff draft calculation and published price review agree. Missing published components block confirmation.');
  await page.screenshot({path:'artifacts-pricing/original-back-office-pricing.png',fullPage:true});
 }
 assert.equal((await fetch(origin+'/v1/offers/atlas-ai%3Aaccess',{headers:{authorization:'Bearer '+services[0].token}})).status,403);assert.equal((await fetch(origin+'/v1/pricing/console.js')).status,404);assert.equal((await fetch(origin+'/v1/platform/console.js')).status,404);
 await page.evaluate(()=>fetch('/api/v1/auth/logout',{method:'POST'}));await page.reload();if(fullUI)await page.getByLabel('操作员凭证',{exact:true}).waitFor();
 assert.deepEqual(errors,[]);assert.deepEqual(externalRequests,[]);passed=true;
}catch(error){failure=String(error).slice(0,2000);if(page)await page.screenshot({path:'artifacts-pricing/failure.png',fullPage:true}).catch(()=>{});throw error}
finally{await writeFile('artifacts-pricing/report.json',JSON.stringify({status:passed?'passed':'failed',mode:fullUI?'private_original_vue_ui':'public_backend_browser_contract',checks,errors,externalRequests,failure},null,2)+'\n');await browser?.close();await app.close();await db.close()}
