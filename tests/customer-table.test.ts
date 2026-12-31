import { expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdtemp, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initializeStaffCredentials } from '../src/back-office/credential-maintenance.js';
import { registrationReader, registrationFilter } from '../src/back-office/registrations.js';
import { stageStaffTotp } from '../src/back-office/staff-totp.js';
import { buildStaffApp } from '../src/staff-app.js';
import { COMPANY_ISSUER, companyApplications } from '../src/company/registry.js';
import type { Database } from '../src/db/pool.js';
import type { PlatformOperator } from '../src/back-office/operators.js';
import { setupInvitation, publicOrigin as origin } from './invitation-fixture.js';

const secret = () => randomBytes(32).toString('base64url');
const owner: PlatformOperator = { id: 'holder', token: secret(), applications: companyApplications.map(a => a.application) };
const reviewer: PlatformOperator = { id: 'reviewer', token: secret(), applications: ['simulation'], role: 'admin', readOnlyReviewer: true, pricingPermissions: ['read'] };
const url = '/api/v1/platform/customers';

it('derives the registration filter from staff scope and refuses unsafe configuration', () => {
  expect(registrationReader(undefined, undefined)).toBeUndefined();
  expect(() => registrationReader(undefined, secret())).toThrow();
  expect(() => registrationReader('http://example.test:9010', secret())).toThrow();
  expect(registrationFilter(owner, { search: '  Lin ', page: 2 })).toEqual({ search: 'Lin', page: 2 });
  expect(registrationFilter(owner, { application: 'atlas-ai' })?.applications).toEqual(['atlas-ai']);
  expect(registrationFilter(reviewer, {})?.applications).toEqual(['simulation']);
  for (const invalid of [{ applications: [] }, { application: 'atlas-ai' }, { page: 0 }, { page: 1.5 }, { search: 'a'.repeat(81) }]) {
    expect(registrationFilter(reviewer, invalid)).toBeNull();
  }
});

it('protects the existing customer table with staff MFA, minimal scoped projection and failure isolation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'customer-table-'));
  await chmod(dir, 0o700);
  const file = join(dir, 'authority.json');
  const token = secret();
  const row = { subject: 'test-subject', displayName: 'River', maskedEmail: 'Ri***@example.test', registeredAt: new Date().toISOString(), applications: ['simulation'], privateField: 'hidden' };
  let result = { issuer: COMPANY_ISSUER, total: 1, registrations: [row] };
  const received: unknown[] = [];
  const server = createServer((request, response) => {
    void serve();
    async function serve() {
      if (request.method !== 'POST' || request.url !== '/v1/identity/registrations' || request.headers.authorization !== 'Bearer ' + token) {
        response.writeHead(403).end();
        return;
      }
      let body = '';
      for await (const chunk of request.setEncoding('utf8')) body += chunk as string;
      received.push(JSON.parse(body));
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('Missing test port');
    vi.stubEnv('CREDITS_CONSOLE_DIRECTORY', dir);
    vi.stubEnv('CREDITS_STAFF_DIRECTORY_ORIGIN', 'http://127.0.0.1:' + address.port);
    vi.stubEnv('CREDITS_STAFF_DIRECTORY_TOKEN', token);
    await initializeStaffCredentials(file, [owner, reviewer]);
    const f = await setupInvitation(file, owner.id);
    await stageStaffTotp(file, f.key, reviewer.id, join(dir, 'reviewer.png'), 'Table review fixture');
    const db: Database = { query: () => Promise.resolve({ rows: [], rowCount: 0 }), withTransaction: () => Promise.reject(Error('no writes')), close: async () => {} };
    const app = await buildStaffApp(db, file);
    try {
      const read = (cookie = '', payload = {}, site = origin) =>
        app.inject({ method: 'POST', url, headers: { origin: site, cookie }, payload });
      expect((await read()).statusCode).toBe(401);
      for (const op of [owner, reviewer]) expect((await f.submit(app, op.id, op.token, 'enroll')).statusCode).toBe(200);
      const cookie = await f.login(app, reviewer.id, reviewer.token);
      expect((await read(cookie, {}, 'https://other.invalid')).statusCode).toBe(403);
      expect((await read(cookie, { application: 'atlas-ai' })).statusCode).toBe(400);
      expect(received).toHaveLength(0);
      const limited = await read(cookie);
      expect(limited.statusCode).toBe(200);
      expect(limited.body).toContain('River');
      expect(limited.body).not.toMatch(/hidden|test-subject|@|Balance|creditsUserId|hasCreditsAccount/);
      expect(received).toEqual([{ page: 1, search: '', applications: ['simulation'] }]);
      const full = await f.login(app, owner.id, owner.token);
      const page = await read(full);
      expect(page.body).toContain(row.maskedEmail);
      expect(page.body).not.toMatch(/hidden|test-subject|Balance/);
      expect(received[1]).toEqual({ page: 1, search: '' });
      expect((await read(cookie, {countOnly:true})).json()).toMatchObject({data:{total:1}});
      expect((await read(full, {countOnly:true})).json<{data:unknown}>().data).toEqual({total:1});
      expect((await read(full, {countOnly:'true'})).statusCode).toBe(400);
      expect((await read(cookie, {countOnly:true,application:'atlas-ai'})).statusCode).toBe(400);
      for (const corrupt of [{ applications: ['atlas-ai'] }, { maskedEmail: 'private@example.test' }, { displayName: '13400000000' }]) {
        result = { ...result, registrations: [{ ...row, ...corrupt }] };
        expect((await read(cookie)).statusCode).toBe(503);
      }
      await app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers: { cookie, origin }, payload: {} });
      expect((await read(cookie)).statusCode).toBe(401);
    } finally { await app.close(); }
  } finally {
    server.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});
