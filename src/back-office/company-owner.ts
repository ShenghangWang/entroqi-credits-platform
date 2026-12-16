import { request as httpsRequest } from 'node:https';
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { DomainError } from '../domain/errors.js';
import { COMPANY_ISSUER } from '../company/registry.js';
import type { PlatformOperator } from './operators.js';

// Keep the identity binding separate from any row used for product data filtering.
export type OwnerLogin = { email: string; subjectHash: string } | { email: string; invitationHash: string };
export type OwnerIdentity = {
  origin: string;
  creatorEmail: string;
  verify(email: string, password: string): Promise<string | null>;
};
export function ownerEmail(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const email = value.trim().toLowerCase();
  if (
    email.length <= 254 &&
    !email.includes('..') &&
    /^[a-z0-9_+%-]+(?:[.][a-z0-9_+%-]+)*@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(email)
  )
    return email;
}
export function validOwnerLogin(value: OwnerLogin) {
  if (!value || !value.email || ownerEmail(value.email) !== value.email) return false;
  const keys = Object.keys(value).sort().join(',');
  return (
    (keys === 'email,subjectHash' &&
      'subjectHash' in value &&
      typeof value.subjectHash === 'string' &&
      /^[a-f0-9]{64}$/.test(value.subjectHash)) ||
    (keys === 'email,invitationHash' &&
      'invitationHash' in value &&
      typeof value.invitationHash === 'string' &&
      /^[a-f0-9]{32}:[a-f0-9]{64}$/.test(value.invitationHash))
  );
}
export function validInvitationPassword(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length >= 14 &&
    value.length <= 128 &&
    value.trim() === value &&
    !/[\p{Cc}]/u.test(value) &&
    new Set(value).size >= 6
  );
}
let deriving = 0;
export async function invitationHash(password: string, salt = randomBytes(16).toString('hex')) {
  if (deriving >= 2) throw new Error('Invitation verification busy');
  deriving++;
  try {
    const digest = await new Promise<Buffer>((resolve, reject) =>
      scrypt(
        password,
        Buffer.from(salt, 'hex'),
        32,
        { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 },
        (err, b) => (err ? reject(err) : resolve(b)),
      ),
    );
    return salt + ':' + digest.toString('hex');
  } finally {
    deriving--;
  }
}
export async function matchesInvitation(value: unknown, verifier: string) {
  if (!validInvitationPassword(value)) return false;
  const actual = await invitationHash(value, verifier.slice(0, 32));
  return timingSafeEqual(Buffer.from(actual), Buffer.from(verifier));
}
export async function matchesOwner(operator: PlatformOperator, password: string, identity?: OwnerIdentity) {
  const login = operator.ownerLogin;
  return !!(
    identity &&
    login &&
    'subjectHash' in login &&
    password !== operator.token &&
    (await identity.verify(login.email, password)) === login.subjectHash
  );
}

type SessionProof = {
  user?: { id?: unknown; email?: unknown; deletionPending?: unknown };
  session?: { userId?: unknown; expiresAt?: unknown };
};
const subjectDigest = (id: string) =>
  createHash('sha256')
    .update(JSON.stringify([COMPANY_ISSUER, id]))
    .digest('hex');

type CompanyRequest = {
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  signal: AbortSignal;
  redirect: 'error';
};
type CompanyTransport = (url: string, options: CompanyRequest) => Promise<Response>;

// The staff process is restricted to loopback. Use the normal company TLS
// virtual host and certificate, without proxying any untrusted URL or headers.
export const localCompanyRequest: CompanyTransport = async (url, options) => {
  const target = new URL(url);
  if (
    target.origin !== 'https://entroqi.com' ||
    url !== target.origin + target.pathname ||
    !['/api/auth/sign-in/email', '/api/auth/get-session', '/api/auth/sign-out'].includes(target.pathname) ||
    (target.pathname === '/api/auth/get-session' ? options.method !== 'GET' : options.method !== 'POST')
  ) {
    throw new Error('Invalid company identity endpoint');
  }
  return new Promise<Response>((resolve, reject) => {
    const req = httpsRequest(
      {
        hostname: '127.0.0.1',
        port: 443,
        servername: target.hostname,
        agent: false,
        rejectUnauthorized: true,
        method: options.method,
        path: target.pathname,
        headers: { ...options.headers, host: target.hostname },
        signal: options.signal,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        res.on('error', reject);
        if (status < 200 || (status >= 300 && status < 400) || status > 599) {
          res.destroy();
          reject(new Error('Unexpected company response'));
          return;
        }
        const parts: Buffer[] = [];
        let length = 0;
        res.on('data', (part: Buffer) => {
          length += part.length;
          if (length > 65536) res.destroy(new Error('Company response too large'));
          else parts.push(part);
        });
        res.on('end', () => {
          try {
            const headers = new Headers();
            for (const cookie of res.headers['set-cookie'] ?? []) headers.append('set-cookie', cookie);
            resolve(new Response(Buffer.concat(parts).toString('utf8'), { status, headers }));
          } catch {
            reject(new Error('Invalid company response'));
          }
        });
      },
    );
    req.on('error', reject);
    req.end(options.body);
  });
};

// Only the isolated staff server invokes this port. Never forward a staff cookie,
// login token, invitation password, role or TOTP. Do not follow redirects.
export function companyOwnerIdentity(
  origin: string,
  creatorEmail: string,
  transport: CompanyTransport = localCompanyRequest,
): OwnerIdentity {
  if (origin !== 'https://entroqi.com' || !ownerEmail(creatorEmail))
    throw new Error('Invalid company login configuration');
  return {
    origin,
    creatorEmail: ownerEmail(creatorEmail)!,
    async verify(email, password) {
      if (
        ownerEmail(email) !== email ||
        !email ||
        typeof password !== 'string' ||
        password.length < 10 ||
        password.length > 128
      )
        return null;
      const request = async (path: string, method: 'POST' | 'GET', body?: unknown, cookie?: string) => {
        const headers: Record<string, string> = {
          origin,
          accept: 'application/json',
          'cache-control': 'no-store',
        };
        if (cookie) headers.cookie = cookie;
        if (body) headers['content-type'] = 'application/json';
        return transport(origin + '/api/auth/' + path, {
          method,
          headers,
          redirect: 'error',
          signal: AbortSignal.timeout(4000),
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
      };
      const signed = await request('sign-in/email', 'POST', { email, password, rememberMe: false });
      if (signed.status === 429) {
        await signed.body?.cancel();
        throw new DomainError('公司账号验证次数过多，请等待一分钟后使用新的动态验证码重试。', 'limited');
      }
      if (signed.status === 401 || signed.status === 403 || signed.status === 400) {
        await signed.body?.cancel();
        return null;
      }
      if (!signed.ok) throw new Error('Company sign-in unavailable');
      const cookies = signed.headers
        .getSetCookie()
        .map((c) => c.split(';')[0]!)
        .filter((c) => /^__Secure-better-auth\.session_token=[^;\s]+$/.test(c));
      if (cookies.length !== 1) throw new Error('Missing company session');
      const cookie = cookies[0]!;
      const confirm = async () => {
        const initial = (await signed.json()) as SessionProof;
        const response = await request('get-session', 'GET', undefined, cookie);
        if (!response.ok) throw new Error('Cannot confirm company session');
        const current = (await response.json()) as SessionProof | null;
        const id = current?.user?.id;
        if (
          typeof id !== 'string' ||
          !/^[A-Za-z0-9_-]{1,191}$/.test(id) ||
          current?.user?.deletionPending !== false ||
          current.session?.userId !== id ||
          typeof current.session.expiresAt !== 'string' ||
          !(Date.parse(current.session.expiresAt) > Date.now()) ||
          initial?.user?.id !== id ||
          ownerEmail(initial?.user?.email) !== email ||
          ownerEmail(current.user.email) !== email
        )
          return null;
        return subjectDigest(id);
      };
      const signOut = async () => {
        const ended = await request('sign-out', 'POST', {}, cookie);
        if (!ended.ok || ((await ended.json()) as { success?: unknown })?.success !== true)
          throw new Error('Cannot close transient session');
      };
      return confirm().finally(signOut);
    },
  };
}
