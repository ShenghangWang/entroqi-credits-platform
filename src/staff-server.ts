import { loadEnv } from './config/env.js';
import { createDatabase } from './db/pool.js';
import { buildStaffApp } from './staff-app.js';

const env = loadEnv();
if (env.host !== '127.0.0.1' || env.nodeEnv !== 'production' || !process.env.CREDITS_STAFF_INVITATION_ORIGIN) {
  throw new Error('Dedicated staff service requires loopback and an explicit HTTPS invitation origin');
}
const database = createDatabase(env);
const app = await buildStaffApp(database, process.env.CREDITS_PLATFORM_OPERATORS_FILE ?? '');
const stop = async () => { await app.close(); await database.close(); };
process.once('SIGTERM', () => { void stop(); });
process.once('SIGINT', () => { void stop(); });
await app.listen({host:env.host,port:env.port});
