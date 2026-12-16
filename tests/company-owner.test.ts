import { expect, it, vi, afterEach } from 'vitest';
import { join } from 'node:path';
import { mkdtemp, rm, chmod, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { randomUUID, randomBytes } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  companyOwnerIdentity,
  localCompanyRequest,
  type OwnerIdentity,
} from '../src/back-office/company-owner.js';
import {
  initializeStaffCredentials,
  recoverDeveloperCredential,
} from '../src/back-office/credential-maintenance.js';
import { stageStaffTotp } from '../src/back-office/staff-totp.js';
import { parseStaffDocument } from '../src/back-office/staff-document.js';
import { buildStaffApp } from '../src/staff-app.js';
import { companyApplications } from '../src/company/registry.js';
import type { Database } from '../src/db/pool.js';
import { setupInvitation, publicOrigin as origin, privateOrigin } from './invitation-fixture.js';

const company = 'https://entroqi.com';
const creatorEmail = 'owner@example.test',
  partnerEmail = 'colleague@example.test';
const productPassword = randomBytes(26).toString('base64url'),
  invitation = randomBytes(24).toString('hex');
const holder = {
  id: 'founder',
  token: randomBytes(32).toString('base64url'),
  displayName: 'Founder',
  applications: companyApplications.map((a) => a.application),
  pricingPermissions: ['read', 'write', 'publish'] as ('read' | 'write' | 'publish')[],
};
const adminPath = '/api/v1/platform/owner-administration';
const unavailable: Database = {
  query: () => Promise.reject(Error('offline')),
  withTransaction: () => Promise.reject(Error('offline')),
  close: async () => {},
};
const dirs: string[] = [],
  apps: FastifyInstance[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'owner-company-'));
  dirs.push(dir);
  await chmod(dir, 0o700);
  const file = join(dir, 'authority.json');
  await initializeStaffCredentials(file, [holder]);
  const f = await setupInvitation(file, holder.id);
  vi.stubEnv('CREDITS_CONSOLE_DIRECTORY', dir);
  let replacement = false;
  const verify = vi.fn((email: string, password: string) =>
    Promise.resolve(
      password !== productPassword
        ? null
        : email === creatorEmail
          ? 'a'.repeat(64)
          : email === partnerEmail
            ? (replacement ? 'c' : 'b').repeat(64)
            : null,
    ),
  );
  const identity: OwnerIdentity = { origin: company, creatorEmail, verify };
  const start = async () => {
    const app = await buildStaffApp(unavailable, file, identity);
    apps.push(app);
    return app;
  };
  const app = await start();
  const submit = (payload: object, action = 'login', site = origin) =>
    app.inject({ method: 'POST', url: '/api/v1/auth/totp/' + action, headers: { origin: site }, payload });
  const read = (cookie: string, url = '/api/v1/auth/me') => app.inject({ url, headers: { cookie } });
  const post = (cookie: string, payload: object) =>
    app.inject({ method: 'POST', url: adminPath + '/owners', headers: { origin, cookie }, payload });
  expect((await f.submit(app, holder.id, holder.token, 'enroll')).statusCode).toBe(200);
  const original = await f.login(app, holder.id, holder.token);
  f.advance();
  const link = {
    username: creatorEmail,
    password: productPassword,
    initialPassword: holder.token,
    code: await f.code(),
  };
  return {
    ...f,
    dir,
    file,
    app,
    read,
    post,
    submit,
    original,
    link,
    start,
    verify,
    replace: () => {
      replacement = true;
    },
  };
}
type Signed = {
  data: { features: { canCreateOwner: boolean; staffRewardsEnabled: boolean }; userInfo: { id: string; permissions: string[] } };
};
type Roster = { data: { canCreateOwner: boolean; owners: { applications: string[] }[] } };
const staffCookie = (r: { headers: Record<string, unknown> }) => String(r.headers['set-cookie']).split(';')[0]!;
async function linked() {
  const f = await setup();
  const result = await f.submit(f.link);
  expect(result.statusCode).toBe(200);
  expect(result.headers['set-cookie']).toBeUndefined();
  expect(result.json<{ data: { enrolled: boolean } }>().data.enrolled).toBe(true);
  f.advance();
  const login = await f.submit({
    username: creatorEmail.toUpperCase(),
    password: productPassword,
    code: await f.code(),
  });
  expect(login.statusCode).toBe(200);
  const creator = staffCookie(login);
  f.advance();
  const payload = {
    username: 'colleague',
    email: partnerEmail,
    displayName: 'Partner',
    mode: 'create',
    confirmed: true,
    idempotencyKey: randomUUID(),
    currentCredential: productPassword,
    reason: 'Test independent company owner',
    initialPassword: invitation,
    code: await f.code(),
  };
  return { ...f, creator, payload, first: login.json<Signed>().data };
}

it('preserves a company login cooldown without issuing a session or consuming the pending link', async () => {
  const f = await setup();
  const issuer = companyOwnerIdentity(company, creatorEmail, () => Promise.resolve(new Response(null, { status: 429 })));
  f.verify.mockImplementationOnce((email, password) => issuer.verify(email, password));
  const blocked = await f.submit(f.link);
  expect(blocked.statusCode).toBe(429);
  expect(blocked.headers['retry-after']).toBe('60');
  expect(blocked.headers['set-cookie']).toBeUndefined();
  expect((await f.read(f.original)).statusCode).toBe(200);
  f.advance();
  expect((await f.submit({ ...f.link, code: await f.code() })).statusCode).toBe(200);
});

it('pins the original identity, checks both credentials and a fresh factor, and revokes ID-only sessions', async () => {
  const f = await setup();
  const { link, submit, read, original, verify } = f;
  expect((await read(original)).json<Signed>().data.features.canCreateOwner).toBe(false);
  for (const change of [
    { username: partnerEmail },
    { initialPassword: undefined },
    { initialPassword: invitation },
    { password: link.initialPassword },
    { code: 'invalid' },
  ])
    expect((await submit({ ...link, ...change })).statusCode).toBe(401);
  expect(verify).not.toHaveBeenCalled();
  expect((await submit({ ...link, password: invitation })).statusCode).toBe(401);
  expect((await submit(link)).statusCode).toBe(200);
  expect((await read(original)).statusCode).toBe(401);
  expect((await submit({ ...link, initialPassword: undefined })).statusCode).toBe(401);
  f.advance();
  expect((await f.submit({ username: holder.id, password: holder.token, code: await f.code() })).statusCode).toBe(
    401,
  );
  await expect(
    recoverDeveloperCredential(f.file, holder.id, join(f.dir, 'other'), 'Synthetic recovery check'),
  ).rejects.toThrow(/separately/);
  vi.stubEnv('CREDITS_STAFF_CREATOR_EMAIL', 'other@example.test');
  vi.stubEnv('CREDITS_STAFF_COMPANY_ORIGIN', company);
  await expect(buildStaffApp(unavailable, f.file)).rejects.toThrow(/pinned/);
});

it('issues one temporary invitation, verifies separate QR activation and preserves owner parity except creation', async () => {
  const f = await linked();
  const { payload, creator, read, post, submit, first } = f;
  expect(first.features.canCreateOwner).toBe(true);
  expect(first.features.staffRewardsEnabled).toBe(false);
  for (const suffix of ['pricing/referrals', 'pricing/referrals/codes', 'subscription-benefits']) {
    const url = '/api/v1/platform/' + suffix;
    expect((await read(creator, url)).statusCode).toBe(404);
    const result = await f.app.inject({ method: 'POST', url, headers: { cookie: creator, origin }, payload: {} });
    expect(result.statusCode).toBe(409);
  }
  expect(first.userInfo.id).toBe(holder.id);
  expect((await post(creator, { ...payload, email: creatorEmail })).statusCode).toBe(403);
  expect((await post(creator, { ...payload, initialPassword: productPassword })).statusCode).toBe(403);
  expect((await post(creator, { ...payload, reason: invitation })).statusCode).toBe(400);
  const invite = await post(creator, payload);
  expect(invite.statusCode).toBe(200);
  expect(invite.json<{ data: Record<string, unknown> }>().data).toMatchObject({
    email: partnerEmail,
    enrollmentExpiresAt: Date.now() + 900000,
  });
  expect(invite.json<{ data: Record<string, unknown> }>().data.credential).toBeUndefined();
  for (const value of [invitation, productPassword, holder.token]) {
    expect(invite.body.includes(value)).toBe(false);
    expect((await readFile(f.file, 'utf8')).includes(value)).toBe(false);
  }
  f.advance();
  expect(
    (await post(creator, { ...payload, code: await f.code(), idempotencyKey: randomUUID(), username: 'other' }))
      .statusCode,
  ).toBe(409);
  const pending = {
    username: partnerEmail,
    password: productPassword,
    initialPassword: invitation,
    code: await f.code(payload.username),
  };
  expect((await submit(pending)).statusCode).toBe(401);
  expect((await submit(pending, 'activate', privateOrigin)).statusCode).toBe(403);
  expect(
    (await submit({ ...pending, initialPassword: 'different-temporary-password' }, 'activate')).statusCode,
  ).toBe(401);
  expect((await submit({ ...pending, password: invitation }, 'activate')).statusCode).toBe(401);
  const activated = await submit(pending, 'activate');
  expect(activated.statusCode).toBe(200);
  expect(activated.headers['set-cookie']).toBeUndefined();
  expect((await submit(pending, 'activate')).statusCode).toBe(401);
  const permanent = { username: partnerEmail, password: productPassword };
  expect((await submit({ ...permanent, code: pending.code })).statusCode).toBe(401);
  f.advance();
  const credentials = { ...permanent, code: await f.code(payload.username) };
  const race = await Promise.all([submit(credentials), submit(credentials)]);
  expect(race.map((r) => r.statusCode).sort()).toEqual([200, 401]);
  const signed = race.find((r) => r.statusCode === 200)!;
  const second = signed.json<Signed>().data;
  expect(second.features).toEqual({ ...first.features, canCreateOwner: false });
  expect(second.userInfo.permissions).toEqual(first.userInfo.permissions);
  const session = staffCookie(signed);
  const list = (await read(session, adminPath)).json<Roster>().data;
  expect(list.canCreateOwner).toBe(false);
  expect(list.owners[1]!.applications).toEqual(list.owners[0]!.applications);
  expect((await post(session, { ...payload, username: 'third' })).statusCode).toBe(403);
  expect((await read(session, '/api/v1/platform/agents')).statusCode).toBe(404);
  expect((await read('customer=ordinary')).statusCode).toBe(401);
  const doc = parseStaffDocument(await readFile(f.file, 'utf8'));
  expect(doc.operators[1]?.ownerLogin).not.toHaveProperty('invitationHash');
  expect(doc.auditOutbox?.filter((e) => e.action === 'owner.company_linked')).toHaveLength(2);
  expect(JSON.stringify(doc.auditOutbox)).not.toContain(partnerEmail);
  f.replace();
  f.advance();
  expect((await submit({ ...permanent, code: await f.code(payload.username) })).statusCode).toBe(401);
  await stageStaffTotp(
    f.file,
    f.key,
    holder.id,
    join(f.dir, 'replacement.png'),
    'Synthetic independent recovery',
    true,
  );
  expect((await read(creator)).statusCode).toBe(401);
  const reset = { username: creatorEmail, password: productPassword, code: await f.code() };
  expect((await submit(reset, 'activate')).statusCode).toBe(401);
  expect((await submit(reset, 'enroll', privateOrigin)).statusCode).toBe(200);
  f.advance();
  expect((await submit({ ...reset, code: await f.code() })).statusCode).toBe(200);
});

it('rejects expired invitations, customer cookies and stale factors without forwarding a company password', async () => {
  const f = await linked();
  expect((await f.post(f.creator, f.payload)).statusCode).toBe(200);
  f.advance(30);
  f.verify.mockClear();
  const body = {
    username: partnerEmail,
    password: productPassword,
    code: await f.code(f.payload.username),
    initialPassword: invitation,
  };
  expect((await f.submit(body, 'activate')).statusCode).toBe(401);
  expect(f.verify).not.toHaveBeenCalled();
  const doc = parseStaffDocument(await readFile(f.file, 'utf8'));
  expect(doc.operators[1]?.ownerLogin).toHaveProperty('invitationHash');
  const reissued = await f.post(f.creator, {
    ...f.payload,
    mode: 'reissue',
    code: await f.code(),
    idempotencyKey: randomUUID(),
    initialPassword: invitation + '!',
  });
  expect(reissued.statusCode).toBe(200);
  expect((await f.submit({ ...body, code: await f.code(f.payload.username) }, 'activate')).statusCode).toBe(401);
});

it('uses only the pinned issuer and closes its private session even on pending closure or mismatched identity', async () => {
  expect(() => companyOwnerIdentity('https://other.example', creatorEmail)).toThrow();
  const request = { method: 'GET', headers: {}, signal: AbortSignal.timeout(1000), redirect: 'error' } as const;
  for (const url of [
    'https://external.example/api/auth/get-session',
    company + '/api/auth/get-session?data=test',
    company + '/admin',
    company + '/api/auth/sign-in/email',
  ]) {
    await expect(localCompanyRequest(url, request)).rejects.toThrow(/endpoint/);
  }
  const user = { id: randomUUID(), email: creatorEmail, deletionPending: false };
  const session = { userId: user.id, expiresAt: new Date(Date.now() + 60000).toISOString() };
  const calls: string[] = [];
  let failed = false;
  const port: typeof fetch = async (url, init) => {
    if (typeof url !== 'string') throw Error('Require the exact endpoint');
    const path = url.slice(company.length);
    calls.push(path);
    expect(init?.redirect).toBe('error');
    if (path === '/api/auth/sign-in/email') {
      expect(await new Response(init?.body as string).json()).toEqual({
        email: creatorEmail,
        password: productPassword,
        rememberMe: false,
      });
      return Response.json(
        { user },
        { headers: { 'set-cookie': '__Secure-better-auth.session_token=synthetic; HttpOnly; Secure' } },
      );
    }
    expect(new Headers(init?.headers).get('cookie')).toBe('__Secure-better-auth.session_token=synthetic');
    if (path === '/api/auth/get-session') return Response.json({ user, session });
    if (path === '/api/auth/sign-out') return Response.json({ success: !failed });
    throw new Error('Unexpected route');
  };
  const id = companyOwnerIdentity(company, creatorEmail, port);
  expect(await id.verify(creatorEmail, productPassword)).toMatch(/^[0-9a-f]{64}$/);
  user.deletionPending = true;
  expect(await id.verify(creatorEmail, productPassword)).toBeNull();
  user.deletionPending = false;
  session.userId = randomUUID();
  expect(await id.verify(creatorEmail, productPassword)).toBeNull();
  expect(calls.filter((p) => p.endsWith('/sign-out'))).toHaveLength(3);
  failed = true;
  await expect(id.verify(creatorEmail, productPassword)).rejects.toThrow(/close/);
});
