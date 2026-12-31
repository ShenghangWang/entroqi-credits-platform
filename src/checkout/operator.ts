import { loadEnv } from '../config/env.js';
import { createDatabase } from '../db/pool.js';
import { orderNumberPattern } from './alipay.js';
import { configuredAlipay } from './runtime.js';

const [action, orderNo, ...extra] = process.argv.slice(2);
if (action !== 'inspect' && action !== 'recover' && action !== 'refund' && action !== 'confirmFinality' ||
    !orderNo || !orderNumberPattern.test(orderNo) || (action==='confirmFinality'?extra.length!==1:extra.length!==0)) {
  console.error('Usage: checkout/operator inspect|recover|refund <merchant order number> or confirmFinality <merchant order number> <closed-refund-review-reference>');
  process.exit(2);
}
const env = loadEnv(), db = createDatabase(env);
try {
  const runtime = configuredAlipay(db, env);
  if (!runtime) throw new Error('Alipay checkout is disabled');
  if (action === 'inspect') console.log(JSON.stringify(await runtime.orders.inspect(orderNo)));
  else if(action==='confirmFinality')console.log(JSON.stringify({action,mode:runtime.orders.mode,state:await runtime.orders.confirmFinality(orderNo,extra[0]!)}));
  else console.log(JSON.stringify({ action, mode: runtime.orders.mode, state: await runtime.orders[action](orderNo) }));
} catch {
  console.error('Alipay operator action blocked or requires verified provider reconciliation');
  process.exitCode = 1;
} finally { await db.close(); }
