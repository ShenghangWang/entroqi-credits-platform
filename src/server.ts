import { parsePricingOperators } from "./pricing/routes.js";
import { buildPrivateApp, parseCredentials } from "./private-api.js";
import { loadEnv } from "./config/env.js";
import { createDatabase } from "./db/pool.js";
import { registerIdentityNamespaces } from './customer/identity-namespaces.js';
import { CompanyRegistry } from './company/registry.js';
import { parsePlatformOperators } from './company/routes.js';
import { buildAlipayCallback, configuredAlipay } from './checkout/runtime.js';

const env = loadEnv();
const credentials = parseCredentials(process.env.CREDITS_SERVICE_CREDENTIALS ?? "[]");
const db = createDatabase(env);
const alipay = configuredAlipay(db, env);
await new CompanyRegistry(db).validateCredentials(credentials);
if (!credentials.some(c => c.identityMode === 'company')) await registerIdentityNamespaces(db, credentials);
const app = await buildPrivateApp(db, credentials, parsePricingOperators(process.env.CREDITS_PRICING_OPERATORS ?? "[]"), parsePlatformOperators(process.env.CREDITS_PLATFORM_OPERATORS ?? '[]'), process.env.CREDITS_PLATFORM_OPERATORS_FILE, alipay?.orders);
const callback = alipay && buildAlipayCallback(alipay.orders, alipay.callbackPath);
let shutdownPromise: Promise<void> | null = null;

async function shutdown(signal: string): Promise<void> {
  shutdownPromise ??= (async () => {
    app.log.info({ signal }, "shutting down");
    await callback?.close();
    await app.close();
    await db.close();
  })();

  await shutdownPromise;
}

function handleSignal(signal: "SIGINT" | "SIGTERM"): void {
  void shutdown(signal)
    .then(() => {
      process.exit(0);
    })
    .catch((error: unknown) => {
      app.log.error({ error, signal }, "shutdown failed");
      process.exit(1);
    });
}

process.on("SIGINT", () => handleSignal("SIGINT"));

process.on("SIGTERM", () => handleSignal("SIGTERM"));

try {
  if (alipay && callback) await callback.listen({ host: '127.0.0.1', port: alipay.port });
  await app.listen({ host: env.host, port: env.port });
} catch (error) {
  await shutdown('startup failed');
  throw error;
}
