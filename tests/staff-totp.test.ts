import { randomBytes } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, open, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codeGenerator } from './invitation-fixture.js';
import type { FastifyInstance } from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';
import { atomicReplace, initializeStaffCredentials, provisionStaffReviewer } from '../src/back-office/credential-maintenance.js';
import type { PlatformOperator } from '../src/back-office/operators.js';
import { parseStaffDocument, serializeStaffDocument } from '../src/back-office/staff-document.js';
import { stageStaffTotp } from '../src/back-office/staff-totp.js';
import { companyApplications } from '../src/company/registry.js';
import type { Database } from '../src/db/pool.js';
import { buildPrivateApp, type ServiceCredential } from '../src/private-api.js';

const local = 'http://127.0.0.1:24444';
const https = 'https://staff.example.invalid';
const step = 30_000;
const initialTime = 1_800_000_005_000;
const directories: string[] = [];
const apps: FastifyInstance[] = [];
const db: Database = {
  query: () => Promise.reject(new Error('This case must decide authorization before reading data')),
  withTransaction: () => Promise.reject(new Error('This case must decide authorization before writing data')),
  close: async () => {},
};
const credential = () => randomBytes(32).toString('base64url');
const customerService: ServiceCredential = { application: 'simulation', issuer: 'disposable-staff-test', onboarding: 'self_service', permissions: ['catalog'], token: credential() };

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const app of apps.splice(0)) await app.close();
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'credits-staff-totp-'));
  directories.push(directory);
  const file = join(directory, 'operators.json');
  const keyFile = join(directory, 'totp.key');
  const key = randomBytes(32);
  const owner: PlatformOperator = { id: 'fixture-owner', token: credential(), role: 'developer', applications: ['simulation', 'atlas-ai'], pricingPermissions: ['read', 'write', 'publish'] };
  await initializeStaffCredentials(file, [owner]);
  await writeFile(keyFile, key.toString('base64url'), { mode: 0o600 });
  vi.stubEnv('CREDITS_STAFF_TOTP_KEY_FILE', keyFile);
  vi.stubEnv('CREDITS_STAFF_TOTP_ENROLLMENT_ORIGIN', local);
  vi.stubEnv('CREDITS_CONSOLE_ORIGINS', `${local},${https}`);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(initialTime);
  return { directory, file, key, keyFile, owner, clock };
}

async function start(file: string) {
  const app = await buildPrivateApp(db, [customerService], [], [], file);
  apps.push(app);
  return app;
}

function submit(app: FastifyInstance, operator: PlatformOperator, code: string | undefined, enrollment = false, origin = enrollment ? local : https) {
  return app.inject({ method: 'POST', url: `/api/v1/auth/totp/${enrollment ? 'enroll' : 'login'}`, headers: { origin }, payload: { username: operator.id, password: operator.token, code } });
}

it('enrolls only privately, requires both factors and consumes each code once even across instances', async () => {
  const { directory, file, key, owner, clock } = await fixture();
  const qr = join(directory, 'owner.png');
  await stageStaffTotp(file, key, owner.id, qr, 'Disposable owner enrollment');
  const image = await open(qr, 'r');
  try {
    expect((await image.stat()).mode & 0o777).toBe(0o600);
    expect((await image.readFile()).subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
  } finally { await image.close(); }
  const code = await codeGenerator(file, key, owner.id);
  const [first, second] = await Promise.all([start(file), start(file)]);
  expect((await submit(first, owner, code(initialTime))).statusCode).toBe(401);
  expect((await submit(first, owner, code(initialTime), true, https)).statusCode).toBe(403);
  const enrolled = await submit(first, owner, code(initialTime), true);
  expect(enrolled.json<{ data: { enrolled: boolean } }>().data).toEqual({ enrolled: true });
  expect(enrolled.headers['set-cookie']).toBeUndefined();
  expect((await submit(first, owner, code(initialTime))).statusCode).toBe(401);

  clock.mockReturnValue(initialTime + step);
  const attempts = await Promise.all([first, second].map(app => submit(app, owner, code(initialTime + step))));
  expect(attempts.map(reply => reply.statusCode).sort()).toEqual([200, 401]);
  const authorized = attempts.findIndex(reply => reply.statusCode === 200);
  const app = authorized === 0 ? first : second;
  const response = attempts[authorized]!;
  expect(response.headers['set-cookie']).toMatch(/__Host-entroqi_credits_staff=.*; Path=\/; HttpOnly; SameSite=Strict; Max-Age=1800; Secure/);
  const cookie = String(response.headers['set-cookie']).split(';')[0]!;
  expect((await app.inject({ url: '/api/v1/auth/me', headers: { cookie } })).statusCode).toBe(200);
  expect((await app.inject({ method: 'POST', url: '/api/v1/auth/logout', headers: { cookie, origin: https } })).statusCode).toBe(200);
  expect((await app.inject({ url: '/api/v1/auth/me', headers: { cookie } })).statusCode).toBe(401);

  const restarted = await start(file);
  expect((await submit(restarted, owner, code(initialTime + step))).statusCode).toBe(401);
  expect((await restarted.inject({ method: 'POST', url: '/api/v1/auth/login', headers: { origin: https }, payload: { username: owner.id, password: owner.token } })).statusCode).toBe(404);
  expect((await restarted.inject({ url: '/v1/platform/data', headers: { authorization: `Bearer ${owner.token}` } })).statusCode).toBe(404);
});

it('rate limits failed codes per account and denies customers and wrong staff credentials', async () => {
  const { directory, file, key, owner, clock } = await fixture();
  await stageStaffTotp(file, key, owner.id, join(directory, 'owner.png'), 'Disposable throttle enrollment');
  const code = await codeGenerator(file, key, owner.id);
  const app = await start(file);
  expect((await submit(app, owner, code(initialTime), true)).statusCode).toBe(200);
  clock.mockReturnValue(initialTime + step);
  const goodCode = code(initialTime + step);
  const currentCodes = new Set([code(initialTime), goodCode, code(initialTime + 2 * step)]);
  const wrong = ['000000', '111111', '222222', '333333'].find(candidate => !currentCodes.has(candidate))!;
  const passwordOnly = await submit(app, owner, undefined);
  expect(passwordOnly.statusCode).toBe(401);
  expect(passwordOnly.headers['set-cookie']).toBeUndefined();
  expect((await submit(app, { ...owner, token: customerService.token }, goodCode)).statusCode).toBe(401);
  for (const path of ['/api/v1/platform/pricing/products', '/api/v1/credits/admin/overview', '/api/v1/platform/pricing/referrals']) {
    expect((await app.inject({ url: path, headers: { authorization: `Bearer ${customerService.token}` } })).statusCode).toBe(401);
  }
  for (let attempt = 0; attempt < 4; attempt++) expect((await submit(app, owner, wrong)).statusCode).toBe(401);
  const restarted = await start(file);
  const limited = await submit(restarted, owner, goodCode);
  expect(limited.statusCode).toBe(429);
  expect(limited.headers['retry-after']).toBe('300');
  expect(limited.headers['set-cookie']).toBeUndefined();
  clock.mockReturnValue(initialTime + 11 * step);
  expect((await submit(restarted, owner, code(initialTime + 11 * step))).statusCode).toBe(200);
});

it('limits each HTTPS client at the loopback edge and ignores remote claims to be another client', async () => {
  const { file } = await fixture();
  const app = await start(file);
  const attempt = (remoteAddress: string, clientIp: string) => app.inject({
    method: 'POST', url: '/api/v1/auth/totp/login', remoteAddress,
    headers: { origin: https, 'x-entroqi-staff-client-ip': clientIp }, payload: {},
  });
  for (let index = 0; index < 20; index++) {
    expect((await attempt('127.0.0.1', '192.0.2.10')).statusCode).toBe(401);
    expect((await attempt('198.51.100.10', `203.0.113.${index + 1}`)).statusCode).toBe(401);
  }
  expect((await attempt('127.0.0.1', '192.0.2.10')).statusCode).toBe(429);
  const invalid = await app.inject({method:'POST',url:'/api/v1/auth/totp/login',remoteAddress:'127.0.0.1',
    headers:{origin:https,'x-entroqi-staff-client-ip':'192.0.2.10','content-type':'application/json'},payload:'{'});
  expect(invalid.statusCode).toBe(429);
  expect(invalid.headers['retry-after']).toBe('60');
  expect((await attempt('127.0.0.1', '192.0.2.11')).statusCode).toBe(401);
  expect((await attempt('198.51.100.10', '203.0.113.30')).statusCode).toBe(429);
});

it('shares the pre-body budget across sign-in, activation and enrollment and recovers at the next window', async () => {
  const {file, owner, clock} = await fixture();
  vi.stubEnv('CREDITS_STAFF_CREATOR_ID', owner.id);
  vi.stubEnv('CREDITS_STAFF_INVITATION_ORIGIN', https);
  const app = await start(file);
  const malformed = (action:string) => app.inject({method:'POST',url:`/api/v1/auth/totp/${action}`,
    remoteAddress:'127.0.0.1',headers:{origin:action==='enroll'?local:https,'content-type':'application/json'},payload:'{'});
  for (let i=0;i<20;i++) expect((await malformed(i%2?'login':'activate')).statusCode).toBe(400);
  for (const action of ['enroll','login','activate']) {
    const limited=await malformed(action);
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['set-cookie']).toBeUndefined();
  }
  clock.mockReturnValue(initialTime+60_000);
  expect((await malformed('enroll')).statusCode).toBe(400);
});

it('rejects an expired enrollment and fails closed on an unsafe encryption key file', async () => {
  const { directory, file, key, keyFile, owner, clock } = await fixture();
  await stageStaffTotp(file, key, owner.id, join(directory, 'owner.png'), 'Disposable pending enrollment');
  const code = await codeGenerator(file, key, owner.id);
  const app = await start(file);
  clock.mockReturnValue(initialTime + 15 * 60_000);
  const expired = await submit(app, owner, code(Date.now()), true);
  expect(expired.statusCode).toBe(401);
  expect(expired.headers['set-cookie']).toBeUndefined();
  await chmod(keyFile, 0o644);
  await expect(start(file)).rejects.toThrow(/owner-only/);
});

it('recovers a lost phone through the private authority and retains the separate reviewer grant', async () => {
  const { directory, file, key, owner, clock } = await fixture();
  await provisionStaffReviewer(file, 'fixture-reviewer', 'Disposable Reviewer', ['simulation'], join(directory, 'reviewer.json'), 'Approved disposable read-only grant');
  await provisionStaffReviewer(file, 'fixture-other-reviewer', 'Other Disposable Reviewer', ['atlas-ai'], join(directory, 'other.json'), 'Approved separate disposable grant');
  const before = parseStaffDocument(await readFile(file, 'utf8'));
  const reviewer = before.operators.find(row => row.id === 'fixture-reviewer')!;
  expect(reviewer).toMatchObject({ role: 'admin', applications: ['simulation'], pricingPermissions: ['read'], readOnlyReviewer: true });
  await stageStaffTotp(file, key, owner.id, join(directory, 'owner.png'), 'Disposable owner enrollment');
  await stageStaffTotp(file, key, reviewer.id, join(directory, 'reviewer.png'), 'Disposable reviewer enrollment');
  const [ownerOldCode, reviewerCode] = await Promise.all([codeGenerator(file, key, owner.id), codeGenerator(file, key, reviewer.id)]);
  const app = await start(file);
  expect((await submit(app, owner, ownerOldCode(initialTime), true)).statusCode).toBe(200);
  expect((await submit(app, reviewer, reviewerCode(initialTime), true)).statusCode).toBe(200);
  clock.mockReturnValue(initialTime + step);
  const [ownerLogin, reviewerLogin] = await Promise.all([submit(app, owner, ownerOldCode(initialTime + step)), submit(app, reviewer, reviewerCode(initialTime + step))]);
  expect([ownerLogin.statusCode, reviewerLogin.statusCode]).toEqual([200, 200]);
  const ownerCookie = String(ownerLogin.headers['set-cookie']).split(';')[0]!;
  const reviewerCookie = String(reviewerLogin.headers['set-cookie']).split(';')[0]!;
  expect(reviewerLogin.json<{ data: { userInfo: { permissions: string[] } } }>().data.userInfo.permissions).toEqual(['staff:review', 'menu:home', 'menu:pricing', 'pricing:read']);
  const atlasProduct = companyApplications.find(item => item.application === 'atlas-ai')!.priceProductCode;
  expect((await app.inject({ url: `/api/v1/platform/pricing/products/${encodeURIComponent(atlasProduct)}`, headers: { cookie: reviewerCookie } })).statusCode).toBe(403);
  for (const path of ['admin-policy-overrides', 'pricing/referrals', 'owner-administration', 'pricing/bundles']) {
    expect((await app.inject({ url: `/api/v1/platform/${path}`, headers: { cookie: reviewerCookie } })).statusCode).toBe(403);
  }
  expect((await app.inject({ method: 'POST', url: '/api/v1/platform/users', headers: { cookie: reviewerCookie, origin: https }, payload: {} })).statusCode).toBe(403);

  await expect(stageStaffTotp(file, key, owner.id, join(directory, 'wrong.png'), 'Reject accidental reset')).rejects.toThrow(/distinct reset/);
  await stageStaffTotp(file, key, owner.id, join(directory, 'replacement.png'), 'Verified disposable lost phone', true);
  expect((await app.inject({ url: '/api/v1/auth/me', headers: { cookie: ownerCookie } })).statusCode).toBe(401);
  expect((await app.inject({ url: '/api/v1/auth/me', headers: { cookie: reviewerCookie } })).statusCode).toBe(200);
  expect((await submit(app, owner, ownerOldCode(initialTime + step))).statusCode).toBe(401);

  const newCode = await codeGenerator(file, key, owner.id);
  expect((await submit(app, owner, newCode(initialTime + step), true)).statusCode).toBe(200);
  clock.mockReturnValue(initialTime + 2 * step);
  expect((await submit(app, owner, newCode(initialTime + 2 * step))).statusCode).toBe(200);

  const document = parseStaffDocument(await readFile(file, 'utf8'));
  expect(document.auditOutbox?.map(event => event.action)).toContain('staff.totp_reset');
  expect(JSON.stringify(document.auditOutbox)).not.toContain(owner.token);
  document.operators.find(row => row.id === reviewer.id)!.applications = ['atlas-ai'];
  await atomicReplace(file, serializeStaffDocument(document));
  expect((await app.inject({ url: '/api/v1/auth/me', headers: { cookie: reviewerCookie } })).statusCode).toBe(401);
});
