import {ownerEmail, validInvitationPassword, matchesOwner, invitationHash} from './company-owner.js';
import { randomUUID, randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { atomicReplace, withLock } from './credential-maintenance.js';
import { readPrivateFile, operatorFingerprint } from './operator-source.js';
import { parseStaffDocument, serializeStaffDocument, type StaffDocument, type StaffAuditEvent } from './staff-document.js';
import type { PlatformOperator } from './operators.js';
import { BadRequestError, ConflictError, ForbiddenError } from '../domain/errors.js';
export const equalCredential=(a:string,b:string)=>timingSafeEqual(createHash('sha256').update(a).digest(),createHash('sha256').update(b).digest());
export function queueStaffAudit(document:StaffDocument,event:Omit<StaffAuditEvent,'id'|'at'>,now=Date.now()) {
 const pending=document.auditOutbox??=[];if(pending.length>=64)throw new Error('Staff audit outbox full; restore audit storage before changing security state');
 const row={id:randomUUID(),at:now,...event};pending.push(row);return row;
}

import type { StaffTotp } from './staff-totp.js';
import { DomainError } from '../domain/errors.js';

export interface CreateOwnerInput {
  idempotencyKey: string;
  username: string;
  email?: string;
  initialPassword?: string;
  displayName: string;
  currentCredential: string;
  code: string;
  reason: string;
  mode: 'create' | 'replace-reviewer' | 'reissue';
  confirmed: boolean;
}
const clean = (s: string, min: number, max: number) =>
  typeof s === 'string' && s.trim().length >= min && s.length <= max && ![...s].some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);

export async function createOwner(file: string, actor: PlatformOperator, input: CreateOwnerInput,
  proof: { totp: StaffTotp; factor: string }, reserved: string[] = []) {
  if (!proof.totp.canInvite(actor)) throw new ForbiddenError('无权创建所有者。');
  if (!input || !/^[a-f0-9-]{36}$/.test(input.idempotencyKey) || !/^[A-Za-z0-9_-]{3,64}$/.test(input.username) ||
    !clean(input.displayName, 1, 80) || !clean(input.reason, 8, 300) || !['create','replace-reviewer','reissue'].includes(input.mode) ||
    input.confirmed !== true || typeof input.currentCredential !== 'string' || !/^\d{6}$/.test(input.code)) {
    throw new BadRequestError('请核对账号、姓名、验证码和操作原因，并确认授权。');
  }
  const identity=proof.totp.identity;
  const email=ownerEmail(input.email);
  let pending:{email:string;invitationHash:string}|undefined;
  if(identity) {
    if(!email || email===identity.creatorEmail || !validInvitationPassword(input.initialPassword) ||
        input.initialPassword===input.currentCredential || input.currentCredential===actor.token ||
        input.currentCredential.length<10 || !actor.ownerLogin ||
        !('subjectHash' in actor.ownerLogin) || reserved.includes(input.currentCredential) ||
        reserved.includes(input.initialPassword) || input.initialPassword===actor.token)
      throw new ForbiddenError('请核对公司账号密码、受邀邮箱和独立的临时密码。');
    const before=await proof.totp.preflight(actor,input.code,false);
    if(before.kind==='limited')throw new DomainError('验证次数过多，请稍后重试。','limited');
    if(before.kind!=='accepted'||before.factor!==proof.factor || !await matchesOwner(actor,input.currentCredential,identity))
      throw new ForbiddenError('请核对公司账号密码、受邀邮箱和独立的临时密码。');
    pending={email,invitationHash:await invitationHash(input.initialPassword)};
  } else if(actor.ownerLogin || input.email!==undefined || input.initialPassword!==undefined) {
    throw new BadRequestError('公司账号登录尚未配置。');
  }
  return withLock(file, async () => {
    const doc = parseStaffDocument(await readPrivateFile(file));
    const current = doc.operators.find(op => op.id === actor.id);
    const active = doc.totpFactors?.find(f => f.operatorId === actor.id && f.enrollmentExpiresAt === null);
    if (!current || !proof.totp.canInvite(current) || !active || active.encryptedSeed !== proof.factor ||
        operatorFingerprint(current) !== operatorFingerprint(actor) || (!identity && !equalCredential(current.token, input.currentCredential)) ||
        doc.ownerCreations?.some(row => row.targetId === actor.id)) {
      throw new ForbiddenError('请使用原所有者的有效会话和凭证。');
    }
    const { username, mode, idempotencyKey } = input;
    const displayName = input.displayName.trim(), reason = input.reason.trim();
    if ([...doc.operators.map(op => op.token), ...reserved, input.code, input.currentCredential,...(input.initialPassword?[input.initialPassword]:[])].some(secret => displayName.includes(secret) || reason.includes(secret) || username.includes(secret) || email?.includes(secret))) {
      throw new BadRequestError('请勿在账号、姓名或记录中填写凭证或验证码。');
    }
    const requestHash = createHash('sha256').update(JSON.stringify({ username, displayName, reason, mode, email })).digest('hex');
    const prior = doc.ownerCreations?.find(row => row.actorId === current.id && row.key === idempotencyKey);
    if (prior) {
      if (prior.requestHash !== requestHash) throw new ConflictError('重复请求与原操作不一致。');
      return { ownerId: prior.targetId, eventId: prior.eventId, replayed: true as const };
    }
    const now = Date.now();
    const target = doc.operators.find(op => op.id.toLowerCase() === username.toLowerCase());
    if(pending && (doc.operators.some(op=>op.id!==username && op.ownerLogin?.email===email) ||
        mode==='reissue' && target?.ownerLogin?.email!==email))throw new ConflictError('受邀邮箱已使用或与原邀请不符。');
    const factor = doc.totpFactors?.find(f => f.operatorId === target?.id);
    if (mode === 'create' ? target || doc.operators.length >= 16 :
        !target || target.id !== username || target.id === current.id || (mode === 'replace-reviewer'
          ? !target.readOnlyReviewer || !!factor || doc.ownerCreations?.some(row => row.targetId === username)
          : !factor?.invited || !factor.enrollmentExpiresAt || factor.enrollmentExpiresAt > now ||
            target.displayName !== displayName || !doc.ownerCreations?.some(row => row.targetId === username && row.actorId === current.id))) {
      throw new ConflictError('账号已存在、名额已满或邀请状态已改变。请刷新核对。');
    }
    const checked = proof.totp.consume(doc, current, input.code, false, now);
    if (checked.kind === 'limited') throw new DomainError('验证次数过多，请稍后重试。', 'limited');
    if (checked.kind !== 'accepted') {
      await atomicReplace(file, serializeStaffDocument(doc));
      throw new ForbiddenError('请使用验证器中尚未使用的新验证码。');
    }
    const credential = randomBytes(32).toString('base64url');
    if ([...reserved, ...doc.operators.map(op => op.token)].some(token => equalCredential(token, credential))) {
      throw new ConflictError('无法签发独立凭证，请重试。');
    }
    const created: PlatformOperator = { id: username, displayName, token: credential, role: 'developer', ...(pending?{ownerLogin:pending}:{}),
      applications: [...current.applications], ...(current.pricingPermissions ? { pricingPermissions: [...current.pricingPermissions] } : {}) };
    if (target) doc.operators[doc.operators.indexOf(target)] = created;
    else doc.operators.push(created);
    const invitation = await proof.totp.issueInvitation(doc, username, now);
    const event = queueStaffAudit(doc, { actorId: current.id,
      action: mode === 'reissue' ? 'owner.invitation_reissued' : 'owner.created', targetId: username, reason,
      details: { displayName, applications: created.applications, pricingPermissions: created.pricingPermissions ?? [],
        previousStatus: mode, status: 'pending' } }, now);
    // Keep one authority receipt per owner. The complete event history remains in the audit log.
    doc.ownerCreations = (doc.ownerCreations ?? []).filter(receipt => receipt.targetId !== username);
    doc.ownerCreations.push({ key: idempotencyKey, actorId: current.id, requestHash, targetId: username, eventId: event.id });
    await atomicReplace(file, serializeStaffDocument(doc));
    return { ownerId: username, eventId: event.id, replayed: false as const, ...(pending?{email:pending.email}:{credential}), ...invitation };
  }, 2000);
}
