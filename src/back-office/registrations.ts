import { companyApplications, COMPANY_ISSUER } from '../company/registry.js';
import type { PlatformOperator } from './operators.js';

export type RegistrationFilter = { applications?: string[]; page: number; search: string };
type Registration = { subject: string; displayName: string; maskedEmail: string; registeredAt: string; applications: string[] };
type RegistrationPage = { issuer: string; total: number; registrations: Registration[] };
export type RegistrationReader = (filter: RegistrationFilter) => Promise<RegistrationPage>;

const known = (code: unknown) => companyApplications.some(app => app.application === code);

// A browser may narrow its scope but may never supply a set of authorized applications.
export function registrationFilter(operator: PlatformOperator, body: unknown): RegistrationFilter | null {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(key => !['application', 'search', 'page'].includes(key))) return null;
  const { application, search = '', page = 1 } = body as Record<string, unknown>;
  if (!operator.applications.length || typeof search !== 'string' || search.length > 80 ||
      typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1 || page > 1000000) return null;
  if (application !== undefined && (typeof application !== 'string' || !operator.applications.includes(application))) return null;
  const all = (operator.role ?? 'developer') === 'developer' && companyApplications.every(app => operator.applications.includes(app.application));
  const applications = application ? [application] : all ? undefined : operator.applications;
  return { page, search: search.trim(), ...(applications ? { applications } : {}) };
}

function project(value: RegistrationPage, filter: RegistrationFilter): RegistrationPage {
  const { issuer, total, registrations } = value;
  const expected = Math.min(25, Math.max(0, total - (filter.page - 1) * 25));
  if (issuer !== COMPANY_ISSUER || !Number.isSafeInteger(total) || total < 0 || !Array.isArray(registrations) ||
      registrations.length !== expected || new Set(registrations.map(row => row.subject)).size !== expected) throw Error('Invalid customer page');
  return { issuer, total, registrations: registrations.map(({ subject, displayName, maskedEmail, registeredAt, applications }) => {
    if (typeof subject !== 'string' || !/^[A-Za-z0-9_-]{1,191}$/.test(subject) ||
        typeof displayName !== 'string' || !displayName || displayName.length > 80 || /@|\d{7}/.test(displayName) ||
        typeof maskedEmail !== 'string' || maskedEmail.length > 320 || !/^(?:\*{3}|[^@\s]{0,2}\*{3}@[^@\s]+)$/u.test(maskedEmail) ||
        typeof registeredAt !== 'string' || new Date(registeredAt).toISOString() !== registeredAt ||
        !Array.isArray(applications) || !applications.every(known) || applications.length !== new Set(applications).size ||
        filter.applications && (!applications.length || applications.some(code => !filter.applications!.includes(code)))) {
      throw Error('Invalid customer record');
    }
    return { subject, displayName, maskedEmail, registeredAt, applications };
  }) };
}

export function registrationReader(origin: string | undefined, token: string | undefined): RegistrationReader | undefined {
  if (origin === undefined && token === undefined) return;
  if (!origin || !token || !/^[A-Za-z0-9_-]{43,128}$/.test(token)) throw Error('Invalid staff directory configuration');
  const url = new URL(origin);
  if (url.origin !== origin || url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || Number(url.port) < 1024) {
    throw Error('Staff directory requires a private loopback origin');
  }
  return async filter => {
    const response = await fetch(origin + '/v1/identity/registrations', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(3000),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: JSON.stringify(filter),
    });
    if (response.status !== 200 || !response.body || response.headers.get('content-type')?.split(';')[0] !== 'application/json') {
      await response.body?.cancel();
      throw Error('Registration directory unavailable');
    }
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      if (!(chunk instanceof Uint8Array)) throw Error('Invalid directory response');
      bytes += chunk.byteLength;
      if (bytes > 65536) throw Error('Registration directory response limit');
      chunks.push(chunk);
    }
    return project(JSON.parse(Buffer.concat(chunks).toString('utf8')) as RegistrationPage, filter);
  };
}
