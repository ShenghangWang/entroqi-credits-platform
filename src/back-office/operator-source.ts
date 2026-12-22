import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import type { PlatformOperator } from './operators.js';
import { parseStaffDocument, type StaffDocument } from './staff-document.js';

// File-mode credentials come only from this authoritative secret file. Never
// fall back to an old environment credential after a rotation or read failure.
export interface OperatorSource { read(): Promise<PlatformOperator[]>; readDocument(): Promise<StaffDocument>; managed: boolean; file?: string; reservedTokens?: string[] }
export async function readPrivateFile(path: string): Promise<string> {
  if (!isAbsolute(path)) throw new Error('Private credential path must be absolute');
  for (let attempt = 0; attempt < 3; attempt++) {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink > 1 || stat.size > 65_536 || (stat.mode & 0o077) !== 0 ||
          typeof process.getuid === 'function' && stat.uid !== process.getuid()) throw new Error('Private credential file must be owner-only, regular and bounded');
      // A concurrent atomic replacement can unlink the inode between open and stat.
      if (stat.nlink === 1) return await handle.readFile('utf8');
    } finally { await handle.close(); }
  }
  throw new Error('Private credential file changed during the read');
}
export function createOperatorSource(initial: PlatformOperator[], file?: string, reservedTokens: string[] = []): OperatorSource {
  const validate = (rows: PlatformOperator[]) => {
    if (rows.some(row => reservedTokens.includes(row.token))) throw new Error('Platform operator credentials must be separate from application credentials');
    return rows;
  };
  validate(initial);
  const readDocument = async (): Promise<StaffDocument> => {
    const document = file ? parseStaffDocument(await readPrivateFile(file)) : { schemaVersion: 1 as const, operators: structuredClone(initial) };
    validate(document.operators);
    return document;
  };
  return {
    managed: Boolean(file), reservedTokens,
    ...(file ? { file } : {}),
    readDocument,
    async read() { return (await readDocument()).operators; },
  };
}
export function operatorFingerprint(operator: PlatformOperator): string {
  const identity:unknown[]=[operator.id,operator.token,operator.role ?? 'developer',[...operator.applications].sort(),operator.subject ?? null];
  if(operator.pricingPermissions)identity.push([...operator.pricingPermissions].sort());
  if(operator.displayName!==undefined)identity.push(['displayName',operator.displayName]);
  if(operator.ownerLogin)identity.push(['ownerLogin',operator.ownerLogin.email,
    'subjectHash' in operator.ownerLogin ? operator.ownerLogin.subjectHash : operator.ownerLogin.invitationHash]);
  if(operator.readOnlyReviewer)identity.push('readOnlyReviewer');
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

// Bounded per-client admission before credential comparison. The staff login
// selects either the trusted edge's client IP or the immediate peer address.
export class StaffLoginThrottle {
  private buckets = new Map<string, { expires: number; count: number }>();
  take(ip: string, now = Date.now()): boolean {
    for (const [key, value] of this.buckets) if (value.expires <= now) this.buckets.delete(key);
    const current = this.buckets.get(ip);
    if (current) { if (current.count >= 20) return false; current.count++; return true; }
    if (this.buckets.size >= 2048) return false;
    this.buckets.set(ip, { expires: now + 60_000, count: 1 }); return true;
  }
}
