# Documentation dependency security update

## 1 December 2026 release check

The backend production audit flagged the pinned `glob@14.0.2` under `@fastify/static`. The original console production audit passed. The upstream fix is available in 14.0.6. Keep the override scoped to `@fastify/static` and verify the locked install, production audits and existing OpenAPI asset tests with the patched package. [Upstream advisory](https://github.com/advisories/GHSA-qxr8-q827-836c)

The 14.0.6 candidate passed clean lockfile installs on Node 24.19.0, type checking, lint, all 186 unit tests and both builds. The tests covered the OpenAPI document, Swagger UI and its static JavaScript. The backend and console production audits both reported zero advisories.

## 4 November 2026 review

The first reviewed company CI run41681144738 stopped at the unchanged production audit. Investigation reproduced the finding locally: Swagger UI6.1.2 → Fastify Static10.1.7 → glob13.0.6/minimatch10.2.6. The original API compatibility harness uses the plugins; production private routes remain separately guarded. Do not downgrade Swagger/Fastify or suppress the audit.

Before implementation, reviewed the upstream [glob advisory](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4), [minimatch advisory](https://github.com/advisories/GHSA-g3hv-75wg-m249), [patched glob release](https://github.com/isaacs/node-glob/releases/tag/v14.0.2), and installed Fastify Static's actual `glob(pattern, options)` call. The patched glob14.0.2 preserves that API and supports the pinned Node24 runtime. The current upstream Static10.1.8 still declares glob13, so a scoped npm override is required until upstream adopts the patched major. Its normal lockfile resolution is minimatch11.0.4, above the advisory's patched11.0.1 minimum. The reused glob/minimatch/path-scurry dependencies retain their permissive BlueOak license; no replacement implementation is added.

Retain both original OpenAPI plugins and all CI gates. Add actual documentation HTML/JSON/static-asset compatibility checks, then repeat frozen install, production audit, types/lint/unit/build, real MySQL and coordinated browser checks. No permanent audit exception or new framework is introduced. This record identifies the failed initial run; only the subsequent matching successful full run qualifies the revised source.

## Original-console asset delivery review

The successful CodeQL execution still reports seven findings in the original static adapter: six unbounded request-time file-read warnings and one request-derived asset-path warning. A green analysis job is not a clean result. The existing basename expression excludes traversal separators, but the adapter still follows filesystem links and repeatedly reads files on unauthenticated requests.

Before changing that adapter, inspected the installed maintained Fastify Static implementation: it can enumerate files at startup, but still delegates delivery to request-time filesystem access and follows links during enumeration. Keep it for the existing OpenAPI compatibility harness. For this narrow immutable compiled-console boundary, adapt the existing Node file reader into a bounded startup snapshot instead of adding a generic file server or another frontend. Admit only compiled extensions, reject links/nonregular/oversize files, cap file count/aggregate bytes, and serve exact in-memory keys. No request parameter reaches filesystem operations. Failed build validation keeps the console unavailable while preserving the private finance API. New builds require an ordinary service restart.

Test actual HTML/assets, encoded traversal, symlinks, size limits and filesystem changes after startup. Repeat the original-console and coordinated browser checks, and inspect the revised CodeQL result rather than suppressing findings or removing rules.

Run41684142443 confirms the seven request-handler findings were removed; its remaining warning classified Fastify's one-time `onReady` hook as a request handler. Source review confirms this callback runs once before listening. Make the initialization explicit in the already-awaited async service construction instead, preserving the same fail-closed behavior and avoiding ambiguity about when the filesystem may be read. No alert dismissal or query suppression is used.
