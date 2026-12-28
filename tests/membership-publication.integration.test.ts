import { afterAll, expect, it, vi } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { loadEnv } from "../src/config/env.js";
import { createDatabase } from "../src/db/pool.js";
import { buildPrivateApp, type ServiceCredential } from "../src/private-api.js";
import { COMPANY_ISSUER, companyApplications } from "../src/company/registry.js";
import { MembershipDrafts, membershipDraftKey, previewMembership } from "../src/pricing/membership-drafts.js";
import { MembershipPublication, publicationKey } from "../src/pricing/membership-publication.js";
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
  for (const table of ["membership_refund_reviews","membership_rewards","membership_funding"])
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
    prepaid:{quarterly:"19",halfYear:"18",annual,discountEnabled:true,commissionEnabled},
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
    const costly=await save(0,"60");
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
    const hold={action:"reserve" as const,id:randomUUID(),resource:"ai" as const,units:1};
    await expect(meter(db,buyer,hold)).rejects.toThrow("No funded access");
    const attempts=await Promise.all([ledger.record(buyer,event),ledger.record(buyer,event)]);
    expect(attempts.map(r=>r.replay).sort()).toEqual([false,true]);
    expect(await pub.receipts(1)).toMatchObject({total:1,rows:[{id:event.id,amountMinor:"20400",months:"12",cancelledAt:null}]});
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
    const now=Date.now();
    await ledger.cancellation(buyer,event.id,randomUUID(),{requestedAt:now,terminatedAt:now,cause:"customer",returnedMinor:0});
    await expect(meter(db,buyer,{...hold,id:randomUUID()})).rejects.toThrow();
    await ledger.record(buyer,event);
    for (const app of apps) expect((await balance(db,subject,app,now)).active).toBe(false);
    expect(await pub.receipts(1)).toMatchObject({total:1,rows:[{id:event.id,refundReview:1}]});
    const audit=await listAudit(db,apps,1,50,owner,true);
    expect(audit.rows.filter(r=>r.action==="pricing.membership_published")).toHaveLength(3);
    expect(audit.rows.filter(r=>r.action==="pricing.membership_withdrawn")).toHaveLength(2);
    expect((await listAudit(db,apps.slice(1),1,50,owner,true)).total).toBe(0);
    expect((await listAudit(db,apps,1,50,owner,false)).total).toBe(0);
  } finally {
    await app.close();
  }
});
