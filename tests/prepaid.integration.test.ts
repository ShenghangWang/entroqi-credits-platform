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
import { InstallmentReview } from "../src/referrals/installments.js";
import { WithdrawalRules } from "../src/referrals/withdrawals.js";
import { Payouts } from "../src/referrals/payouts.js";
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
const reviews = new PrepaidReviews(db);
const referral = new ReferralProgram(db,Date.now,true);
const ledger = new PrepaidLedger(db);
const subjects:string[]=[];
afterAll(async()=>{
  vi.unstubAllEnvs();
  for(const subject of subjects) {
    await db.query("delete from membership_commissions where review_id in (select id from membership_reviews where subject=$1)",[subject]);
    await db.query("delete from membership_offsets where review_id in (select id from membership_reviews where subject=$1)",[subject]);
    await db.query("delete from membership_refund_reviews where review_id in (select id from membership_reviews where subject=$1)",[subject]);
    await db.query("delete from membership_rewards where buyer=$1",[subject]);
  }
  for(const subject of subjects) await db.query("delete from membership_reviews where subject=$1",[subject]);
  await db.query("delete from pricing_actions where actor_id=$1",[owner]);
  await db.query("delete from pricing_versions where product_code=$1 and created_by=$2",[membershipDraftKey,owner]);
  await db.query("delete from pricing_products where product_code=$1 and published_price_id is null and not exists (select 1 from pricing_versions where product_code=$1)",[membershipDraftKey]);
  await db.query("delete from benefit_controls where actor=$1",[owner]);
  await db.query("delete from commission_requests where actor=$1",[owner]);
  await db.close();
});
async function save(expectedRevision:number,commissionEnabled=false,at=Date.now()) {
  const draft=new MembershipDrafts(db,()=>at);
  const proposal = {expectedRevision,termsVersion:"terms-v1",validUntil:at+86400000,
    evidenceNote:"Disposable pricing exercise",weights:companyApplications.map(({application})=>({application,weight:1})),
    scenario:scenario({retailPrice:"20.00",monthlyFixedCost:"0"}),
    prepaid:{annual:"19",discountEnabled:true,commissionEnabled},
    comparison:{commissionBps:1500,discountBps:2000,paidMonths:3,termDays:30,usedDays:10}};
  const view=previewMembership(proposal,at);
  expect(view.schedule?.map(r=>r.totalMinor)).toEqual(["2000","22800"]);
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
    // Simultaneous profile and offer reads must never deadlock the account and referral locks.
    for(let turn=0;turn<6;turn++){
      const [profile,quote]=await Promise.all([
        referral.profile(b.subject,true),
        reviews.run(who(b.subject),{action:"review",locale:"en",months:1}),
      ]);
      expect(profile.code).toBe(b.code);
      expect(quote.quote.term.totalMinor).toBe(1600);
    }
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
    expect(await referral.profile(a.subject)).toMatchObject({paidInvitees:0,available:0,discountBps:2000,commissionBps:0});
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
    expect(standard.term.totalMinor).toBe(1600);
    await save(1,true);
    expect((await post({...confirmation,subject:b.subject})).statusCode).toBe(409);
    const paid=await pay(b.subject,12);
    type Receipt = {confirmation:{quote: Offer;proof:string}};
    expect((await restore(b.subject)).json<Receipt>().confirmation.quote).toEqual(paid);
    expect(paid.notice.refund).toContain("first request time");
    const renewal=await pay(b.subject,1);
    await pay(c.subject,1,"excluded");
    expect(paid.term.totalMinor).toBe(22420);
    expect(renewal.term.totalMinor).toBe(2000);
    const child=await member(b.code);
    await pay(child.subject,1);
    expect(await referral.profile(b.subject)).toMatchObject({paidInvitees:1,heldMinor:"240"});
    // C's order pays B alone. A keeps only the original direct monthly entries.
    const summary=await referral.profile(a.subject);
    expect(summary).toMatchObject({available:0,paidInvitees:3,commissionBps:1500,heldMinor:"3663",
      availableMinor:"0",prepaid:{canWithdraw:false,nextStart:null}});
    expect(summary.schedule.map(s=>s.amountMinor)).toEqual(["228",...Array<string>(11).fill("285"),"300"]);
    expect(JSON.stringify(summary)).not.toContain(b.subject);
    await expect(reviews.run(who(a.subject),{action:"review",months:3,locale:"zh"})).rejects.toThrow();
    await expect(referral.claim(a.subject,b.code)).rejects.toThrow();
    const next=await reviews.run(who(a.subject),{action:"review",locale:"zh",months:12});
    expect(next.quote.term.totalMinor).toBe(22800);
    expect(JSON.stringify(next)).not.toContain(paid.id);
    expect(next.quote.firstPurchase).toBe(false);
    const now=Date.now();
    const cancel={requestedAt:now,terminatedAt:now,returnedMinor:0,cause:"customer" as const};
    const id=randomUUID();
    const result=await ledger.cancellation(who(b.subject),paid.id,id,cancel);
    expect(result.dueMinor).toBe(22420);
    const partial = {...cancel,returnedMinor:2000};
    const partialId = randomUUID();
    const again = new PrepaidLedger(db,()=>now+86400000);
    expect((await again.cancellation(who(b.subject),paid.id,partialId,partial)).dueMinor).toBe(20420);
    await expect(again.cancellation(who(b.subject),paid.id,randomUUID(),cancel)).rejects.toThrow("Reconcile");
    await expect(again.cancellation(who(b.subject),paid.id,randomUUID(),{...partial,requestedAt:now+1}))
      .rejects.toThrow("Reconcile");
    await expect(again.cancellation(who(b.subject),paid.id,randomUUID(),{...partial,terminatedAt:now+1}))
      .rejects.toThrow("Reconcile");
    await expect(again.cancellation(who(b.subject),paid.id,partialId,cancel)).rejects.toThrow("already recorded");
    const finalReview = {...cancel,returnedMinor:22420};
    expect((await again.cancellation(who(b.subject),paid.id,randomUUID(),finalReview)).dueMinor).toBe(0);
    expect((await again.cancellation(who(b.subject),paid.id,partialId,partial)).dueMinor).toBe(20420);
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
    expect(await referral.profile(a.subject)).toMatchObject({available:0,paidInvitees:3,heldMinor:"300"});
    const when=renewal.term.end+1;
    const rules=new WithdrawalRules(db),payout=new Payouts(db,()=>when);
    const sw=(allowed:boolean,revision:number,code?:string)=>rules.change(owner,{
      allowed,revision,...(code?{code}:{}),confirmed:true,reason:"Review in isolation"
    });
    const release={id:renewal.id,month:1,amountMinor:"300",reference:"fixture-reviewed",confirmed:true as const};
    await expect(new InstallmentReview(db).approve(owner,release)).rejects.toThrow();
    const reviewer=new InstallmentReview(db,()=>when);
    expect((await reviewer.list()).rows.length).toBeGreaterThan(0);
    await reviewer.approve(owner,release);
    await expect(reviewer.approve(owner,release)).rejects.toThrow();
    const currentProgram=new ReferralProgram(db,()=>when,true,true);
    const profile=()=>currentProgram.profile(a.subject);
    expect(await profile()).toMatchObject({availableMinor:"300",prepaid:{canWithdraw:false}});
    await expect(payout.request(a.subject,randomUUID())).rejects.toThrow();
    vi.stubEnv("CREDITS_MEMBER_COMMISSION_REVIEW","");
    await expect(sw(true,0)).rejects.toThrow();
    vi.stubEnv("CREDITS_MEMBER_COMMISSION_REVIEW","fixture-approved");
    await sw(false,0,a.code);
    await sw(true,0);
    await expect(sw(false,0)).rejects.toThrow();
    await expect(payout.request(a.subject,randomUUID())).rejects.toThrow();
    await sw(false,1);
    await sw(true,2);
    expect((await rules.list(a.code)).rows[0]).toMatchObject({allowed:false});
    await sw(true,1,a.code);
    expect(await profile()).toMatchObject({prepaid:{canWithdraw:true}});
    const id1=randomUUID();
    await payout.request(a.subject,id1);
    const payeeId=(await db.query<{id:string}>("select cast(payee_id as char) id from commission_requests where id=$1",[id1])).rows[0]!.id;
    // The staff read must observe the same service month as the release and request.
    const pending=async(program:ReferralProgram)=>(await program.settings()).requests.find(r=>r.id===id1);
    expect(await pending(referral)).toMatchObject({canSettle:false});
    expect(await pending(currentProgram)).toMatchObject({canSettle:true});
    const evidence={id:id1,payeeId,amountMinor:"300",reference:"test-cash-out",confirmed:true};
    await sw(false,2,a.code);
    expect(await pending(currentProgram)).toMatchObject({canSettle:false});
    await expect(payout.clear(owner,evidence)).rejects.toThrow();
    await sw(true,3,a.code);
    expect(await pending(currentProgram)).toMatchObject({canSettle:true});
    await sw(false,3);
    expect(await pending(currentProgram)).toMatchObject({canSettle:false});
    await expect(payout.clear(owner,evidence)).rejects.toThrow();
    await rules.cancel(owner,{id:id1,confirmed:true,reason:"No external transfer"});
    expect(await profile()).toMatchObject({availableMinor:"300",prepaid:{canWithdraw:false}});

    // Off disables cash only. A second attempt cannot promise a reserved balance.
    await save(2,true,when);
    const later=new PrepaidReviews(db,()=>when);
    const apply={action:"review" as const,months:1 as const,locale:"zh" as const,useCommission:true as const};
    const active=who(a.subject);
    const renewed=await later.run(who(b.subject),{action:"review",months:1,locale:"zh"});
    expect(renewed.quote).toMatchObject({firstPurchase:false,externalMinor:2000});
    const use=await later.run(active,apply);
    expect(use.quote).toMatchObject({spendableMinor:300,offsetMinor:300,externalMinor:1700});
    const spendId=use.quote.id;
    await later.run(active,{...confirmation,id:spendId,digest:use.digest});
    await expect(later.run(active,apply)).rejects.toThrow();
    expect(await profile()).toMatchObject({availableMinor:"0"});
    const spendLedger=new PrepaidLedger(db,()=>when);
    const spent={id:spendId,paidAt:when,amountMinor:1700,currency:"CNY" as const,reference:randomUUID(),conflictReview:"clear" as const};
    await expect(spendLedger.record(active,{...spent,amountMinor:2000})).rejects.toThrow();
    await spendLedger.record(active,spent);
    const full={requestedAt:when,terminatedAt:when,cause:"provider" as const,returnedMinor:0};
    await expect(spendLedger.cancellation(active,spendId,id,full)).rejects.toThrow();
    expect(await spendLedger.cancellation(active,spendId,randomUUID(),full)).toMatchObject({
      targetMinor:2000,externalTargetMinor:1700,dueMinor:1700,restoreOffsetMinor:300});
    await expect(spendLedger.cancellation(active,spendId,randomUUID(),{...full,returnedMinor:2000})).rejects.toThrow();
    expect(await spendLedger.cancellation(active,spendId,randomUUID(),{...full,returnedMinor:1700})).toMatchObject({dueMinor:0});
    expect(await profile()).toMatchObject({availableMinor:"300",prepaid:{canWithdraw:false}});
    // A stopped term with money still due must display the same freeze in
    // the queue and customer balance as the staff approval enforces.
    const order=renewed.quote.id, buyer=who(b.subject);
    await later.run(buyer,{...confirmation,id:order,digest:renewed.digest});
    await spendLedger.record(buyer,{...spent,id:order,amountMinor:2000,reference:randomUUID()});
    const {start,end}=renewed.quote.term;
    const half=(start+end)/2;
    const exit={requestedAt:half,terminatedAt:half,cause:"provider" as const,returnedMinor:0};
    const returns=new PrepaidLedger(db,()=>end+1);
    const awards=new InstallmentReview(db,()=>end+1);
    const award={...release,id:order,amountMinor:"150",reference:"half-review"};
    const status=async()=> (await awards.list()).rows.find(r=>r.id===order);
    expect(await returns.cancellation(buyer,order,randomUUID(),exit)).toMatchObject({dueMinor:1000});
    expect(await status()).toMatchObject({amountMinor:"150",frozen:1});
    expect(await profile()).toMatchObject({refundMinor:"150",availableMinor:"300"});
    await expect(awards.approve(owner,award)).rejects.toThrow();
    expect(await returns.cancellation(buyer,order,randomUUID(),{...exit,returnedMinor:1000})).toMatchObject({dueMinor:0});
    expect(await status()).toMatchObject({frozen:0});
    await awards.approve(owner,award);
    expect(await new ReferralProgram(db,()=>end+1,true,true).profile(a.subject)).toMatchObject({refundMinor:"0",availableMinor:"450"});
    expect((await db.query("select id from commercial_quotes where subject=$1",[b.subject])).rows).toHaveLength(0);
  } finally { await app.close(); }
});
