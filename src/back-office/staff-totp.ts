import type {OwnerIdentity} from './company-owner.js';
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

export async function configuredStaffTotp(source: OperatorSource, identity?:OwnerIdentity): Promise<StaffTotp | undefined> {
  const keyFile = process.env.CREDITS_STAFF_TOTP_KEY_FILE;
  const enrollmentOrigin = process.env.CREDITS_STAFF_TOTP_ENROLLMENT_ORIGIN || undefined;
  const creatorId = process.env.CREDITS_STAFF_CREATOR_ID || undefined;
  const invitationOrigin = process.env.CREDITS_STAFF_INVITATION_ORIGIN || undefined;
  if (!keyFile && !enrollmentOrigin && !creatorId && !invitationOrigin) {
    if (source.file && (await source.readDocument()).totpFactors?.length) throw new Error('Cannot disable MFA on an enrolled staff authority');
    return undefined;
  }
  if (!keyFile || !source.file) throw new Error('Staff TOTP requires a private key file and managed staff authority');
  if (enrollmentOrigin && (!isStaffOrigin(enrollmentOrigin) || !loopbackOrigin(new URL(enrollmentOrigin)))) throw new Error('Staff enrollment requires an exact loopback origin');
  if (invitationOrigin && (!creatorId || !isStaffOrigin(invitationOrigin) || new URL(invitationOrigin).protocol !== 'https:')) throw new Error('Owner invitations require an exact HTTPS origin and designated creator');
  if (creatorId) {
    const doc = await source.readDocument();
    const owner = doc.operators.find(op => op.id === creatorId);
    if (!owner || (owner.role ?? 'developer') !== 'developer' || doc.ownerCreations?.some(receipt => receipt.targetId === creatorId)) throw new Error('Choose an original named owner for staff creation');
    if (!enrollmentOrigin && !invitationOrigin) throw new Error('Configure an enrollment origin for owner invitations');
  }
  const bound=(await source.read()).filter(op=>op.ownerLogin);
  if(bound.length&&!identity || identity && (!invitationOrigin || !creatorId || bound.some(op =>
    (op.id===creatorId)!==(op.ownerLogin?.email===identity.creatorEmail))))throw new Error('Company login requires its pinned owner and HTTPS staff host');
  return new StaffTotp(source.file, source, await readStaffTotpKey(keyFile), enrollmentOrigin, creatorId, invitationOrigin,identity);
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
  constructor(private readonly file: string, private readonly source: OperatorSource, private readonly key: Buffer, readonly enrollmentOrigin?: string,
      readonly creatorId?: string, readonly invitationOrigin?: string, readonly identity?: OwnerIdentity) {}

  canInvite(operator: PlatformOperator) {
    return this.creatorId === operator.id && (operator.role ?? 'developer') === 'developer' && !operator.readOnlyReviewer;
  }

  async issueInvitation(document: StaffDocument, id: string, now: number) {
    const seed = randomBytes(20);
    const enrollmentExpiresAt = now + enrollmentDuration;
    const qr = await QRCode.toDataURL(authenticator(id, seed).toString(), { width: 320 });
    document.totpFactors = (document.totpFactors ?? []).filter(f => f.operatorId !== id);
    document.totpFactors.push({ operatorId: id, invited: true, encryptedSeed: seal(this.key, id, seed), enrollmentExpiresAt, lastStep: null, failures: [] });
    return { qr, enrollmentExpiresAt };
  }

  // Reject stale or invalid factors locally before making any company login
  // request. Only the second, locked verification may commit a successful step.
  async preflight(operator: PlatformOperator, code: unknown, enrollment: boolean | 'invitation'): Promise<Check> {
    return withLock(this.file, async () => {
      const document = await this.source.readDocument();
      const result = this.consume(document, operator, code, enrollment, Date.now());
      if (result.kind === 'rejected') await atomicReplace(this.file, serializeStaffDocument(document));
      return result;
    }, 2000);
  }

  async check(operator: PlatformOperator, code: unknown, enrollment: boolean | 'invitation', now = Date.now(), binding?:{email:string;subjectHash:string}): Promise<Check> {
    return withLock(this.file, async () => {
      const document = await this.source.readDocument();
      const result = this.consume(document, operator, code, enrollment, now);
      if (result.kind==='accepted' && binding) {
        const current=document.operators.find(op=>op.id===operator.id)!;
        if(!this.identity || (current.role??'developer')!=='developer' ||
          (enrollment==='invitation' ? !current.ownerLogin || !('invitationHash' in current.ownerLogin) || current.ownerLogin.email!==binding.email :
            enrollment || !this.canInvite(current) || current.ownerLogin || this.identity.creatorEmail!==binding.email) ||
          document.operators.some(other=>other.id!==current.id && other.ownerLogin &&
            (other.ownerLogin.email===binding.email || 'subjectHash' in other.ownerLogin && other.ownerLogin.subjectHash===binding.subjectHash)))return {kind:'rejected'};
        current.ownerLogin=binding;
        current.token=randomBytes(32).toString('base64url');
        queueStaffAudit(document,{actorId:current.id,action:'owner.company_linked',targetId:current.id,
          reason:'Confirmed company identity and independent staff factor',details:{status:'active'}},now);
      }
      if (result.kind !== 'limited') await atomicReplace(this.file, serializeStaffDocument(document));
      return result;
    }, 2000);
  }

  // The caller holds the authority lock and must persist failures as well as successes.
  consume(document: StaffDocument, operator: PlatformOperator, code: unknown, enrollment: boolean | 'invitation', now: number): Check {
      const current = document.operators.find(candidate => candidate.id === operator.id);
      const factor = document.totpFactors?.find(candidate => candidate.operatorId === operator.id);
      if (!current || operatorFingerprint(current) !== operatorFingerprint(operator) || !factor ||
          (enrollment === 'invitation' && !factor.invited) ||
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
        return { kind: 'rejected' };
      }
      factor.lastStep = step;
      factor.failures = [];
      if (enrollment) {
        factor.enrollmentExpiresAt = null;
        delete factor.invited;
        queueStaffAudit(document, { actorId: operator.id, action: 'staff.totp_enrolled', targetId: operator.id, reason: 'Confirmed the staged authenticator', details: { status: 'active' } }, now);
      }
      return { kind: 'accepted', factor: factor.encryptedSeed };
  }
}

export async function stageStaffTotp(file: string, key: Buffer, operatorId: string, output: string, reason: string, reset = false, now = Date.now()) {
  const changeReason = validateStaffHandover(file, output, reason);
  return withLock(file, async () => {
    const document = parseStaffDocument(await readPrivateFile(file));
    const operator = document.operators.find(item => item.id === operatorId);
    if (!operator) throw new Error('Select an existing named staff account');
    if (operator.ownerLogin && 'invitationHash' in operator.ownerLogin) throw new Error('Reissue a pending owner invitation from the creator console');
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
