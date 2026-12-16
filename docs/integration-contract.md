# Private product integration contract

## Contract versus current implementation — 12 November 2026

This is the service/data boundary reference, not a dated remaining-work queue. Read [the current source/policy map](current-state-and-policy-map.md) before interpreting earlier future catalog/order/entitlement wording: current subscription/bundle/quote/verified-settlement-port implementations already exist, while real merchant collection and applicable operating gates remain separate. Preserve the existing APIs, company identity and per-app rights; do not expose historical builders or duplicate financial/auth stores to satisfy an old gap sentence. Actual owner activation follows [first-web readiness](first-web-release-readiness.md).

## Company account mode — current owner correction

The owner requires one registration across all company apps; [decision 0022](https://github.com/ShenghangWang/ai-native-simulation-platform/blob/main/docs/decisions/0022-company-identity-and-lazy-product-profiles.md) supersedes the separate-app-login/wallet paragraphs below for company clients. Configure `identityMode: "company"`, one stable issuer `entroqi-company-v1`, per-app tokens with `provision,balance,unlink`, and a separately held `application: "company-identity"` token with `close` only. Company onboarding is self-service. Namespace mode/onboarding and app/issuer bindings persist at standalone startup; reassignment requires a reviewed migration.

Same company subject produces one shared financial customer/wallet across participating apps; app-specific purchased permissions remain separate. `unlink` is an additional scoped `/v1/customer` action and does not delete the company account or shared wallet. Balance requires an active app financial membership; provision/rejoin is idempotent. Company balance/closure responses include trusted issuer/application acknowledgements. Global close is identity-authority-only and preserves all obligations/history; returning registration gets a new subject. No email linking or automatic merge of preexisting financial identities.

The product backend must obtain the subject from central verified-session resolution, never a browser identity body. Initial sign-in shares one HTTPS origin and private loopback session-validation service; this is not an OIDC endpoint. Before using another browser origin, implement and qualify a maintained OIDC client/provider flow. See [implementation/review](verification/company-identity-2026-10-25.md) and [deployment](deployment.md). The isolated-mode guidance below applies only to explicitly isolated legacy products. Migration000011 supplies durable namespace registration.

Current contract: 25 October 2026. This replaces the old car-sales route walkthrough as live integration guidance. The original remains in Git history and the preserved baseline; its extracted route builders are not mounted by the standalone server.

## Single approved website purchase

A restricted production checkout accepts one named company subject, one preassigned quote UUID, one reviewed price revision and one terms revision for a first Simulation subscription. The total is exactly 4,900 CNY fen for one calendar month with manual renewal and no trial. A private operator supplies those identifiers before the buyer accepts the offer. No browser field selects the reserved quote. The original quote action and order retry keys remain authoritative.

Lock a single reservation in the dedicated database in the same transaction as quote creation. Bind it to merchant, buyer, offer, terms and original request. Reject another acceptance, renewal, other product, bundle, expired quote or changed configuration, including after restarts or a refund. Recheck the accepted snapshot before signing the one durable order. Closing admission stops quote and cashier requests while retaining signed notification, query, inspection and authorized refund handling. Sandbox quotes and read-only entitlement checks keep their existing behavior. [Operator procedure](first-web-release-readiness.md#restricted-website-payment)

## Currently mounted API

The original identity surface is `GET /health`, `GET /health/db` and authenticated `POST /v1/customer`. Later reviewed extensions add scoped offers/commercial APIs and the bundle surface below; legacy payment/grant builders remain unmounted. Keep them private; the product backend calls through its service credential. A public browser uses its product's authenticated account boundary, never this bearer token or a caller-selected financial ID.

```http
POST /v1/customer
Authorization: Bearer <private-product-token>
Content-Type: application/json

{"subject":"immutable-verified-product-subject","action":"provision"}
```

Actions: `provision`, `balance`, `close`, and company-mode `unlink`, each requiring its explicit credential permission. No additional body fields are accepted. The backend obtains the subject from its verified session and authorizes closure with reauthentication. Credential configuration supplies `application`, stable `issuer`, onboarding policy and allowed actions. The current database lookup is binary `(issuer, subject)`; the application label does not add another SQL key.

Provision creates one zero-balance customer/wallet or replays the existing mapping. Balance does not create an account. Replies contain internal customer/account IDs and exact decimal-string balances for the trusted backend; Simulation returns only checked balances to its browser. `close` returns `{ "closed": true }` after obligation checks, contact release and retained tombstone. Nonzero funds/holds and unresolved responsibilities block closure; old subjects cannot reprovision, and a returning signup gets a fresh subject. Product-session revocation and product data lifecycle remain the product's responsibility. Errors do not authorize retrying a paid action or changing identity.

## Legacy isolated namespaces

A missing `identityMode` or explicit `isolated` preserves an independently authenticated legacy product. Distinct applications cannot share its issuer. Token rotation retains the issuer; persisted bindings refuse reassignment. Legacy managed onboarding remains separate from company self-service. Do not merge preexisting customers/wallets by phone/email or changing configuration.

## Data ownership

The company identity authority owns shared authentication/session/verification. Products own lazy profiles/roles, projects, project permissions, cloud manifests, physical quota enforcement, jobs and worker evidence. Shared Credits owns financial identity, balances, immutable ledger and reservations/settlement; future catalog/orders/entitlements are financial extensions. Store only opaque business references and minimal necessary financial usage metadata here. Models, equations, project files, prompts, result arrays and storage-access keys do not belong in Credits.

The [canonical cross-product data/lifecycle contract](https://github.com/ShenghangWang/ai-native-simulation-platform/blob/main/docs/architecture/data-ownership-and-cloud-lifecycle.md) specifies future private object storage, product metadata schemas, quotas, purchased rights versus fulfillment, durable events, metering, closure and restore/reconciliation. Same-host operation does not authorize products to query financial tables. Keep MySQL/InnoDB and product schemas/grants isolated; current Simulation SQLite stores need no migration for this boundary.

## Unavailable paid routes and required future contract

`/integration/*`, `/billing/*`, `/payment-orders`, `/payment-callbacks/*`, `/recharge-products`, `/admin/*` and `/agents` are **not mounted** by this server. Do not expose the legacy builders, accept browser `estimatedPoints`, run car-specific seeds or treat a legacy payment callback secret as a complete multi-app authorization/payment design.

Before a paid API is introduced, derive app/payer from the authenticated scope; bind quote, business operation, hold, task, entitlement, receipt and mutation permission to it. Enforce app/payer business uniqueness independently of request retry keys; changing keys cannot duplicate a business charge. Use trusted actual usage and immutable pricing snapshots, short SQL transactions, durable outside-transaction dispatch/outbox, idempotent consumers and unknown-outcome reconciliation. Tested domain partial settlement and hold release do not implement payment refunds, paid project storage or a cloud worker.

Delivery remains the [B01–B07 commercial queue](https://github.com/ShenghangWang/ai-native-simulation-platform/blob/main/docs/commercial/billing-delivery.md), with the existing [B03/B05 hardening spec](tasks/B03-B05-lifecycle-financial-hardening.md). Catalog/payment/refund/entitlement/storage/worker/provider/race/restore gates are still open. Free local Simulation work must remain available through billing outages.

## Company owner identity

The [owner sign-in](company-console.md#company-owner-sign-in) is a staff-only boundary. A trusted HTTPS company service verifies the product password and session, then ends the transient session. Fail closed on identity changes, closure or unavailable verification. The browser never receives a product token or an enrollment secret after handover. The staff file binds the company subject to an existing stable staff ID. Existing owners have equal operational scopes with the single exception of invitation authority.

## Effective pricing revisions

A draft has no customer effect. Publish a new price or bundle revision for new quotes, including manual renewals. Require another review if a selection is stale. Never reprice a still-valid accepted quote, a prepaid period, a started trial or an earlier grant. A payment must fall within the accepted interval. A late callback for that payment uses the original terms. A retry replays the original result without extending validity.

For an initial invitation use the trusted signup time, even on delayed delivery. For a missing invitation use the first successful claim time. Apply available months in that order. New sales use the direct referrer’s effective individual rate or its eligible default and the current hold. Persist those terms at acceptance. Verified payment posts once. A refund reverses the recorded amount. Preserve existing relationship, eligibility, margin, closure and finality checks.

Bind each new single and bundle line to the specific product usage policy revision at acceptance, including the default revision. Apply it for the whole purchased period. A later change at the same time must never change the allowance of an accepted quote. Keep the timestamp lookup for earlier snapshots without a revision. An unknown explicit revision requires reconciliation. Complimentary terms are fixed on grant.

## Staff pricing history

`GET /api/v1/platform/pricing/products` returns every authorized product with its four periods in display order, including unpublished revisions. The endpoint can read products concurrently. Within each product, read one period at a time so that two simultaneous full-catalog requests fit a two-connection pool with eight queued operations. Keep the existing authorization, bounded queue and complete response on success. Never present a failed read as an empty price history.

## Referral rewards and direct commissions

The company identity authority alone can post a durable first-registration event to the private referral API. A code identifies its owner across applications. An initial event cannot be changed by replay. On a separate confirmed profile action the same authority can submit a first missing invitation code. Resolve it once under lock, reject cycles and preserve the original registration. A detached attribution cannot be replaced. Freeze existing purchases and manual permissions. Return only the submitted code and its status to that customer when requested. No email, phone, password or referral tree crosses this boundary. Use a separate referral credential. Closure invalidates the code.

On `POST /v1/referrals` keep `subject`, `code`, `source` and `joinedAt` identical to the first event. Request `includeInvitation: true` to receive `invitation` with `code` (null until supplied) and `active`. A saved inactive code is final. Only if the original source is null may the authority send `claimCode` with that flag, without any `requestId`. Retrying the same valid code has the same effect. In a race re-read the profile after a conflict. Use `claimed_ms` for the effective policy and queue order when this route records an invitation. Claiming does not change accepted quotes, paid history or manual eligibility decisions.

The pricing console must guard global changes and individual customer rates with named owner permissions, a reviewed reason and an expected revision. Keep earned rewards and accepted orders stable. A monthly single or aggregate quote can reserve one reward. Calculate savings in integer fen from the normally payable amount, after any bundle allocation. Recheck every cost floor. Calculate fee reserves and target contribution on the amount the customer pays after discounts. Deduct costs and a commission reserve rounded up per line before comparing with the approved target. Pay at most one commission rounded down on the aggregate charge. Reject an underfunded quote before creating an order or consuming the customer’s reward. A restricted full-price purchase does not participate. Apply verified payment and refund entries transactionally, once per aggregate purchase. A pending commission is a review record only. Keep settlement and transfers separate from this mechanism.

### Staff database permissions for referral changes

The staff connection must operate without schema-wide `LOCK TABLES`, deletions or writes to customer identity, commercial orders, payment facts and grants. Use shared locking reads on those dependencies. Serialize gifts per member, decisions per review and payout clearance per request. Payment-side requests, refunds and reversals keep their exclusive payee lock. Each append-only policy change must match the last revision. If concurrent edits compete for the same revision, commit a single revision and its audit record. Return a conflict to the other editor so they can review the current values. Never reapply a decision automatically to a later revision. See [staff database verification](deployment.md#staff-database-verification).

### Optional direct-member commission

Default off. Keep disabled outside isolated tests until reviewed. Require separate owner preview and confirmation of both directions and permanent removal of a direct attribution using the invited member's code. Retain historical attribution and previously earned awards, recheck direct relationship and participant status at settlement. Freeze initial eligibility at first attribution. Allow an explicit owner-only personal override on subsequent quotes. Store and audit this separately from the code setting. Neither a global reset nor an inviter edit affects existing memberships. Bind accepted commission terms to the recorded review clearance and recheck the direct relationship at payment. An individual rate overrides the default for an eligible customer. Never pay both rates or any ancestor. No participant receives staff authority, delegated signup or access to customer lists. Owners and full-scope administrators may review and confirm an individual code's setting. It controls only later first uses of that code, including profile claims. A master change atomically resets the settings for future referrals and invalidates stale previews. Resolve delayed delivery against append-only switch history as of the trusted signup time. Preserve each enrolled customer's assigned status after unlink, reset or any invitee switch. A code-free registration does not confer earning rights. Never copy a role or pass a policy down a chain. With the master on and A’s code off, B invited by A keeps a default-on code even though B cannot earn commission. C invited by B qualifies on C’s own direct sales. No ancestor earns a share of those sales. Only posted commission enters manual payout review. Refund corrections always remain possible.

### Subscription incentives, grants and metering

A self-service Credits profile is scoped to the authenticated customer. Return distinct direct paying invitees, aggregate amounts and dated availability only. Keep payment identifiers and other account details out of customer responses. A minimum of seven full China calendar days after payment and independently recorded evidence of refund finality are both required. No elapsed timer alone releases a commission. A pending refund invalidates an open claim. Retain debt after an exceptional reversal. Do not transfer money from the service.

For each payment awaiting final review, first check that contractual and exceptional refund, cancellation and dispute exposure is closed. Keep that external evidence in restricted records. The private operator command `node dist/checkout/operator.js confirmFinality <merchant-order-number> <closed-refund-review-reference>` requires the review reference, an elapsed hold and a fresh verified terminal provider query matching the order. The command records the operator’s attestation. It cannot independently inspect the external dispute record. If either source of evidence is missing, keep the balance held. Before any separate manual payout recheck the live claim and payee, then register the unique transfer reference once. The API cannot reverse a completed external transfer.

Reserve oldest earned rates one per non-overlapping company service month. For N months debit floor(payable fen × sum of eligible monthly basis points / (10000 × N)), then allocate exactly by largest remainder. Reserve through cashier uncertainty. Consumed rewards stay spent on a refund. Registration earns the month for the direct referrer regardless of eligibility. Create a zero-balance financial mapping if needed. The active console accepts owners and administrators only. Retain historical records and reject retired sales credentials. No historic profile authorizes an accrual. Commission accrues once on each verified direct payment including renewals. Use the 7–365 day safety period fixed at quote time. Exclude the payment date and count full days in China time. Reverse full refunds, invalidate underfunded requests before settlement and offset debt afterward. Request all available commission and record the external payment reference once. Never transfer funds here.

Owners may append a reasoned 1–24 month product grant to existing coverage for a registered code, or delegate this to a named scoped administrator. Start disabled. Store permission revisions and grant history. Return a separate complimentary entitlement. Do not create a fictitious payment, grant purchase credit or start automatic renewal.

Use monthly funded allowances distinct from money. One unit budgets at most one fen of marginal cost. Start with a proposed ceiling of 100 units per product-month and 5% of receipts after commission, constrained further by forecast costs and target margin. Complimentary demo budgets and extra storage default to zero. Lock rates per contract and release instalments only as months start. A lapse freezes usage. Refunds void associated units. Allow future metered work only behind a dedicated product credential with an idempotent worst-case reservation and bounded completion. Free, trial and ordinary local features never debit units. Live provider activation is separate.

## Product feature coverage

Use `POST /v1/commercial` with the private application's commercial permission, `action=features`, the verified subject and the product context version. The response lists free capabilities and only the additional features covered by that application's current access. The `basis` field describes the contract. Check the feature list for the specific operation. Identity, ownership and operational release checks still apply.

Simulation comparison ZIP requires an active paid subscription. A trial or historical license preserves its original rights and free exports without adding ZIP. Each Atlas includes protected concept details and research downloads during that Atlas's own active trial or paid coverage. Refund or expiry removes the relevant coverage. Recompute from current records for every protected request. Trial availability is a separately reviewed price term.

## Company bundles, 3 November 2026

`POST /v1/bundles` requires a company credential with explicit `bundles` permission. Actions are `catalog` (only public published metadata), `preview` (distinct app set and common period), and `quote` (same selection, expected fingerprint, idempotency key and verified company subject supplied by the trusted BFF). Unknown fields and customer-supplied amounts/discounts are rejected. The Simulation BFF uses the existing session/CSRF/identity-change boundary and returns only checked public projections. The Atlas services keep their ordinary scoped credentials/access checks.

One aggregate verified settlement is an in-process provider port only, never a public grant route. It atomically reuses existing per-app quote/grant/subscription records plus normalized `bundle_quote_items`; full refunds are equally atomic. Existing company closure checks continue seeing purchased coverage. Selected apps need not have created product profiles to be purchased; ordinary lazy participation is still required before using their paid features. See [bundle contract](bundle-pricing-plan.md) for matching, dates, bounds, withdrawal and future provider limits.
