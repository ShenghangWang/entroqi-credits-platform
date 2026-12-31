import type { Database, DatabaseClient } from '../db/pool.js';
import { ConflictError } from '../domain/errors.js';

// Staff may append a revision but cannot rewrite policy history. Shared locking
// reads keep the dependency rows stable. The (scope, revision) unique key
// arbitrates concurrent inserts, including two first writes to an empty scope.
export async function policyWrite<T>(db: Database, change: (client: DatabaseClient) => Promise<T>) {
  try {
    return await db.withTransaction(change);
  } catch (error) {
    // Rollback has already removed the losing edit, its audit and idempotency
    // entry. The operator must check the current values before trying again.
    if (error instanceof Error && 'code' in error &&
        (error.code === 'ER_LOCK_DEADLOCK' || error.code === 'ER_DUP_ENTRY')) {
      throw new ConflictError('设置已发生冲突，请刷新后重新核对。');
    }
    throw error;
  }
}
