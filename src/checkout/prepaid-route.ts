import { timingSafeEqual, createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { COMPANY_ISSUER } from "../company/registry.js";
import type { Database } from "../db/pool.js";
import { DomainError } from "../domain/errors.js";
import type { ServiceCredential } from "../private-api.js";
import { PrepaidReviews, refundReasons, type Consent, type ReviewChoice, type RefundRequest } from "./prepaid-reviews.js";

export function registerPrepaidReview(app: FastifyInstance, db: Database, clients: (ServiceCredential & {hash:Buffer})[], published=false) {
  const service = new PrepaidReviews(db,Date.now,published);
  type Action = ReviewChoice | Consent | {action:"last_confirmation"} | {action:"orders";page:number} | RefundRequest;
  app.post<{Body: Action & {subject:string}}>("/v1/membership-review", async (request, reply) => {
    reply.header("cache-control", "no-store");
    const auth = request.headers.authorization;
    if (!auth || !/^Bearer [A-Za-z0-9_-]{43,128}$/.test(auth)) return reply.code(401).send({error:"unauthorized"});
    const hash = createHash("sha256").update(auth.slice(7)).digest();
    const caller = clients.find(row => timingSafeEqual(hash,row.hash));
    if (!caller) return reply.code(401).send({error:"unauthorized"});
    if (caller.identityMode !== "company" || caller.issuer !== COMPANY_ISSUER || caller.application !== "simulation" ||
        !caller.permissions.includes("bundles") || !caller.permissions.includes("commercial"))
      return reply.code(403).send({error:"forbidden"});
    const body = request.body;
    const keys = body && Object.keys(body).sort().join(",");
    if (!body || typeof body.subject !== "string" || !/^[A-Za-z0-9_-]{1,191}$/.test(body.subject) ||
        !(body.action === "last_confirmation" && keys === "action,subject" ||
          body.action === "orders" && keys === "action,page,subject" && Number.isSafeInteger(body.page) ||
          body.action === "request_refund" && keys === "action,confirmed,id,reason,subject" &&
          body.confirmed===true && refundReasons.includes(body.reason) && typeof body.id==="string" &&
          /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(body.id) ||
          body.action === "review" && (keys === "action,locale,months,subject" || keys==="action,locale,months,subject,useCommission" && body.useCommission===true) ||
          body.action === "confirm" && keys === "action,agreed,digest,id,subject" &&
          typeof body.id === "string" && /^[a-f0-9-]{36}$/.test(body.id) &&
          typeof body.digest === "string" && /^[a-f0-9]{64}$/.test(body.digest)))
      return reply.code(400).send({error:"invalid_review"});
    try {
      const who = {issuer: caller.issuer, application: caller.application, subject: body.subject};
      if (body.action === "orders") return {subject:body.subject,...await service.orders(who,body.page)};
      if (body.action === "request_refund") return {subject:body.subject,...await service.requestRefund(who,body)};
      if (body.action === "last_confirmation")
        return {subject:body.subject, confirmation:await service.lastConfirmation(who)};
      const result = await service.run(who, body);
      return { subject:body.subject, ...result };
    } catch (error) {
      if (error instanceof DomainError) return reply.code(error.code === "forbidden" ? 403 :
        error.code === "conflict" ? 409 : 400).send({error:error.code});
      return reply.code(503).send({error:"unavailable"});
    }
  });
}
