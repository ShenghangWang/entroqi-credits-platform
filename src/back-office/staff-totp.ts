import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { Secret, TOTP } from 'otpauth';
import QRCode from 'qrcode';
import { atomicReplace, createPrivate, validateStaffHandover, withLock } from './credential-maintenance.js';
import { operatorFingerprint, readPrivateFile, type OperatorSource } from './operator-source.js';
import type { PlatformOperator } from './operators.js';
import { queueStaffAudit } from './staff-administration.js';
import { parseStaffDocument, serializeStaffDocument, type StaffDocument } from './staff-document.js';

const stepSeconds = 30;
const retrySeconds = 5 * 60;
const maxFailures = 5;
const enrollmentDuration = 15 * 60 * 1000;

function loopbackOrigin(url: URL) {
  return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) && ['http:', 'https:'].includes(url.protocol);
}

export function isStaffOrigin(origin: string) {
  const url = new URL(origin);
  return url.origin === origin && (url.protocol === 'https:' || loopbackOrigin(url));
}

export async function configuredStaffTotp(source: OperatorSource): Promise<StaffTotp | undefined> {
  const keyFile = process.env.CREDITS_STAFF_TOTP_KEY_FILE;
  const enrollmentOrigin = process.env.CREDITS_STAFF_TOTP_ENROLLMENT_ORIGIN || undefined;
  if (!keyFile && !enrollmentOrigin) return undefined;
  if (!keyFile || !source.file) throw new Error('Staff TOTP requires a private key file and managed staff authority');
  if (enrollmentOrigin && (!isStaffOrigin(enrollmentOrigin) || !loopbackOrigin(new URL(enrollmentOrigin)))) throw new Error('Staff enrollment requires an exact loopback origin');
  return new StaffTotp(source.file, source, await readStaffTotpKey(keyFile), enrollmentOrigin);
}

export async function readStaffTotpKey(path: string): Promise<Buffer> {
  const encoded = (await readPrivateFile(path)).trim();
  const key = Buffer.from(encoded, 'base64url');
  if (key.length !== 32 || key.toString('base64url') !== encoded) throw new Error('Invalid staff authenticator encryption key');
  return key;
}

function authenticator(operatorId: string, seed: Buffer) {
  return new TOTP({ issuer: 'Entroqi Credits', label: operatorId, algorithm: 'SHA1', digits: 6, period: stepSeconds, secret: Secret.fromHex(seed.toString('hex')) });
}

function context(operatorId: string) {
  return Buffer.from(`credits-staff-totp-v1:${operatorId}`);
}

function seal(key: Buffer, operatorId: string, seed: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(context(operatorId));
  const encrypted = Buffer.concat([cipher.update(seed), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url');
}

function unseal(key: Buffer, operatorId: string, value: string): Buffer {
  const bytes = Buffer.from(value, 'base64url');
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
  decipher.setAAD(context(operatorId));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]);
}

export function enrolledStaffFactor(document: StaffDocument, operatorId: string): string | undefined {
  return document.totpFactors?.find(factor => factor.operatorId === operatorId && factor.enrollmentExpiresAt === null)?.encryptedSeed;
}

type Check = { kind: 'accepted'; factor: string } | { kind: 'rejected' } | { kind: 'limited'; retryAfter: number };

export class StaffTotp {
  constructor(private readonly file: string, private readonly source: OperatorSource, private readonly key: Buffer, readonly enrollmentOrigin?: string) {}

  async check(operator: PlatformOperator, code: unknown, enrollment: boolean, now = Date.now()): Promise<Check> {
    return withLock(this.file, async () => {
      const document = await this.source.readDocument();
      const current = document.operators.find(candidate => candidate.id === operator.id);
      const factor = document.totpFactors?.find(candidate => candidate.operatorId === operator.id);
      if (!current || operatorFingerprint(current) !== operatorFingerprint(operator) || !factor ||
          (enrollment ? factor.enrollmentExpiresAt === null || factor.enrollmentExpiresAt <= now : factor.enrollmentExpiresAt !== null)) return { kind: 'rejected' };

      const cutoff = now - retrySeconds * 1000;
      const failures = factor.failures.filter(at => at > cutoff);
      if (failures.length >= maxFailures) {
        const retryAfter = Math.max(1, Math.ceil((Math.min(...failures) - cutoff) / 1000));
        return { kind: 'limited', retryAfter };
      }
      const verifier = authenticator(operator.id, unseal(this.key, operator.id, factor.encryptedSeed));
      const delta = typeof code === 'string' && /^\d{6}$/.test(code) ? verifier.validate({ token: code, timestamp: now, window: 1 }) : null;
      const step = delta === null ? null : Math.floor(now / (stepSeconds * 1000)) + delta;
      if (step === null || step <= (factor.lastStep ?? -1)) {
        factor.failures = [...failures, now];
        await atomicReplace(this.file, serializeStaffDocument(document));
        return { kind: 'rejected' };
      }
      factor.lastStep = step;
      factor.failures = [];
      if (enrollment) {
        factor.enrollmentExpiresAt = null;
        queueStaffAudit(document, { actorId: operator.id, action: 'staff.totp_enrolled', targetId: operator.id, reason: 'Confirmed the staged authenticator', details: { status: 'active' } }, now);
      }
      await atomicReplace(this.file, serializeStaffDocument(document));
      return { kind: 'accepted', factor: factor.encryptedSeed };
    }, 2000);
  }
}

export async function stageStaffTotp(file: string, key: Buffer, operatorId: string, output: string, reason: string, reset = false, now = Date.now()) {
  const changeReason = validateStaffHandover(file, output, reason);
  return withLock(file, async () => {
    const document = parseStaffDocument(await readPrivateFile(file));
    const operator = document.operators.find(item => item.id === operatorId);
    if (!operator) throw new Error('Select an existing named staff account');
    if (Boolean(enrolledStaffFactor(document, operatorId)) !== reset) throw new Error('Use the distinct reset action for an enrolled authenticator');
    const seed = randomBytes(20);
    const enrollmentExpiresAt = now + enrollmentDuration;
    const factors = (document.totpFactors ?? []).filter(item => item.operatorId !== operatorId);
    factors.push({ operatorId, encryptedSeed: seal(key, operatorId, seed), enrollmentExpiresAt, lastStep: null, failures: [] });
    document.totpFactors = factors;
    const event = queueStaffAudit(document, { actorId: 'server-admin', action: reset ? 'staff.totp_reset' : 'staff.totp_staged', targetId: operatorId, reason: changeReason, details: { status: 'pending' } }, now);
    const png = await QRCode.toBuffer(authenticator(operatorId, seed).toString(), { width: 320 });
    await createPrivate(output, png);
    await atomicReplace(file, serializeStaffDocument(document));
    return { operatorId, eventId: event.id, enrollmentExpiresAt, qrFile: output };
  });
}
