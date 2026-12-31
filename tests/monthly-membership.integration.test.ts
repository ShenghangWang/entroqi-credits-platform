import { afterAll, expect, it } from "vitest";
import { randomBytes, randomUUID } from "node:crypto";
import { loadEnv } from "../src/config/env.js";
import { createDatabase } from "../src/db/pool.js";
import { buildPrivateApp, type ServiceCredential } from "../src/private-api.js";
import { COMPANY_ISSUER, companyApplications } from "../src/company/registry.js";
import { canDraftMembership, type PlatformOperator } from "../src/back-office/operators.js";
import { listAudit } from "../src/back-office/audit-trail.js";
import { PricingCatalog } from "../src/pricing/catalog.js";
import { membershipDraftKey, type MembershipProposal, type SaveMembershipDraft } from "../src/pricing/membership-drafts.js";
import { scenario } from "./pricing-fixtures.js";

const env = loadEnv();
if (!/(?:^|_)tests?(?:_|$)/.test(env.mysql.database)) throw new Error("Disposable test database required");
const db = createDatabase(env);
const token = () => randomBytes(32).toString("base64url");
const apps = companyApplications.map(r => r.application);
const services: ServiceCredential[] = apps.map(application => ({
  token: token(), application, issuer: COMPANY_ISSUER, identityMode: "company",
  onboarding: "self_service", permissions: ["catalog", "provision", "balance", "unlink", "commercial"],
}));
const operator = (extra: Partial<PlatformOperator> = {}): PlatformOperator => ({
  id: randomUUID(), token: token(), applications: apps, pricingPermissions: ["read", "write", "publish"], ...extra,
});
const owner = operator(), partner = operator();
const restricted = [operator({role: "admin"}), operator({applications: apps.slice(1)}),
  operator({role: "admin", readOnlyReviewer: true, pricingPermissions: ["read"]})];
const origin = "http://127.0.0.1:3100", base = "/api/v1/platform/pricing/membership";
afterAll(async () => {
  for (const { id } of [owner, partner]) {
    await db.query("delete from pricing_actions where actor_id=$1", [id]);
    await db.query("delete from pricing_versions where product_code=$1 and created_by=$2", [membershipDraftKey, id]);
  }
  await db.query("delete from pricing_products where product_code=$1 and published_price_id is null and not exists (select 1 from pricing_versions where product_code=$1)", [membershipDraftKey]);
  await db.close();
});

it("isolates owner reviews, prevents stale writes and keeps concurrent revisions outside customer pricing", async () => {
  const app = await buildPrivateApp(db, services, [], [owner, partner, ...restricted]);
  const login = async (op: PlatformOperator) => {
    const r = await app.inject({ method: "POST", url: "/api/v1/auth/login", headers: {origin},
      payload: {username: op.id, password: op.token} });
    expect(r.statusCode).toBe(200);
    return {origin, cookie: String(r.headers["set-cookie"]).split(";")[0]!};
  };
  const proposal: MembershipProposal = {
    expectedRevision: 0, validUntil: Date.now() + 86400000, termsVersion: "fixture-1", evidenceNote: "Illustrative costs for review",
    scenario: scenario(), weights: apps.map(application => ({application, weight: 1})),
    comparison: {commissionBps: 2500, discountBps: 1000, paidMonths: 4, termDays: 28, usedDays: 7},
  };
  const post = (headers: Record<string,string>, path: string, payload: object) =>
    app.inject({headers, method: "POST", url: base + path, payload});
  try {
    expect((await app.inject({url: base})).statusCode).toBe(401);
    for (const op of restricted) {
      expect(canDraftMembership(op)).toBe(false);
      if (op.readOnlyReviewer) {
        // Reviewer login requires a real authenticator, even in a fixture without TOTP.
        expect((await app.inject({method:"POST", url:"/api/v1/auth/login", headers:{origin},
          payload:{username:op.id, password:op.token}})).statusCode).toBe(401);
        continue;
      }
      const headers = await login(op);
      const restrictedProducts = await app.inject({headers, url: '/api/v1/platform/pricing/products'});
      expect([200,403]).toContain(restrictedProducts.statusCode);
      expect(restrictedProducts.json<{data?:{membershipEditor?:unknown}}>().data?.membershipEditor).toBeUndefined();
      expect((await app.inject({headers, url: base})).statusCode).toBe(403);
      expect((await post(headers, "/preview", proposal)).statusCode).toBe(403);
      expect((await post(headers, "/versions", {})).statusCode).toBe(403);
      expect((await post(headers, "/publication", {})).statusCode).toBe(403);
      expect((await app.inject({headers,url:base+"/publication"})).statusCode).toBe(403);
      expect((await app.inject({headers,url:base+"/receipts"})).statusCode).toBe(403);
      expect((await app.inject({headers,url:base+"/summary"})).statusCode).toBe(403);
      expect((await post(headers,"/receipts/search",{page:1})).statusCode).toBe(403);
    }
    const a = await login(owner), b = await login(partner);
    for (const headers of [a,b]) {
      expect((await post(headers, "/publication", {})).statusCode).toBe(403);
      expect((await app.inject({headers,url:base+"/publication"})).json()).toMatchObject({data:{canPublish:false}});
      const products = await app.inject({headers, url: '/api/v1/platform/pricing/products'});
      expect(products.json<{data:{membershipEditor:unknown}}>().data.membershipEditor).toEqual({
        defaultView: "membership", monthly: "20.00",
        prepaid: {quarterly:"19.00", halfYear:"18.00", annual:"17.00", discountEnabled:true, commissionEnabled:false},
        discountBps:2500, commissionBps:2500, commissionBasis:"first_paid_month",
        personalEligibilityDefault:false, settlementReview:"manual", renewal:"manual", draftOnly:true,
      });
    }
    expect((await post({...a, origin:"https://another.invalid"}, "/preview", proposal)).statusCode).toBe(403);
    for (const headers of [a,b]) {
      expect((await app.inject({headers,url:base+"/summary"})).statusCode).toBe(200);
      expect((await post(headers,"/receipts/search",{page:1,state:"active"})).statusCode).toBe(200);
      for (const bad of [{page:0},{page:1,search:"partial"},{page:1,state:"unknown"}])
        expect((await post(headers,"/receipts/search",bad)).statusCode).toBe(400);
      expect((await post({...headers,origin:"https://other.invalid"},"/receipts/search",{page:1})).statusCode).toBe(403);
    }
    const review = async (input: MembershipProposal): Promise<SaveMembershipDraft> => {
      const r = await post(a, "/preview", input);
      expect(r.statusCode).toBe(200);
      const { proposal, fingerprint } = r.json<{data:SaveMembershipDraft}>().data;
      return {proposal, fingerprint, idempotencyKey: randomUUID()};
    };
    const first = await review(proposal);
    expect((await post(a, "/versions", {...first, proposal:{...first.proposal, termsVersion:"other"}})).statusCode).toBe(409);
    expect((await post(a, "/versions", {...first, published:true})).statusCode).toBe(400);
    const [saved, retry] = await Promise.all([post(a, "/versions", first), post(a, "/versions", first)]);
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toEqual(retry.json());
    expect(saved.json()).toMatchObject({data:{published:false,revision:1}});
    expect((await post(b, "/versions", first)).statusCode).toBe(409);
    const next = await review({...proposal, expectedRevision:1, scenario:scenario({retailPrice:"77.50"})});
    expect((await post(a, "/versions", {...next, idempotencyKey:first.idempotencyKey})).statusCode).toBe(409);
    const writes = await Promise.all([post(a, "/versions", next), post(b, "/versions", next)]);
    expect(writes.map(r => r.statusCode).sort()).toEqual([200,409]);
    const rows = (await app.inject({headers: b, url:base})).json<{data:{revision:number;versionId:string}[]}>().data;
    expect(rows.map(row => row.revision)).toEqual([2,1]);
    const recorded = await listAudit(db, apps, 1, 100, undefined, true);
    const edit = recorded.rows.find(row => row.action === "pricing.membership_draft_saved" && row.beforeDetails != null);
    expect(edit).toMatchObject({action:"pricing.membership_draft_saved",
      beforeDetails:{price:"79.00"}, afterDetails:{price:"77.50", membership:true}});
    for (const scopes of [apps, apps.slice(1)]) {
      const audit = await listAudit(db, scopes, 1, 100, undefined, scopes.length !== apps.length);
      expect(audit.rows.some(row => row.action === "pricing.membership_draft_saved")).toBe(false);
    }
    await expect(new PricingCatalog(db).publish(owner.id, randomUUID(), membershipDraftKey,
      rows[0]!.versionId, null, "Try unsupported publish")).rejects.toThrow(/Invalid publication/);
    expect((await db.query("select published_price_id from pricing_products where product_code=$1", [membershipDraftKey])).rows)
      .toEqual([{published_price_id:null}]);
  } finally {
    await app.close();
  }
});
