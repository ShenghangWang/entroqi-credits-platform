import { afterAll, expect, it, vi } from "vitest";
import { generateKeyPairSync, sign, randomBytes, randomUUID } from "node:crypto";
import { loadEnv } from "../src/config/env.js";
import { createDatabase } from "../src/db/pool.js";
import { buildPrivateApp, type ServiceCredential } from "../src/private-api.js";
import { COMPANY_ISSUER, companyApplications } from "../src/company/registry.js";
import { MembershipDrafts, membershipDraftKey, previewMembership } from "../src/pricing/membership-drafts.js";
import { MembershipPublication, publicationKey } from "../src/pricing/membership-publication.js";
import { createAlipayProvider, parseAlipayForm, type CheckoutProvider, type VerifiedTrade } from "../src/checkout/alipay.js";
import { RestrictedMembershipOrder } from "../src/checkout/restricted-membership.js";
import { PrepaidReviews } from "../src/checkout/prepaid-reviews.js";
import { PrepaidLedger } from "../src/checkout/prepaid-ledger.js";
import { meter, balance } from "../src/referrals/meter.js";
import { listAudit } from "../src/back-office/audit-trail.js";
import { scenario } from "./pricing-fixtures.js";

const env = loadEnv();
if (!/(?:^|_)tests?(?:_|$)/.test(env.mysql.database)) throw new Error("Disposable test database required");
const db = createDatabase(env);
const owner = randomUUID(), subject = randomUUID();
const services:ServiceCredential[] = companyApplications.map(({application})=>({
  issuer:COMPANY_ISSUER,application,token:randomBytes(32).toString("base64url"),identityMode:"company",
  onboarding:"self_service",permissions:["commercial","bundles","provision","catalog"],
}));
const pub = new MembershipPublication(db);
const drafts = new MembershipDrafts(db);
afterAll(async()=>{
  vi.unstubAllEnvs();
  await db.query("delete from benefit_usage where subject=$1",[subject]);
  await db.query("delete from benefit_terms where subject=$1",[subject]);
  for (const table of ["membership_refund_requests","membership_refund_reviews","membership_rewards","membership_funding"])
    await db.query("delete from "+table+" where review_id in (select id from membership_reviews where subject=$1)",[subject]);
  await db.query("delete from membership_reviews where subject=$1",[subject]);
  await db.query("delete from staff_audit_events where actor_id=$1",[owner]);
  await db.query("delete from pricing_actions where actor_id=$1",[owner]);
  await db.query("delete from pricing_products where product_code=$1",[publicationKey]);
  await db.query("delete from pricing_versions where product_code=$1 and created_by=$2",[membershipDraftKey,owner]);
  await db.query("delete from pricing_products where product_code=$1 and not exists (select 1 from pricing_versions where product_code=$1)",[membershipDraftKey]);
  await db.close();
});

async function save(expectedRevision:number, hourly="3", commissionEnabled=false, annual="17") {
  const proposal = {expectedRevision,termsVersion:"test-v1",validUntil:Date.now()+86400000,
    evidenceNote:"Synthetic test costs only",weights:companyApplications.map(({application})=>({application,weight:1})),
    scenario:scenario({retailPrice:"20.00",monthlyFixedCost:"0",supportMinutes:"1",supportHourlyCost:hourly,paymentFeeBps:0}),
    prepaid:{annual,discountEnabled:true,commissionEnabled},
    comparison:{commissionBps:2500,discountBps:2500,paidMonths:3,termDays:30,usedDays:10}};
  const view=previewMembership(proposal,Date.now());
  await drafts.save(owner,{proposal,fingerprint:view.fingerprint,idempotencyKey:randomUUID()});
  const {sequence,candidate}=await pub.status();
  expect(candidate?.revision).toBe(expectedRevision+1);
  return {expectedSequence:sequence,versionId:candidate!.versionId,fingerprint:candidate!.fingerprint,
    decision:"publish" as const,reason:"Test reviewed terms",confirmed:true as const,idempotencyKey:randomUUID()};
}

it("only quotes a reviewed catalog, protects customer confirmations and logs a single owner decision",async()=>{
  vi.stubEnv("CREDITS_MEMBERSHIP_CATALOG","draft");
  await expect(buildPrivateApp(db,services)).rejects.toThrow();
  vi.stubEnv("CREDITS_MEMBERSHIP_CATALOG","published");
  vi.stubEnv("CREDITS_MEMBERSHIP_REHEARSAL","1");
  await expect(buildPrivateApp(db,services)).rejects.toThrow();
  vi.stubEnv("CREDITS_MEMBERSHIP_REHEARSAL","0");
  const app=await buildPrivateApp(db,services);
  const headers={authorization:"Bearer "+services[0]!.token};
  const post=(payload:object,url="/v1/membership-review") =>
    app.inject({method:"POST",url,headers,payload:{subject,...payload}});
  const offer=()=>post({action:"review",months:12,locale:"zh"});
  try {
    expect((await post({action:"provision"},"/v1/customer")).statusCode).toBe(200);
    expect((await offer()).statusCode).toBe(409);
    const costly=await save(0,"360");
    await expect(pub.decide(owner,costly)).rejects.toThrow(/贡献/);
    const cash=await save(1,"3",true);
    await expect(pub.decide(owner,cash)).rejects.toThrow(/佣金/);
    const good=await save(2);
    expect((await offer()).statusCode).toBe(409);
    await expect(pub.decide(owner,cash)).rejects.toThrow();
    await expect(pub.decide(owner,{...good,fingerprint:"0".repeat(64)})).rejects.toThrow();
    expect(()=>pub.decide(owner,{...good,confirmed:"true" as unknown as true})).toThrow();
    const also={...good,idempotencyKey:randomUUID()};
    const results=await Promise.allSettled([pub.decide(owner,good),pub.decide(owner,also)]);
    expect(results.filter(r=>r.status==="fulfilled")).toHaveLength(1);
    const won=results[0].status==="fulfilled"?good:also;
    expect(await pub.decide(owner,won)).toMatchObject({sequence:1});
    await expect(pub.decide(owner,{...won,reason:"new reason"})).rejects.toThrow();
    const old=await offer();
    expect(old.statusCode,old.body).toBe(200);
    expect(old.json()).toMatchObject({quote:{versionId:good.versionId,checkoutAvailable:false,
      policy:{discountBps:2500,commissionBps:0},term:{totalMinor:20400}}});
    for(const item of companyApplications){
      const client=services.find(s=>s.application===item.application)!;
      for(const path of ["catalog","offers"]){
        expect((await app.inject({url:"/v1/"+path+"/"+item.priceProductCode,
          headers:{authorization:"Bearer "+client.token}})).statusCode).toBe(403);
      }
    }
    const withdraw={...good,decision:"withdraw" as const,expectedSequence:1,idempotencyKey:randomUUID()};
    await pub.decide(owner,withdraw);
    expect((await offer()).statusCode).toBe(409);
    await pub.decide(owner,{...good,idempotencyKey:randomUUID(),expectedSequence:2});
    type Response = {quote:import("../src/checkout/prepaid-reviews.js").Offer;digest:string;proof:string};
    const confirm=(r:typeof old)=>post({action:"confirm",id:r.json<Response>().quote.id,digest:r.json<Response>().digest,agreed:true});
    expect((await confirm(old)).statusCode).toBe(409);
    const next=await offer();
    expect(next.json<Response>().quote.fingerprint).not.toBe(old.json<Response>().quote.fingerprint);
    const updated=await save(3,"3",false,"17.50");
    expect((await offer()).json<Response>().quote.term.totalMinor).toBe(20400);
    const confirmed=await confirm(next);
    expect(confirmed.statusCode,confirmed.body).toBe(200);
    await pub.decide(owner,updated);
    expect((await offer()).json<Response>().quote.term.totalMinor).toBe(21000);
    expect((await confirm(next)).json()).toEqual(confirmed.json());
    const expired=new MembershipPublication(db,()=>Date.now()+2*86400000);
    expect((await expired.status()).active?.blocked).toMatch(/过期/);
    await expired.decide(owner,{...updated,decision:"withdraw",expectedSequence:4,idempotencyKey:randomUUID()});
    expect((await post({action:"last_confirmation"})).json<{confirmation:Response}>().confirmation.proof).toBe(confirmed.json<Response>().proof);
    const apps=companyApplications.map(a=>a.application);
    const ledger=new PrepaidLedger(db);
    const buyer={issuer:COMPANY_ISSUER,application:"simulation",subject};
    const {quote}=confirmed.json<Response>();
    const event={id:quote.id,paidAt:Date.now(),reference:randomUUID(),currency:"CNY" as const,
      amountMinor:20400,conflictReview:"excluded" as const};
    expect(await pub.receipts(1)).toMatchObject({available:true,total:0});
    const request={action:"request_refund",id:event.id,confirmed:true,reason:"service"};
    expect((await post(request)).statusCode).toBe(409);
    expect((await post({action:"orders",page:1})).json()).toMatchObject({orders:[],more:false});
    const hold={action:"reserve" as const,id:randomUUID(),resource:"ai" as const,units:1};
    await expect(meter(db,buyer,hold)).rejects.toThrow("No funded access");
    const attempts=await Promise.all([ledger.record(buyer,event),ledger.record(buyer,event)]);
    expect(attempts.map(r=>r.replay).sort()).toEqual([false,true]);
    expect(await pub.receipts(1)).toMatchObject({total:1,rows:[{id:event.id,amountMinor:"20400",months:"12",cancelledAt:null}]});
    const reports = (now:number) => new MembershipPublication(db,()=>now);
    const tomorrow = Math.floor((event.paidAt+28800000)/86400000+1)*86400000-28800000;
    expect(await reports(tomorrow-1).summary()).toMatchObject({available:true,activeCustomers:1,todayOrders:1,grossMinor:"20400",reviewedOrders:0});
    expect(await reports(tomorrow).summary()).toMatchObject({activeCustomers:1,todayOrders:0,grossMinor:"0"});
    const byOrder=await pub.receipts(1,{search:event.id,state:"active"});
    expect(byOrder).toMatchObject({total:1,rows:[{id:event.id,reviews:[]}]});
    const customer=String((byOrder.rows?.[0] as {customerId?:string}).customerId);
    expect(await pub.receipts(1,{search:customer})).toMatchObject({total:1});
    expect(await pub.receipts(1,{search:randomUUID()})).toMatchObject({total:0});
    expect(await pub.receipts(2)).toMatchObject({total:1,rows:[]});
    expect(await reports(quote.term.start-1).receipts(1,{state:"scheduled"})).toMatchObject({total:1});
    expect(await reports(quote.term.end).receipts(1,{state:"expired"})).toMatchObject({total:1});
    expect(await reports(quote.term.end).summary()).toMatchObject({activeCustomers:0});
    expect(JSON.stringify(byOrder)).not.toContain(event.reference);
    expect(JSON.stringify(byOrder)).not.toContain(subject);
    const entries=await db.query<{allocation:{lines:{items:{amountMinor:string}[]}[]}|string}>(
      "select allocation from membership_funding where review_id=$1",[event.id]);
    const raw=entries.rows[0]!.allocation;
    const allocation=typeof raw==="string"?JSON.parse(raw) as {lines:{items:{amountMinor:string}[]}[]}:raw;
    expect(allocation.lines.flatMap(l=>l.items)).toHaveLength(36);
    for(const month of allocation.lines) expect(month.items.reduce((n,item)=>n+Number(item.amountMinor),0)).toBe(1700);
    for(const app of apps){
      const account=await balance(db,subject,app,event.paidAt);
      expect(account).toMatchObject({active:true,monthly:28,remaining:28});
      expect((await balance(db,subject,app,quote.term.lines[1]!.start)).remaining).toBe(56);
      expect((await balance(db,subject,app,quote.term.end)).active).toBe(false);
    }
    expect(await meter(db,buyer,hold)).toMatchObject({state:"reserved"});
    expect(await meter(db,buyer,hold)).toMatchObject({state:"replay"});
    await expect(meter(db,buyer,{...hold,id:randomUUID(),units:28})).rejects.toThrow();
    const other=randomUUID();
    expect((await post({subject:other,action:"provision"},"/v1/customer")).statusCode).toBe(200);
    expect((await post({...request,subject:other})).statusCode).toBe(409);
    expect((await post({action:"orders",page:1,subject:other})).json()).toMatchObject({orders:[]});
    for (const extra of [{confirmed:false},{reason:"unlisted"},{requestedAt:event.paidAt},{amountMinor:10},{cause:"full"}])
      expect((await post({...request,...extra})).statusCode).toBe(400);
    const submissions=await Promise.all([post(request),post(request)]);
    expect(submissions.map(s=>s.statusCode)).toEqual([200,200]);
    expect(submissions[0].json()).toEqual(submissions[1].json());
    const now=submissions[0].json<{requestedAt:number}>().requestedAt;
    expect(now).toBeGreaterThanOrEqual(event.paidAt);
    expect((await post({...request,reason:"billing"})).statusCode).toBe(409);
    const history=(await post({action:"orders",page:1})).json<unknown>();
    expect(history).toMatchObject({orders:[{id:event.id,requestedAt:now,stoppedAt:null,months:12,amountMinor:20400}]});
    expect(JSON.stringify(history)).not.toContain(event.reference);
    expect((await post({action:"orders",page:2})).json()).toMatchObject({orders:[],more:false});
    expect(await pub.summary()).toMatchObject({pendingRequests:1,activeCustomers:1});
    expect(await pub.receipts(1,{state:"pending"})).toMatchObject({total:1,rows:[{requestedAt:now,requestReason:"service"}]});
    await expect(new PrepaidLedger(db,()=>now+10).cancellation(buyer,event.id,randomUUID(),
      {requestedAt:now+1,terminatedAt:now+1,cause:"customer",returnedMinor:0})).rejects.toThrow(/earlier request/);
    await ledger.cancellation(buyer,event.id,randomUUID(),{requestedAt:now,terminatedAt:now,cause:"customer",returnedMinor:0});
    expect((await post(request)).json()).toEqual(submissions[0].json());
    expect(await pub.receipts(1,{state:"pending"})).toMatchObject({total:0});
    expect(await pub.summary()).toMatchObject({pendingRequests:0});
    await expect(meter(db,buyer,{...hold,id:randomUUID()})).rejects.toThrow();
    await ledger.record(buyer,event);
    for (const app of apps) expect((await balance(db,subject,app,now)).active).toBe(false);
    expect(await pub.receipts(1)).toMatchObject({total:1,rows:[{id:event.id,refundReview:1}]});
    await ledger.cancellation(buyer,event.id,randomUUID(),{requestedAt:now,terminatedAt:now,cause:"customer",returnedMinor:750});
    const reviewed=await pub.receipts(1,{search:customer,state:"reviewed"});
    expect(reviewed).toMatchObject({total:1,rows:[{id:event.id,refundReview:1}]});
    expect(reviewed.rows?.[0]?.reviews).toHaveLength(2);
    expect(reviewed.rows?.[0]?.reviews[0]).toMatchObject({returnedMinor:"750",dueMinor:"19650"});
    expect(reviewed.rows?.[0]?.reviews).toContainEqual(expect.objectContaining({basis:"full",requestedAt:String(now),terminatedAt:String(now),targetMinor:"20400",returnedMinor:"750",dueMinor:"19650"}));
    expect(JSON.stringify(reviewed)).not.toMatch(/evidence|consent|payment_ref|cause|subject/);
    expect(await reports(tomorrow-1).summary()).toMatchObject({activeCustomers:0,todayOrders:1,grossMinor:"20400",reviewedOrders:1});
    expect(await pub.receipts(1,{state:"active"})).toMatchObject({total:0});
    expect(await pub.receipts(1,{state:"stopped"})).toMatchObject({total:1});
    const audit=await listAudit(db,apps,1,50,owner,true);
    expect(audit.rows.filter(r=>r.action==="pricing.membership_published")).toHaveLength(3);
    expect(audit.rows.filter(r=>r.action==="pricing.membership_withdrawn")).toHaveLength(2);
    expect((await listAudit(db,apps.slice(1),1,50,owner,true)).total).toBe(0);
    expect((await listAudit(db,apps,1,50,owner,false)).total).toBe(0);
  } finally {
    await app.close();
  }
});

it("admits one consent-bound full-price monthly order and verifies local RSA2 notices before delivery",async()=>{
  const buyer={issuer:COMPANY_ISSUER,application:"simulation",subject:randomUUID()};
  vi.stubEnv("CREDITS_MEMBERSHIP_CATALOG","published");
  vi.stubEnv("CREDITS_MEMBERSHIP_REHEARSAL","0");
  const app=await buildPrivateApp(db,services);
  const keys=()=>generateKeyPairSync("rsa",{modulusLength:2048,privateKeyEncoding:{type:"pkcs8",format:"pem"},
    publicKeyEncoding:{type:"spki",format:"pem"}});
  const local=keys(),merchant=keys();
  const sdk=createAlipayProvider({mode:"sandbox",appId:"1234567890123456",sellerId:"2088000000000000",
    privateKey:merchant.privateKey,alipayPublicKey:local.publicKey,notifyUrl:"https://example.test/notice",
    returnUrl:"https://example.test/",checkoutTitle:"Local fixture"});
  let evidence:VerifiedTrade|undefined,clock=Date.now();
  // The actual SDK signs the cashier and checks the synthetic notification.
  // The query is an injected result. Never contact Alipay or follow the URL.
  const provider:CheckoutProvider={...sdk,trade:()=>Promise.resolve(evidence?{state:"paid",trade:evidence}:{state:"waiting"})};
  const ledger=new PrepaidLedger(db,()=>clock);
  try {
    const provision=await app.inject({method:"POST",url:"/v1/customer",
      headers:{authorization:"Bearer "+services[0]!.token},payload:{subject:buyer.subject,action:"provision"}});
    expect(provision.statusCode).toBe(200);
    const decision=await save((await pub.status()).candidate?.revision??0);
    await pub.decide(owner,decision);
    clock=Date.now();
    const reviews=new PrepaidReviews(db,()=>clock,true);
    const review=await reviews.run(buyer,{action:"review",months:1,locale:"zh"});
    const {quote}=review;
    const accepted=await reviews.run(buyer,{action:"confirm",id:quote.id,agreed:true,digest:review.digest});
    const approval={quoteId:quote.id,versionId:quote.versionId,termsVersion:quote.termsVersion,
      proof:accepted.proof!,subject:buyer.subject,admission:"open" as const};
    const open=new RestrictedMembershipOrder(db,provider,approval,()=>clock);
    const closed=new RestrictedMembershipOrder(db,provider,{...approval,admission:"closed"},()=>clock);
    expect(()=>new RestrictedMembershipOrder(db,{...provider,merchant:{...sdk.merchant,mode:"production"}},approval)).toThrow();
    await expect(closed.open(buyer,quote.id)).rejects.toThrow();
    await expect(open.open({...buyer,subject},quote.id)).rejects.toThrow();
    await expect(open.open({...buyer,application:"atlas-ai"},quote.id)).rejects.toThrow();
    await expect(open.open(buyer,randomUUID())).rejects.toThrow();
    await expect(open.recover()).rejects.toThrow();
    for(const change of [{proof:"0".repeat(64)},{versionId:randomUUID()},{termsVersion:"wrong"}]){
      await expect(new RestrictedMembershipOrder(db,provider,{...approval,...change},()=>clock).open(buyer,quote.id)).rejects.toThrow();
    }
    const [one,two]=await Promise.all([open.open(buyer,quote.id),open.open(buyer,quote.id)]);
    expect(two.orderNo).toBe(one.orderNo);
    const restarted=new RestrictedMembershipOrder(db,provider,approval,()=>clock);
    expect((await restarted.open(buyer,quote.id)).orderNo).toBe(one.orderNo);
    const signed=new URL(one.cashier);
    expect(JSON.parse(signed.searchParams.get("biz_content")!)).toMatchObject({total_amount:"20.00",out_trade_no:one.orderNo});
    expect(signed.searchParams.get("sign")).toBeTruthy();
    expect(await closed.recover()).toBe("waiting");
    const changed=new RestrictedMembershipOrder(db,provider,{...approval,subject},()=>clock);
    await expect(changed.open({...buyer,subject},quote.id)).rejects.toThrow();
    const tradeNo="20261228000000001234", paidAt=Math.floor(clock/1000)*1000;
    const fields={app_id:sdk.merchant.appId,seller_id:sdk.merchant.sellerId,out_trade_no:one.orderNo,
      trade_no:tradeNo,total_amount:"20.00",gmt_payment:new Intl.DateTimeFormat("sv-SE",{timeZone:"Asia/Shanghai",
        year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"}).format(paidAt),
      trade_status:"TRADE_SUCCESS"};
    function notice(change:Partial<typeof fields>={}){
      const data={...fields,...change};
      const payload=Object.entries(data).sort(([a],[b])=>a<b?-1:1).map(([k,v])=>k+"="+v).join("&");
      const form=new URLSearchParams({...data,sign_type:"RSA2",sign:sign("RSA-SHA256",Buffer.from(payload),local.privateKey).toString("base64")});
      return parseAlipayForm(form.toString());
    }
    const good=notice();
    await expect(open.notify({...good,total_amount:"20.01"})).rejects.toThrow();
    await expect(open.notify(notice({seller_id:"2088000000000001"}))).rejects.toThrow();
    await expect(open.notify(notice({total_amount:"19.99"}))).rejects.toThrow();
    await expect(open.notify(notice({out_trade_no:"EQST"+"1".repeat(32)}))).rejects.toThrow();
    const trade={merchantConfirmed:false,amountMinor:"2000",orderNo:one.orderNo,tradeNo,paidAt};
    evidence=trade;
    await expect(closed.recover()).rejects.toThrow();
    evidence=undefined;
    await expect(open.notify(good)).rejects.toThrow();
    await expect(restarted.open(buyer,quote.id)).rejects.toThrow();
    await expect(closed.notify(notice({trade_no:tradeNo+"1"}))).rejects.toThrow();
    for(const change of [{tradeNo:tradeNo+"1"},{amountMinor:"4900"},{paidAt:paidAt+1000},{orderNo:"EQST"+"2".repeat(32)}]){
      evidence={...trade,...change};
      await expect(closed.notify(good)).rejects.toThrow();
    }
    const access=()=>ledger.access(buyer,"fixture");
    expect(await access()).toBeNull();
    evidence=trade;
    clock=quote.expiresAt+1000;
    await expect(open.open(buyer,quote.id)).rejects.toThrow();
    const delivered=await Promise.all([closed.notify(good),restarted.recover(),closed.notify(good)]);
    expect(delivered.sort()).toEqual(["already_recorded","already_recorded","recorded"]);
    evidence={...trade,merchantConfirmed:true};
    expect(await closed.recover()).toBe("already_recorded");
    expect((await access())?.entitled).toBe(true);
    expect((await db.query("select id from benefit_terms where subject=$1",[buyer.subject])).rows).toHaveLength(3);
    const posted = {
      statement:{currency:"CNY",status:"posted",sellerId:sdk.merchant.sellerId,orderNo:one.orderNo,tradeNo,
        amountMinor:2000,payoutRef:"disposable-payout",lines:1,processingFee:{minor:12,posting:"withheld"},
        payoutFee:{minor:2,posting:"debited",debitRef:"debit"},payoutMinor:1988},
      credit:{currency:"CNY",status:"cleared",sameCompany:true,payoutRef:"disposable-payout",
        bankRef:"disposable-credit",valueAt:clock,amountMinor:1988},
      feeDebits:[{ref:"debit",minor:2,status:"posted"}],
    } satisfies import("../src/checkout/restricted-membership.js").DepositEvidence;
    expect(await closed.reconcile(posted)).toEqual({grossMinor:2000,withheldMinor:12,bankCreditMinor:1988,separateDebitsMinor:2,netMinor:1986});
    for (const change of [{amountMinor:1986},{payoutRef:"other"},{valueAt:paidAt-1},{bankRef:""}]) {
      await expect(closed.reconcile({...posted,credit:{...posted.credit,...change}})).rejects.toThrow();
    }
    await expect(closed.reconcile({...posted,feeDebits:[]})).rejects.toThrow();
    await expect(closed.reconcile({...posted,statement:{...posted.statement,lines:2}})).rejects.toThrow();
    await expect(closed.reconcile({...posted,statement:{...posted.statement,tradeNo:"00000000000000000000"}})).rejects.toThrow();
    await ledger.cancellation(buyer,quote.id,randomUUID(),{requestedAt:clock,terminatedAt:clock,cause:"customer",returnedMinor:0});
    expect(await closed.recover()).toBe("already_recorded");
    expect(await access()).toBeNull();
    await expect(closed.reconcile(posted)).rejects.toThrow();
  } finally {
    await app.close();
    await db.query("delete from pricing_actions where actor_id='restricted-membership-sandbox'");
    await db.query("delete from benefit_terms where subject=$1",[buyer.subject]);
    for(const table of ["membership_refund_reviews","membership_rewards","membership_funding"])
      await db.query("delete from "+table+" where review_id in (select id from membership_reviews where subject=$1)",[buyer.subject]);
    await db.query("delete from membership_reviews where subject=$1",[buyer.subject]);
  }
});
