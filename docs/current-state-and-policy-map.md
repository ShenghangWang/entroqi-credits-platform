# Credits source and policy map

Organized12 November 2026. This is the current standalone implementation/status authority and document library. [AGENTS](../AGENTS.md) owns agent behavior; [first-web readiness](first-web-release-readiness.md) owns finance workflow and remaining activation gates. Existing task specs are bounded execution records, not another company backlog.

For authorized Entroqi maintainers, the [Entroqi master guide](https://github.com/ShenghangWang/ai-native-simulation-platform/blob/main/docs/plan-index.md) routes company work here. Credits service deployment and recovery procedures are in [the local service runbook](deployment.md).

## Resume baseline and evidence

**15 December 2026 restricted staff connection, PR 7.** A restricted MySQL rehearsal exposed a failed policy confirmation. The [revised transaction contract](integration-contract.md#staff-database-permissions-for-referral-changes) keeps payment and identity rows read-only for staff. It preserves exclusive locks for the reviewer’s own writes and rejects losing edits to the same revision. Type checks, lint, server build, 194 unit tests, migration replay and 88 isolated MySQL tests passed. The [staff database checks](deployment.md#staff-database-verification) passed with disposable accounts and no schema-wide grants. The real staff UI exercised both switches, gifts, owner enrollment, pricing and audit after restart. A competing refund blocked a synthetic clearance. No transfer occurred.

**15 December 2026 direct referral candidate, PR 7.** The [referral contract](integration-contract.md#referral-rewards-and-direct-commissions) and [console](company-console.md) separate a customer’s personal commission eligibility from the eligibility assigned to new direct invitees. Owners can review and override the former. An invitee setting applies at registration for one generation. Neither change rewrites past awards. The customer summary contains aggregate amounts and waiting dates. Release requires refund finality as well as the hold period. The service records manual settlement and makes no transfers. Keep member commissions disabled pending review.

A sale that passed its margin check using the smaller post-commission base reproduced a pricing error. The final calculator checks the actual discounted charge, reserves fees on that amount and deducts the commission before enforcing the contribution target. The new regression rejected the shortfall and accepted an exact boundary after a rate revision. Type checking, lint, 194 unit tests, both builds, migration replay, 87 isolated MySQL tests, both original console browser suites, production dependency audits and Compose validation passed locally. The browser suites used disposable identities. See [PR 7](https://github.com/ShenghangWang/entroqi-credits-platform/pull/7) for exact hosted revisions. Earlier counts below describe their own source versions.

**15 December 2026 feature coverage correction.** The [feature contract](integration-contract.md#product-feature-coverage) distinguishes the access basis from the actual feature set. The comparison ZIP requires a current paid subscription. Historical and trial access retain their existing rights. Each Atlas trial covers only its own protected content. The regression reproduced a trial incorrectly listing the ZIP, then verified the free → trial → subscription → refund transition. Type checking, lint, 195 unit tests, both builds, migrations twice, 69 isolated MySQL tests, both Vue browser suites, production dependency audits and both Compose configurations passed locally. The Vue build matched [the earlier verification](https://github.com/ShenghangWang/entroqi-credits-platform/actions/runs/49348079247). Use separate hosted evidence for this service revision.

**15 December 2026 candidate, PR 7.** The [staff-only entry point](../src/staff-server.ts) requires managed MFA, an exact HTTPS host and a designated original creator. [Owner invitations](company-console.md#named-owner-invitations) require a fresh factor and issue a one-time credential and short-lived QR. Other owners keep their pricing scopes. [Bundle review](bundle-pricing-plan.md#console-review-and-application-access) uses separate draft and published previews, guards cost and revision changes and preserves withdrawal. Feature coverage is derived from the authenticated app. Trial eligibility is per company identity and product across intervals.

Local validation passed type checking, lint, 194 unit tests, both builds, migration replay, 68 tests on isolated MySQL and both original Vue browser suites. The browser verified a disposable invited owner, direct-link denial of creation for that owner, and separate price-draft and publication history. Check the exact hosted revision before release. These results confer no live merchant, publication or customer entitlement.

The public dependency candidate [PR 5](https://github.com/ShenghangWang/entroqi-credits-platform/pull/5) updates the Fastify Static `glob` override. Verification passed on `bf32e208c72269fad0e4cd0af5f863fbd6ec1c75`. Check the PR and the fetched branch before selecting source. [Credits verification](https://github.com/ShenghangWang/entroqi-credits-platform/actions/runs/46725391092)

The [4 December finance workflow rehearsal](first-web-release-readiness.md#finance-workflow-rehearsal-4-december-2026) records the disposable MySQL and original-console checks on that same runtime revision, along with the remaining merchant gates.

The [restricted website payment candidate](first-web-release-readiness.md#restricted-website-payment) adds durable Alipay orders and signed callback, query and full-refund handling through the existing settlement writers. The private runtime mounts these routes only with explicit configuration. Local tests covered the SDK signature boundary, actual MySQL, recovery after provider failure, manual renewal and refund replay. The first production configuration now requires a [single authorized purchase](integration-contract.md) and has a closed mode for settlement and investigation. Disposable MySQL checks covered five competing acceptances, same-key retries, a lost cashier response, callback replay, restart and refund. Manual renewal remains a sandbox test. A selected merchant, production transaction and payout remain separate observations.

On 14 December the service source at `dac6f5d697b83bf22bae65e6f7261fae4e969ed2` passed local type, lint, build, 193 unit and 66 isolated MySQL checks. A clean installation with the refreshed development lock repeated those checks, applied migrations twice and passed the original pricing and owner browser suites. All 41 changed lock entries were development-only. The compiled server and the console built in production mode each matched their pre-refresh counterparts byte for byte. The root dependency audit returned zero advisories. Hosted evidence for earlier staff builds covers those revisions only.

At the fetched November 12 inventory, integrated main is `578a396e21949c0b1f1af7158e93d2e9aaefc45f`, with backend and original `back-office/` together. Its tracked runtime tree equals the compatible company pin `ffa9239`. No open runtime PR was observed; this guidance organization is a documentation-only branch/descendant. Refresh actual heads/PRs/local changes/stashes/worktrees before choosing source. Do not interpret this dated snapshot as permission to overwrite later unique work or retire retained refs.

The original console history through `64275f2` is already imported without squashing; the old standalone repository is a provenance archive. Reuse the maintained original UI and policies. The original extraction commit and manifests retain provenance; never rerun extraction over adaptations or start another console/auth/billing implementation.

Existing [main validation41842809609](https://github.com/ShenghangWang/entroqi-credits-platform/actions/runs/41842809609), [dependency review](verification/dependency-review-2026-11-04.md) and dated records below identify their tested source. The November 10 company review also exercised this unchanged Credits runtime (186 unit/64 MySQL tests and original-console workflows); private coordination artifacts stay in their owning private repository. These are dated results, not November 12 reruns. Reuse only matching source/dependency/configuration/schema/harness/environment evidence. New live service operation requires its own actual observations.

## Mounted, retained and gated behavior

| Policy/feature | Owning implementation | Current standalone distinction |
| --- | --- | --- |
| Owner and administrator scopes | `src/back-office/account-creation-policy.ts`, `back-office/src/policies/` | Company customers self-register. The former agent role and delegated customer signups have no active authority. Retain historical ledgers. |
| Staff sessions and scopes | `operator-source.ts`, `operators.ts`, `routes.ts`, `data.ts`, `staff-totp.ts` | HTTPS requires TOTP, live authority and per-application permissions. Review-only access has no write authority. |
| Independent owners and important-action history | `staff-administration.ts`, `administration-routes.ts`, `audit-trail.ts` | Implemented reauthentication, protected authority/outbox and attributed before/after price/bundle history |
| Owner credential/email recovery | `owner-recovery*.ts`, protected CLI and mail port | Implemented preparation; actual enrollment/sender/recovery operations require qualification |
| Calculator, four subscription periods and trials | `pricing/`, original pricing page | Implemented draft/review/publish/withdrawal and app/customer/calendar contracts; business terms remain operator-reviewed; no new permanent sales |
| Exact-combination discounts and per-app rights | `bundle-rules.ts`, `bundle-service.ts` | Implemented cost floors, immutable quotes, atomic fixture fulfilment/refund and ordinary per-app rights; real collection remains gated |
| Late settlement versus company closure | `pricing/commercial-service.ts`, lifecycle transactions | Current customer status checked under the same locks; delayed paid events cannot create rights after closure; retained refund/replay does not resurrect access |
| Direct referrals, discount months and payouts | [Contract](integration-contract.md#referral-rewards-and-direct-commissions), `src/referrals/` and `ReferralControls.vue` | Two independent customer settings. Keep the referral service unconfigured and commissions disabled until reviewed. |
| Grants and service credits | `benefits.ts`, `meter.ts` and `SubscriptionBenefits.vue` | Product-scoped access, explicit delegation and separate monthly usage budgets. No automatic charge. |
| Legacy point adjustments and settlements | Historical domain services and tests | The production service exposes no legacy money operations. |

The frontend displays actual server capabilities. Browser-local switches are not saved company policy; disabled controls and forged requests must remain unavailable/server-denied. The production entry point is the authenticated private service, not historical caller-identity/payment builders. Company signup, product roles, financial staff and paid rights remain separate; membership, wallet balance and referral status confer no paid rights.

## Document library and ownership

| Need | Stable reference |
| --- | --- |
| Current owner workflow and release gates | [First-web readiness](first-web-release-readiness.md) |
| Identity and financial service boundaries | [Integration contract](integration-contract.md), [service boundaries](architecture/service-boundaries.md) |
| Subscription/trial/calendar rules and calculator | [Offers and console](flexible-offers-and-console.md), [subscription periods](subscription-periods.md), [cost/margin policy](architecture/paid-offer-margin.md) |
| Exact-set bundle rules and reuse | [Bundle contract](bundle-pricing-plan.md) |
| Original frontend ownership/provenance | [Console README](../back-office/README.md), [console AGENTS](../back-office/AGENTS.md), [reuse record](full-back-office-reuse.md) |
| Operator sessions and capabilities | [Company console](company-console.md), [owners/audit](owner-administration-and-audit.md) |
| Deployment, data and recovery commands | [Deployment](deployment.md), [credential recovery](developer-account-recovery.md), [email recovery](owner-email-recovery.md), [migrations](../migrations/README.md) |
| Verification scope and running cost | [CI policy](ci-policy.md), source-specific `verification/` records |
| Existing bounded specifications | [B02/B03 identity](tasks/B02-B03-private-identity.md), [B03/B05 lifecycle](tasks/B03-B05-lifecycle-financial-hardening.md), [PR01 pricing](tasks/PR01-operator-pricing-and-costs.md); reconcile with mounted state before selecting remaining work |
| Historical integration/extraction rationale | [Registration sequence](company-integration-plan.md), [original host-app executable plan](reusable-credits-console-executable-plan.md), [extraction evidence](verification/extraction-2026-10-23.md) |

Keep status here, actual activation decisions/gates in first-web readiness, commands in runbooks and dated results in verification. Do not append a new global queue to each document. Historical `phase complete`, prices, missing-feature lists and next tasks retain their original dates; later subscription/source-consolidation decisions supersede them. Preserve original financial rules and already-paid rights while enforcing current server scope.

## Preserve and qualify changes

Public source is owner-authorized; operational credentials/data and private Simulation/Atlas source/research/logs remain private. Do not copy private company coordination records into this public repository. Use reviewed service contracts, not cross-product SQL or another auth store. Keep original console/history, both lockfiles, schema/financial history and source/role boundaries intact.

For guidance-only changes verify links/anchors, authority/current-history labels and source/lock/schema/policy preservation. Reuse dated matching runtime results instead of repeating unchanged MySQL/browser/container suites. For changed source/config/dependencies/migrations/financial behavior retain the full applicable existing checks, with sequential disposable DB fixtures. Runtime promotion and live merchant/provider/sender/host/off-host-restore/device acceptance are separate from a documentation edit. No new spending, source-visibility change, price publication or feature activation is inferred.
