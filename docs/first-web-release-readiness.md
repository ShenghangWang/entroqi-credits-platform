# First web release: subscription finance handoff,30October2026

## How to use this guide — 12 November 2026

This is the owner finance-workflow and real activation-gate authority. Read [AGENTS](../AGENTS.md) and the [current source/policy map](current-state-and-policy-map.md) for implemented/retained/gated state before choosing work. Use existing contracts/specs and runbooks for bounded execution/commands; do not create another company queue or rebuild implemented subscriptions/bundles/console because merchant/host evidence is still missing. Dated verification below stays tied to its source/date and was not rerun by this documentation organization. Private cross-product coordination remains in its owning repository; no private product source/logs or operational credentials belong here.

**21 December 2026, staged review.** Owners can [review a fixed monthly membership](company-console.md#review-one-monthly-membership) separately from the original product controls. The draft uses the full registered application set and an independent total. Its rates are hypothetical. No publication, active quote, grant, referral award or provider transaction follows from a draft. Before sales, qualify the accepted terms and cost floor, concurrent order exclusion, atomic delivery across the full set, legacy coverage, partial and full refund reconciliation, and rollback. Prior product tests cannot establish these results.

The existing product catalog supports monthly, quarterly, yearly and two-year subscriptions and excludes new permanent/version-license sales. For current terms read the selected installation's published revision for each product and period. Use the [revision history](company-console.md#review-a-saved-price) and the owner audit to verify the decision. A newer draft can coexist with a published price. Price publication leaves the independent checkout and payment controls unchanged. The original full Credits back office is the only finance UI: `/back-office/pricing` (**定价与收费方案**). `/v1/platform` and `/v1/pricing` redirect; their obsolete panels are deleted. Optional agents remain preserved and off by default.

## Owner and manager workflow

1. Choose Simulation Platform, Simulation Atlas or Modern AI Atlas. The Atlases are separate apps and purchase rights with a shared company identity.
2. Choose monthly, quarterly, yearly or two-year. Enter the **total CNY price for that full1/3/12/24calendar-month period**, independently from other periods/apps. New purchases do not require a licensed software version.
3. Set availability and optional free trial (off or1–365days). Thirty days is an editable suggestion. Trial eligibility is once per company identity/app across all periods. Viewing prices never starts a trial; expiry never charges automatically.
4. Use the existing itemized calculator for supplier/compute/storage/trial/AI costs, labor, FX, fees/tax/refund reserves, volume and fixed-cost assumptions. Enter costs for the selected full period. Forecasts are not recognized revenue or normalized MRR. Eligible quotes require current approved cost evidence.
5. **仅保存草稿** saves without applying changes. **审核并发布价格** opens a review showing app, period, total and availability. Supply a reason, tick the confirmation and click **确认发布价格并生效**. The server checks permissions, immutable revision, retry key and expected published head. Apps refresh published metadata within their ten-second cache.
6. To remove a period, use **停售此周期方案**, review, and **确认停售并生效**. Canceling or merely saving never withdraws it. The remaining periods keep their own prices. Re-enable through another reviewed publication. No purchased record is deleted.
7. **客户订阅记录** lists real per-customer app, interval, paid total, start/end and status, with scoped pagination. An empty installation honestly shows no contracts.

Publication affects future offers. Each verified purchase stores its accepted immutable price/terms, company issuer+subject, app, exact CNY amount, interval and UTC dates in MySQL. Calendar renewal retains its original day across short months/leap years; early renewal queues after paid coverage. Refunds stop the affected right. Price changes or withdrawals cannot shorten existing paid periods or restart trials. Staff need explicit read/write/publish permissions and app scopes; product service credentials cannot publish prices.

## Implemented and checked locally

The original Vue/Naive UI/ECharts layout, charts and staff sessions are reused. Direct referrals grant no staff access. Keep the referral credential and commission review reference absent until the customer program has passed legal, tax and cost review. The existing restricted test remains one full-price quote with no reward or commission. See [commission and settlement gates](integration-contract.md#optional-direct-member-commission). The calculator uses the existing exact-decimal backend. Additive migrations000014–000016 retain financial history and add transactional trials, quotes, receipts and indexed relational subscription contracts. Old permanent grants remain readable for historical commitments, with no new sale path.

The trusted verified-settlement writer binds quote/payment/customer/amount/period, prevents replay/conflicting or overlapping fulfillment and preserves refund outcomes. It has no public grant endpoint or permissive verifier. Fixtures do not establish a live provider integration. Original dashboard metrics read verified receipts/paid records, never fabricated sales.

Simulation and both Atlas readers/display paths accept the safe four-plan contract; the Atlas existing company study backend also serves its public offer proxy without creating another auth store. Latest Atlas research, frozen digests, notes/history and resizable inspector remain intact. See [source-bound verification](verification/subscriptions-2026-10-30.md).

## Remaining release gates

| Area | Required before activation |
| --- | --- |
| Domain, TLS and host | Owner-selected domain/region/cap; same-origin routing; private service ports; durable storage, exact-source release CI and actual hosted browser tests. |
| Company identity and recovery mail | Existing shared authority plus sender; real delivery/reset/lifecycle tests; verified owner recovery enrollment and offline recovery code. Staged email remains unverified without a sender. Protected server-admin recovery remains available. |
| Payments and renewal | Maintained provider SDK/verified adapter, merchant credentials, signed exact quote binding, callbacks/replays, refunds/reconciliation and calendar continuity. All four periods currently use **manual renewal**. No automatic mandate or post-trial charge exists. |
| Atlas paid content | Same-origin company backend and actual private catalog/access enforcement before paid content sales. Existing public research previews remain previews. |
| AI, cloud compute/storage | Approved provider/model/budget, metering, isolation, explicit consent and backup/restore qualification. A subscription never enables these implicitly. |
| Operations and acceptance | Chosen-host backups/clean restore, monitoring/support, real OS/browser/file-picker/campus checks and reviewed lessons/rights/user walkthroughs required by the existing product plans. |

New subscriptions do not promise permanent hosted software delivery. Historical signed rights and version recovery remain preserved where relevant. The private Simulation acceptance ledger and deferred/human/operational criteria are unchanged; this is verified local engineering, not a production-ready or deployed release. Separate feature PRs remain separate. No live payment, paid API call, purchase or cloud deployment occurred.

## Owner administration update31October2026

Use `/back-office/owners` for separate co-owner logins and attributed price/security records. [Owner administration](owner-administration-and-audit.md) describes explicit reauthentication/confirmation, scope inheritance, recovery and current signup-adapter limits; [verification](verification/owner-administration-2026-10-31.md) records179unit/50MySQL and actual original-Vue browser checks. Apply additive migration000017 with the full protected staff/audit backup. This preserves all deployment/payment gates above.

## Multi-app bundles, 3 November 2026

The owner now authorizes configurable exact-combination discounts. Open **定价与收费方案 → 多应用组合优惠** in the same original back office. Choose the full app set and period, enter a discount percentage, availability and review evidence, save a draft, then separately review/confirm publication. Configured combinations can be listed/reopened. To stop an offer, publish a disabled discount revision. Existing accepted quotes and paid periods remain intact. Unconfigured combinations have no extra discount. Each discounted line must still pass its original calculator review.

Consequential changes show the named operator, time, exact combination/period, reason and before/after discount in **所有者与操作记录**. Customer subscription rows retain per-app paid amount/expiry and show their aggregate bundle quote/discount. Collection remains disabled; no real business prices/discounts were chosen. See [bundle plan and SDK research](bundle-pricing-plan.md). The current company-wide release sequence is in Simulation `docs/operations/company-first-web-release-2026-11-03.md`.

## Final local evidence, 3 November 2026

Simulation verification `docs/verification/company-bundles-2026-11-03.md` records612Simulation tests,181Credits unit/62MySQL tests,51Atlas tests, original console regression, root and `/simulation/` integrated browser/API workflows, and package relocation/restore proof. Snapshot/receipt reuse and concurrent-overlap regressions pass. Production hosting/mail/AI/merchant, physical-device/user/expert and off-host restore qualification remain separate. No real prices, discounts or payments were activated.

## Finance workflow rehearsal, 4 December 2026

The qualified Credits revision `bf32e208c72269fad0e4cd0af5f863fbd6ec1c75` passed 186 unit tests and 64 MySQL integration tests against a disposable database. The original console browser checks covered the four price periods, draft and confirmed publication, named-owner audit records and publication of exact-set bundle discounts. The quote and settlement checks covered current published prices, retained accepted totals, failed and repeated payment events, separate per-app grants, refund revocation and replay after refund. [Credits runtime CI](https://github.com/ShenghangWang/entroqi-credits-platform/actions/runs/46725391092)

The rehearsal used fixture offers and trusted fixture settlement. Provider sandbox verification still requires the selected merchant adapter and credentials. Before collection opens, approve the actual prices and discounts and verify checkout creation, signed callbacks, refund handling and provider reconciliation against the accepted quote.

## Original console access and financial investigation

### Restricted website payment

Use an explicitly configured Alipay SDK adapter in the private Credits service. Persist one merchant order for each accepted subscription or aggregate quote before signing a cashier request. Bind the order to the company customer, CNY amount, coverage, expiry, environment, app and seller. Refuse overlapping open orders for the same customer and covered products. Checkout uses a distinct app-scoped service permission. The provider callback listener receives no customer, staff or legacy billing routes.

For fulfilment, verify an RSA2 notification and match the app, seller, merchant order, provider trade and total. Save the verified correlation before querying the trade so recovery can retry after an outage. Require the signed trade query to confirm the payment and bind it to the same order. The existing settlement writers atomically record the order outcome and maintain grants, including aggregate grants. The operator-only full refund uses one persistent provider request reference and a signed refund query. Receipt replay can neither duplicate grants nor restore a refunded subscription.

Each configured test environment uses separate keys, app, seller, callback, order numbers and database. A restricted production candidate also needs a company merchant identity, an explicit activation decision and a customer allowlist. Approved terms, public signup and unfenced commercial release are separate gates. An operator reconciles missing provider evidence and any block on fulfilment before responding to the customer. Keep the legacy checkout routes unmounted.

Apply additive migration `000018_alipay_subscription_orders` to an isolated database before selection. Choose exactly one of `CREDITS_ALIPAY_SANDBOX_CONFIG` or `CREDITS_ALIPAY_PRODUCTION_CONFIG`. Point it to an owner-only JSON file with `mode`, `appId`, `sellerId`, `notifyUrl`, `returnUrl`, `privateKeyPath`, `publicKeyPath`, `checkoutTitle`, `callbackPort`, `subjects` and `termsRevision`. Use absolute owner-only key paths. The sandbox requires a named test database. The production selection requires a dedicated non-test database, production credentials and `CREDITS_ALIPAY_APPROVED_RESTRICTED_LIVE=yes`. Keep sandbox configuration outside this deployment. Only sandbox permits bundle checkout.

For the [single-purchase restriction](integration-contract.md), use one approved company subject in `subjects`. Only production requires the additional `approval` object. Set `quoteId` to the privately reserved fresh UUID, `priceVersionId` to the approved monthly price UUID, and `admission` to `closed` until explicitly authorized. The app needs the Simulation-scoped `commercial` and `checkout` permissions. Review the merchant identity, terms revision and exact CNY 49.00 no-trial price before setting `admission` to `open`. Restart all selected instances together. Keep other sources of quote creation disconnected from this database.

Retry a failed acceptance with the original idempotency key and the same offer. Retry a lost cashier response against the same accepted quote. A fresh key, an expired quote or a changed identity cannot replace the accepted purchase. Close admission and restart the service as soon as the order has been handed to the cashier. Preserve the callback and operator paths. Closing does not cancel an already issued cashier link. If payment is uncertain, inspect and recover the existing order. Preserve its reservation, quote, trade, receipt and refund records together through rollback or recovery. Never clear the reservation or switch databases to retry a purchase.

On the private host, use `node dist/checkout/operator.js inspect <order-number>` to compare the accepted CNY quote, trade reference and outcome with the existing subscription receipt and Alipay statement. Use `recover <order-number>` with the same tool to retry a query after provider or database interruption. Use `refund <order-number>` to begin an authorized full refund. Resume the same order after interruption. Credits retains the same Alipay refund request identity and grants or revokes access only after the durable verified transition. An expired unused order can be released by a signed missing or closed lookup after its expiry. If payment arrived without eligible fulfilment, preserve the order and reconcile the trade in Merchant Center before resolving the buyer's refund. The existing staff console continues to read awarded subscription receipts and their statuses.

Qualify package installation, proxy routing, staff admission and scoped operation separately. The original Vue distribution needs its explicit console directory and trusted HTTPS origin. Staff enroll through the existing protected operator source. An empty operator source keeps the console and staff API routes closed. Confirm the named operator, scope and access policy before selecting production staff mode. [Staff access](company-console.md#staff-access)

Use customer consumption and ledger views for recorded Credits activity. The subscription records retain purchased dates, immutable quoted totals and refunded status. Pricing and exact-combination discount publication have their own reviewed actions and named audit history. Investigation of failed merchant payments and provider reconciliation requires actual merchant order or callback records. Resolve processor-side refund requests through a qualified merchant integration with signed settlement evidence. The current fixture and stored-receipt checks cover reconciliation of recorded outcomes.

A disposable HTTPS deployment of the original console verified the named-owner and app-scoped reader sessions. It denied anonymous requests, cross-origin login, out-of-scope reads and restricted writes. The named owner confirmed an administration action, and its audit record was present after restoring the disposable database. The staff workflow requires the protected operator configuration and trusted ingress for each installation. [Operator credentials and recovery](company-console.md#developer-lockout-and-credential-recovery)
