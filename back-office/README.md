# Original Credits back office

Read the parent [AGENTS](../AGENTS.md) and [source/policy map](../docs/current-state-and-policy-map.md) before work. This README owns console build/use details, not a second status/backlog. Compare current/pending source and reuse matching dated verification before rebuilding unchanged UI for a documentation task.

The original Vue/Naive UI/ECharts console is the frontend of this Credits project. Develop it here in `back-office/`; the former `ShenghangWang/entroqi-credits-back-office` repository is a provenance archive after consolidation, not a second implementation queue. Public source was explicitly authorized by the owner on 4 November 2026. Operator credentials, databases and runtime staff access remain private.

The complete original history through `64275f2b9f576c5a7df2ca87127e1d72ef09dc75` is retained as ancestors, without squashing. The initial imported tree exactly matches that source. Original hashes and extraction provenance remain in `reuse-manifest.json`; never rerun extraction over maintained adaptations. No UI, charts, tables, forms, roles or policy helpers are replaced.

## Build and use

From the Credits repository root, use Node 24.19.0 and both existing committed lockfiles:

```sh
npm ci --ignore-scripts
npm run install:console
npm run build
```

For frontend-only iteration, run `npm run build:console` at the root or `npm run build` in this directory. Configure local `CREDITS_CONSOLE_DIRECTORY` to the absolute `back-office/dist` directory, then open `/back-office`. The container sets this path to its included build. The service owns staff HttpOnly sessions and bounded immutable static delivery. Never put credentials in source or browser storage.

The [daily operations guide](../docs/company-console.md#daily-operations) covers the shared navigation, compact phone menu, dashboard and payment history. **定价与收费方案** opens the monthly and annual prepaid terms of one membership for authorized owners. On the dedicated staff server **历史方案** is read-only. The reusable standalone server preserves the separate product editor. Keep utility pages and permission checks in this same layout.

## Preserved policies and actual capabilities

[The policy map](../docs/current-state-and-policy-map.md) connects the original UI to current authority. The active console supports owners and admins. Referral participants use customer identity and have no staff login. See [the two independent eligibility settings](../docs/company-console.md#referral-and-subscription-controls) for the owner and admin controls. Preserve past accounting records and the original source history. Named-owner creation has separate reauthentication and audit.

## Verification

Root CI builds and audits both pieces. From the Credits root, against only an explicitly disposable test schema:

```sh
npm run verify:pricing-ui -- --console-directory back-office/dist
npm run verify:owners-ui -- --console-directory back-office/dist
```

Simulation’s private `company:verify` uses the console under its pinned Credits checkout and retains the existing company/API/browser workflows at root and `/simulation/`. Do not run database fixtures in parallel or against production. Source publication does not deploy a service or qualify actual host/mail/AI/merchant/device operations.
