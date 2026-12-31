import { registrationReader } from './back-office/registrations.js';
import {companyOwnerIdentity, type OwnerIdentity} from './back-office/company-owner.js';
import Fastify from 'fastify';
import type { Database } from './db/pool.js';
import { createOperatorSource } from './back-office/operator-source.js';
import { configuredStaffTotp } from './back-office/staff-totp.js';
import { registerBackOfficeRoutes } from './back-office/routes.js';

/** Narrow HTTPS staff upstream. No application, checkout or bearer routes. */
function configuredIdentity() {
  const origin=process.env.CREDITS_STAFF_COMPANY_ORIGIN;
  const email=process.env.CREDITS_STAFF_CREATOR_EMAIL;
  if(!origin&&!email)return;
  return companyOwnerIdentity(origin??'',email??'');
}

export async function buildStaffApp(db: Database, file: string, identity:OwnerIdentity|undefined=configuredIdentity()) {
  if (!file || !process.env.CREDITS_CONSOLE_DIRECTORY || !process.env.CREDITS_CONSOLE_ORIGINS ||
      process.env.CREDITS_SERVICE_CREDENTIALS || process.env.CREDITS_PLATFORM_OPERATORS ||
      process.env.CREDITS_PRICING_OPERATORS || process.env.CREDITS_AGENT_WORKFLOWS_ENABLED === 'true') {
    throw new Error('Use an isolated staff environment without application or bearer credentials');
  }
  const directoryToken = process.env.CREDITS_STAFF_DIRECTORY_TOKEN;
  const read = registrationReader(process.env.CREDITS_STAFF_DIRECTORY_ORIGIN, directoryToken);
  const source = createOperatorSource([], file, directoryToken ? [directoryToken] : []);
  const totp = await configuredStaffTotp(source,identity);
  if (!totp || !totp.enrollmentOrigin || !totp.creatorId) throw new Error('Staff sign-in requires managed MFA and a designated creator');
  const allowed = new Set([totp.enrollmentOrigin, totp.invitationOrigin].filter(Boolean));
  if (process.env.CREDITS_CONSOLE_ORIGINS.split(',').some(origin => !allowed.has(origin))) {
    throw new Error('Unexpected staff origin');
  }
  const app = Fastify({ logger:false, bodyLimit:4096, requestTimeout:10_000, ajv:{customOptions:{removeAdditional:false}} });
  app.get('/health/db', async (_request, reply) => {
    try {
      await db.query('select 1');
      await source.readDocument();
      return {status:'ok'};
    } catch {
      return reply.code(503).send({error:'staff_unavailable'});
    }
  });
  await registerBackOfficeRoutes(app, db, source, totp, process.env.CREDITS_STAFF_REWARDS_ENABLED === 'true', read,
    { publication: process.env.CREDITS_STAFF_MEMBERSHIP_PUBLICATION === 'true', historyOnly: true });
  return app;
}
