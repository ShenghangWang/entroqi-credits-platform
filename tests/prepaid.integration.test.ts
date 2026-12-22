import { afterAll, expect, it, vi } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { loadEnv } from "../src/config/env.js";
import { createDatabase } from "../src/db/pool.js";
import { buildPrivateApp, type ServiceCredential } from "../src/private-api.js";
import { COMPANY_ISSUER, companyApplications } from "../src/company/registry.js";
import { MembershipDrafts, membershipDraftKey, previewMembership } from "../src/pricing/membership-drafts.js";
import { closeCustomer } from "../src/customer/close-customer.js";
import { ReferralProgram } from "../src/referrals/program.js";
import { PrepaidReviews, type Offer } from "../src/checkout/prepaid-reviews.js";
import { PrepaidLedger } from "../src/checkout/prepaid-ledger.js";
import { scenario } from "./pricing-fixtures.js";

const env = loadEnv();
if (!/(?:^|_)tests?(?:_|$)/.test(env.mysql.database)) throw new Error("Disposable test database required");
const db = createDatabase(env);
const owner = randomUUID();
const who = (subject:string) => ({subject,issuer:COMPANY_ISSUER,application:"simulation"});
const services: ServiceCredential[] = companyApplications.map(({application}) => ({
  issuer:COMPANY_ISSUER,application,token:randomBytes(32).toString("base64url"),identityMode:"company",
  onboarding:"self_service",permissions:["commercial","bundles","provision"],
}));
const draft = new MembershipDrafts(db);
const reviews = new PrepaidReviews(db);
const referral = new ReferralProgram(db,Date.now,true);
const ledger = new PrepaidLedger(db);
const subjects:string[]=[];
afterAll(async()=>{
  vi.unstubAllEnvs();
  for(const subject of subjects) {
    await db.query("delete from membership_refund_reviews where review_id in (select id from membership_reviews where subject=$1)",[subject]);
    await db.query("delete from membership_rewards where buyer=$1",[subject]);
  }
  for(const subject of subjects) await db.query("delete from membership_reviews where subject=$1",[subject]);
  await db.query("delete from pricing_actions where actor_id=$1",[owner]);
  await db.query("delete from pricing_versions where product_code=$1 and created_by=$2",[membershipDraftKey,owner]);
  await db.query("delete from pricing_products where product_code=$1 and published_price_id is null and not exists (select 1 from pricing_versions where product_code=$1)",[membershipDraftKey]);
  await db.close();
});
async function save(expectedRevision:number,commissionEnabled=false) {
  const proposal = {expectedRevision,termsVersion:"terms-v1",validUntil:Date.now()+86400000,
    evidenceNote:"Disposable pricing exercise",weights:companyApplications.map(({application})=>({application,weight:1})),
    scenario:scenario({retailPrice:"20.00",monthlyFixedCost:"0"}),
    prepaid:{quarterly:"19",halfYear:"18",annual:"17",discountEnabled:true,commissionEnabled},
    comparison:{commissionBps:2500,discountBps:2500,paidMonths:3,termDays:30,usedDays:10}};
  const view=previewMembership(proposal,Date.now());
  expect(view.schedule?.map(r=>r.totalMinor)).toEqual(["2000","5700","10800","20400"]);
  return draft.save(owner,{proposal,fingerprint:view.fingerprint,idempotencyKey:randomUUID()});
}

it("requires reviewed, versioned consent and a qualifying direct first payment in isolation",async()=>{
  const endpoint="/v1/membership-review";
  const disabled=await buildPrivateApp(db,services);
  expect((await disabled.inject({url:endpoint,method:"POST",payload:{}})).statusCode).toBe(404);
  await disabled.close();
  vi.stubEnv("CREDITS_MEMBERSHIP_REHEARSAL","1");
  vi.stubEnv("CREDITS_MEMBER_COMMISSION_REVIEW","fixture-approved");
  const app=await buildPrivateApp(db,services);
  try {
    const post=(payload:object,i=0,url=endpoint)=>app.inject({method:"POST",url,payload,
      headers:{authorization:"Bearer "+services[i]!.token}});
    const member=async(source:string|null=null)=>{
      const subject=randomUUID(),code=randomBytes(8).toString("hex").toUpperCase();
      subjects.push(subject);
      await referral.register({subject,code,source,joinedAt:Date.now()});
      expect((await post({action:"provision",subject},0,"/v1/customer")).statusCode).toBe(200);
      return {subject,code};
    };
    const a=await member(),b=await member(a.code),c=await member(a.code),d=await member(a.code);
    const select={subject:b.subject,action:"review",locale:"zh",months:12};
    expect((await post(select,1)).statusCode).toBe(403);
    expect((await post({...select,amountMinor:1})).statusCode).toBe(400);
    expect((await post(select)).statusCode).toBe(409);
    await save(0);
    const first=await post(select);
    expect(first.statusCode,first.body).toBe(200);
    const view=first.json<{quote:Offer;digest:string}>();
    const restore = (subject: string) => post({subject,action:"last_confirmation"});
    expect((await restore(b.subject)).json()).toEqual({subject:b.subject,confirmation:null});
    expect((await post({subject:b.subject,action:"last_confirmation",id:view.quote.id})).statusCode).toBe(400);
    const confirmation={action:"confirm" as const,id:view.quote.id,digest:view.digest,agreed:true as const};
    expect((await post({...confirmation,subject:b.subject,agreed:false})).statusCode).toBe(400);
    expect((await post({...confirmation,subject:a.subject})).statusCode).toBe(409);
    expect((await post({...confirmation,subject:b.subject,digest:"0".repeat(64)})).statusCode).toBe(409);
    await expect(new PrepaidReviews(db,()=>view.quote.expiresAt).run(who(b.subject),confirmation)).rejects.toThrow();
    const pay=async(subject:string,months:1|12,conflictReview:"clear"|"excluded"="clear")=>{
      const identity=who(subject);
      const quote=await reviews.run(identity,{action:"review",locale:"en",months});
      const input={...confirmation,id:quote.quote.id,digest:quote.digest};
      const accepted=await Promise.all([reviews.run(identity,input),reviews.run(identity,input)]);
      expect(accepted[0]).toEqual(accepted[1]);
      expect(accepted[0].proof).toHaveLength(64);
      const event={id:input.id,reference:randomUUID(),currency:"CNY" as const,paidAt:Date.now(),amountMinor:quote.quote.term.totalMinor,conflictReview};
      await expect(ledger.record(identity,{...event,amountMinor:event.amountMinor+1})).rejects.toThrow();
      const result=await Promise.all([ledger.record(identity,event),ledger.record(identity,event)]);
      expect(result.map(r=>r.replay).sort()).toEqual([false,true]);
      return quote.quote;
    };
    expect(await referral.profile(a.subject)).toMatchObject({paidInvitees:0,available:0,discountBps:2500,commissionBps:0});
    const access=(subject:string,app:number,action="status")=>post({action,version:"test",subject},app,"/v1/commercial");
    expect((await access(a.subject,0)).json<{entitled:boolean}>().entitled).toBe(false);
    const prepaid=await pay(a.subject,12);
    for (const i of [0,1,2]) {
      const status=(await access(a.subject,i)).json<Record<string,unknown>>();
      expect(status).toMatchObject({application:services[i]!.application,entitled:true,basis:"paid",
        grant:{grantId:prepaid.id,periodEnd:prepaid.term.lines[0]!.end}});
      const features=(await access(a.subject,i,"features")).json<{features:string[]}>().features;
      expect(features).toContain(i?"research-download":"scenario-comparison-zip");
      expect(features).not.toContain(i?"scenario-comparison-zip":"research-download");
    }
    expect(await new PrepaidLedger(db,()=>prepaid.term.end).access(who(a.subject),"test")).toBeNull();
    await expect(closeCustomer(db,COMPANY_ISSUER,a.subject,true,true))
      .rejects.toThrow("outstanding membership");
    await db.query("update referral_members set personal_revision=1,personal_clearance=$1 where subject=$2",["fixture-approved",a.subject]);
    const standard=await pay(d.subject,1);
    expect(standard.term.totalMinor).toBe(2000);
    await save(1,true);
    expect((await post({...confirmation,subject:b.subject})).statusCode).toBe(409);
    const paid=await pay(b.subject,12);
    type Receipt = {confirmation:{quote: Offer;proof:string}};
    expect((await restore(b.subject)).json<Receipt>().confirmation.quote).toEqual(paid);
    expect(paid.notice.refund).toContain("first request time");
    const renewal=await pay(b.subject,1);
    await pay(c.subject,1,"excluded");
    const awards=(await db.query<{held:string;starts_ms:number}>(`select decision->>'$.heldMinor' held,starts_ms
      from membership_rewards where payee=$1 order by starts_ms`,[a.subject])).rows;
    expect(awards.map(r=>Number(r.held))).toEqual([0,425]);
    expect(Number(awards[0]!.starts_ms)).toBe(prepaid.term.end);
    const summary=await referral.profile(a.subject);
    expect(summary).toMatchObject({available:2,paidInvitees:2,commissionBps:2500,heldMinor:"425",availableMinor:"0",
      prepaid:{nextStart:prepaid.term.end}});
    expect(JSON.stringify(summary)).not.toContain(b.subject);
    const next=await reviews.run(who(a.subject),{action:"review",locale:"zh",months:12});
    expect(next.quote.term.totalMinor).toBe(19550);
    expect(JSON.stringify(next)).not.toContain(paid.id);
    expect(next.quote.firstPurchase).toBe(false);
    const now=Date.now();
    const cancel={requestedAt:now,terminatedAt:now,returnedMinor:0,cause:"customer" as const};
    const id=randomUUID();
    const result=await ledger.cancellation(who(b.subject),paid.id,id,cancel);
    expect(result.dueMinor).toBe(20400);
    const partial = {...cancel,returnedMinor:2000};
    const partialId = randomUUID();
    const again = new PrepaidLedger(db,()=>now+86400000);
    expect((await again.cancellation(who(b.subject),paid.id,partialId,partial)).dueMinor).toBe(18400);
    await expect(again.cancellation(who(b.subject),paid.id,randomUUID(),cancel)).rejects.toThrow("Reconcile");
    await expect(again.cancellation(who(b.subject),paid.id,randomUUID(),{...partial,requestedAt:now+1}))
      .rejects.toThrow("Reconcile");
    await expect(again.cancellation(who(b.subject),paid.id,randomUUID(),{...partial,terminatedAt:now+1}))
      .rejects.toThrow("Reconcile");
    await expect(again.cancellation(who(b.subject),paid.id,partialId,cancel)).rejects.toThrow("already recorded");
    const finalReview = {...cancel,returnedMinor:20400};
    expect((await again.cancellation(who(b.subject),paid.id,randomUUID(),finalReview)).dueMinor).toBe(0);
    expect((await again.cancellation(who(b.subject),paid.id,partialId,partial)).dueMinor).toBe(18400);
    expect((await db.query("select id from membership_refund_reviews where review_id=$1",[paid.id])).rows).toHaveLength(3);
    const restored = (await restore(b.subject)).json<Receipt>().confirmation;
    expect(restored.quote).toEqual(renewal);
    expect(restored.proof).toHaveLength(64);
    expect((await restore(a.subject)).json<Receipt>().confirmation.quote.id).toBe(prepaid.id);
    expect(await new PrepaidReviews(db,()=>renewal.expiresAt+1).lastConfirmation(who(b.subject))).toEqual(restored);
    for (const i of [0,1,2]) {
      const response=await access(b.subject,i);
      if (response.statusCode===200) expect(response.json<{entitled:boolean}>().entitled).toBe(false);
      else expect(response.statusCode).toBe(403);
    }
    expect(await ledger.cancellation(who(b.subject),paid.id,id,cancel)).toEqual(result);
    await expect(reviews.run(who(a.subject),{...confirmation,id:next.quote.id,digest:next.digest})).rejects.toThrow();
    expect((await pay(a.subject,12)).term.totalMinor).toBe(19975);
    expect(await referral.profile(a.subject)).toMatchObject({available:0,paidInvitees:1,heldMinor:"0"});
    expect((await db.query("select id from commercial_quotes where subject=$1",[b.subject])).rows).toHaveLength(0);
  } finally { await app.close(); }
});
