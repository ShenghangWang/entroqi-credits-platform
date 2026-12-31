# Company applications and operator console

Updated 31 December 2026. The dedicated staff server uses the [original Credits console](full-back-office-reuse.md) with a company database. The controls below describe the candidate. Check the installed version, grants and enabled features before using it.

## Installation and registration

Create a clean, separately granted Entroqi database. Never point this installation at a former-employer database or copy its users, identities, prices, wallets or financial records. Back up existing company data before migrations, then run `npm run db:migrate` and `npm run company:register` using the private environment for that database. Migration000013 adds `company_application_products` without modifying financial history. The registration command inserts three company apps and immutable product/catalog/access mappings; repeats are idempotent. It refuses unknown app records or changed mappings rather than deleting, relabeling or merging them. An existing incompatible namespace requires a reviewed explicit migration. Preserve old history in its owning system; removal from the company's active installation does not mean dropping someone else's records.

[`src/company/applications.json`](../src/company/applications.json) is the registration manifest. The identity authority supplies sign-in and lifecycle events. A single prepaid membership covers the three products. Preserve old license records and contracts for customer support.

Configure distinct strong product tokens for `simulation`, `atlas-simulation`, `atlas-ai`, each with issuer `entroqi-company-v1`, `identityMode:company`, `onboarding:self_service` and permissions `provision,balance,unlink,catalog`. Keep the separate `company-identity` credential limited to `close`. Startup validates canonical company product registrations and the existing durable namespace ownership. Tokens may rotate without changing issuer/application. Do not put service credentials in browsers.

## Staff access

### Daily operations

Sign in with a named staff credential and Authenticator. On a phone, tap **菜单** to open the same navigation. A missing privileged action can reflect account scope or installation settings. Confirm both before escalating access.

| Task | Where to look | What to verify |
| --- | --- | --- |
| Count customers | **系统总览 → 客户与积分**, then **客户表** | Select the same application in both views. 注册客户数 includes free signups. 积分客户数 counts distinct Credits identities in scope. An unavailable directory needs investigation. Never create a wallet to make counts match. |
| Find a purchase | **客户表 → 查看订单** or **会员订单** | Use a complete customer number or order number. Open a row for price, terms version, coverage dates and status. Active, scheduled, expired, stopped and reviewed orders have separate filters. |
| Reconcile the day | **系统总览 → 全站会员** with **全部应用** | Compare today’s gross payments on the China calendar with the provider statement. One prepaid order counts once across all months and apps. Check refunds, fees and actual bank deposits separately. **流水表** shows credit movements. |
| Triage refund requests | **系统总览 → 待复核退款申请**, then **会员订单 → 筛选订单 → 待复核退款申请** | Start with the earliest request. Check the category, time, purchased term and support record. A request leaves access unchanged. A recorded review moves the order to the reviewed filter even if funds remain due. |
| Answer a refund question | **会员订单 → 有退款复核记录** | Check each recorded basis, request, termination, target, amount already returned and balance at that review. Compare the latest confirmed amount with provider evidence. Each review includes cumulative returns. Do not add them. This screen cannot issue a refund or cancel service. |
| Check an operator change | **管理员表** and **所有者与操作记录** | Verify the operator, application scope, action and before/after values. Only the designated creator may invite another owner. Keep staff sign-in independent from customers. |
| Check a gift or referral | **赠送与用量** and **邀请与佣金**, when enabled | Verify approvals, customer code and audit history. A demonstration grant creates no paid order. Keep cash settlement separate. |

The membership summary and orders require an owner with pricing read and write access to every product. If the ledger is unavailable, review [staff database compatibility](deployment.md#staff-database-compatibility). Never report zero sales from an unavailable ledger. On a publication outage, keep the draft for review and reload the publication state before acting.

The request list covers verified online submissions. Check other support channels for earlier claims, including customers who can no longer sign in. The staff list cannot adjudicate a claim or initiate a transfer. Follow up on outstanding amounts in **有退款复核记录** until reconciled with the payment channel. A missing ledger requires escalation even when there are no visible orders.

For AI-assisted maintenance, ask “Trace one synthetic signup through the scoped customer table, membership receipt, refund history and provider reconciliation. Report counts, revisions and missing evidence. Use disposable data and ask before changing production, permissions or money.”

### Review one monthly membership

Open **定价与收费方案** as an owner with every application in scope and both pricing read and write permission. **全站会员** opens first. The four term cards use the latest saved draft or the service defaults on a new installation. They distinguish the monthly equivalent, one upfront payment and one discounted month. Discount months default on at 25%. Cash defaults off with a proposed 25% rate on the first month of a qualifying first payment. Personal eligibility defaults off. Settlement is manual and requires a separate review. The draft cannot enable either live function. The editor offers 1, 3, 6 and 12 months. Customers would prepay the chosen term and renew manually at expiry. Other operators cannot use these endpoints. Existing per-application pricing and publication are separate.

1. Under **售价与成本依据**, enter **全站月费（元）** and the monthly equivalents in **季付月均价（元）**, **半年付月均价（元）** and **年付月均价（元）**. Check the monthly unit and the one-time total for each term. Provide the terms version, expiry and source of cost evidence. Include all applications once in the monthly cost model. Application weights allocate costs internally.
2. Under **邀请奖励与退款模拟**, review **启用邀请优惠月** and **允许已审核的邀请人获得首月佣金** separately. Set **邀请人减免比例（%）** and **首笔实付首月佣金（%）**. Discount windows always run consecutively after prepaid coverage, including during a lapse. Commission defaults off and requires separate eligibility. **测算方案** shows the combined cost of a discounted buyer, a future discount and eligible commission for each term. The recurring comparison and time-based refund example are illustrations only.
3. **仅保存草稿** records the exact review including failed margin checks. Verify the revision in **最近修订** and the actor and price change in **所有者与操作记录**. Edits require a new calculation. On a conflict, preserve intended edits, choose **重新载入**, check the new revision, then make and review changes again. On the company server, **历史方案** opens read-only product records. Standalone installations with individual offers retain **分应用方案**. Both views respect the operator’s product scope.

4. The **全站会员发布状态** area shows the approved revision separately. On an enabled staff server with managed Authenticator sign-in and publish permission, select **审核发布**. Check the monthly, quarterly, half-year and annual totals, terms version, reward rate, cost expiry and all four contribution checks. Enter **操作原因**, select the confirmation box, then **确认发布全站会员**. Success shows the revision and all four totals. If another owner changes the revision, reload and review it again.
5. **审核撤回** requires a separate reason, check and **确认撤回全站会员**. This stops new reviews without rewriting previous confirmations or paid rights. Publishing and withdrawing do not enable payment.
6. Open **会员订单** from the navigation or use **客户订阅记录 · 全站会员 → 查看已付款订单** in the pricing view when the ledger is available. Each funded order has one row with amount, terms, customer number, China-time coverage and cancellation status. A refund review is separate from returned funds.

See the [prepaid review contract](integration-contract.md#prepaid-membership-rehearsal) and [release gates](first-web-release-readiness.md#remaining-release-gates).

### Review a saved price

On the company staff server use **定价与收费方案 → 历史方案** to inspect a prior product record. Previous product and bundle prices are read-only. The staff API rejects edits to those records and to earlier recurring referral rates.

For a standalone installation that still sells individual products, select **定价与收费方案 → 管理产品 → 价格修订与发布记录 → 发布此方案** for the intended revision. Reviewing an unchanged loaded draft must keep its revision, cost evidence and expiry. The confirmation identifies the product, revision, period, amount, trial and availability. Canceling review leaves the original offer untouched. A changed editor creates a separate draft before confirmation. A newer unpublished draft does not supersede the published revision.

For a demonstration use **赠送与用量** when enabled. Choose **产品**, enter **操作依据** and the recipient's **用户本人的邀请码**. In their profile it is **我的邀请码**, never the code they received. Choose **体验月 · 1 个月** or set 1–24 months, then **核对赠送**. Check the product, code, term and reason before **确认操作**. Verify **赠送记录与设置变更**. Check the existing record before repeating an uncertain request. This creates no payment and renews only by a separate action.

### Company owner sign-in

Use independent named staff credentials and Authenticator by default. Keep the two optional company sign-in settings absent for that mode. A product account never confers staff permissions. Check that no active or invited operator has a company binding before switching modes. Preserve authority records and use the standalone 15-minute owner invitation. Use the customer's own invitation code for an audited, product-specific complimentary month.

The following applies only to installations explicitly using the optional company identity provider.

When enabled on the dedicated staff host, each owner uses the same company account as the products. Keep a stable staff ID, an explicit company subject binding and an independent authenticator. Never link by a matching address alone. Verify the original operator's credential, personal company password and current factor before the first binding. Only the configured original owner can invite or replace an unclaimed reviewer. Other owners inherit all ordinary owner and pricing scopes. Attest each privileged change with fresh credentials.

The creator supplies a new owner’s email, display name and temporary invitation password. The recipient registers their company account independently, scans the QR in Microsoft Authenticator and activates with the invitation password, their personal company password and the code. Respect the company login cooldown. When prompted, wait a minute and supply a fresh authenticator code. Discard the temporary verifier on activation. Use a fresh code to sign in. The 15-minute invitation cannot replace an active account. Keep the protected staff file, independent factor key, audit and SSH recovery procedures. No customer password database in Credits.

### Named owner invitations

An authorized administrator sets `CREDITS_STAFF_CREATOR_ID` to one existing owner's exact, stable login ID on the authenticator service. Check that person's enrollment before enabling invitations. Empty configuration disables creation. Never infer authority from list order, display name, current browser or the general owner role. The login and session responses expose a capability only to that account. Recheck identity, scope, credential, active factor, fresh code and the request origin at the server before changing the managed authority. Only the designated account sees **所有者与操作记录 → 创建公司所有者**. Other named owners keep their own pricing and audit rights and cannot delegate.

In company mode, the creator chooses the temporary password and the server returns only the QR and enrollment details. For the independent operator mode the server issues a fresh credential. Both modes create a 15-minute Authenticator QR and audit the invitation in one locked change. Deliver the QR separately from the temporary password or generated credential. A pending account cannot sign in. Confirmation consumes a code without issuing a session. Sign in with the next code. Only an explicitly selected, never-enrolled reviewer can be replaced with an owner invitation. Do not silently elevate an existing account. Reissue only expired, unclaimed invitations, replacing both secrets. Active account recovery remains an audited administrator operation. The HTTPS site exposes only invitation activation. Staging or replacing an existing authenticator stays on loopback.

`CREDITS_PLATFORM_OPERATORS` is a JSON array of `{id,token,applications}`. Each ID must be unique and stable for its staff identity; each token must be a dedicated43–128character URL-safe random credential, distinct from product/authority credentials. Each scope must be one of the three registered applications. Example shape: `[{"id":"company-owner","token":"GENERATE_A_PRIVATE_TOKEN","applications":["simulation","atlas-simulation","atlas-ai"]}]`. The short placeholder deliberately fails validation; generate the real secret privately. An empty array leaves the console/routes absent.

Run `npm ci --ignore-scripts`, `npm run install:console` and `npm run build` from the Credits root, then set `CREDITS_CONSOLE_DIRECTORY` to the absolute `back-office/dist` directory for local service startup. This is the original Vue/Naive UI/ECharts console, including the original sidebar, tables, line/bar/pie charts and owner and administrator components. `/back-office` serves it; `/` and `/v1/platform` redirect there. The earlier replacement panel was removed. The owner authorized the frontend source to be public on 4 November 2026. It is maintained in this same repository. The Docker image includes the compiled console at `/app/back-office/dist`; the operator credentials and writable staff-state directory are supplied privately at runtime.

Open `/back-office` on loopback. Use the configured operator ID and its dedicated token at the original login screen. Login exchanges that credential for a 30-minute opaque HttpOnly/SameSiteStrict cookie; restart or logout revokes the session. No long-lived token enters browser storage or HTML. Use `CREDITS_CONSOLE_ORIGINS` for the exact trusted console origins; cross-origin session mutations fail. Staff roles come only from configuration, never the login body. Only `developer` and `admin` are supported. The separate HTTPS entry point requires Authenticator on every new session.

The original dashboards and customer/wallet/ledger tables read the actual company-scoped identities, app memberships, wallets and transactions. Totals and hourly31-day trends use database aggregates; freeze events never count twice as settled consumption. Ledger consumer bars/function distribution and customer spending summaries use actual scoped settled transactions. The financial overview is bounded to 1,000 rows and recent transactions to 50; the ledger supports explicit pagination. Plan charts show empty states until real purchased-plan data is integrated. No former-employer totals, plan percentages or users are copied or simulated in the demo database.

### Customer table

**客户表** shows one row per current company registration, including customers who have never used Credits. Choose **全部应用** for all permitted users or a single application for its current participants. Existing staff scopes still apply. Owners see masked email addresses. Application-scoped roles see only permitted participation. Reviewers retain their reduced columns. Use **刷新** to recheck. An unavailable source shows an error instead of a zero count. A registration without a matching financial membership shows **未开通** for Credits and has no wallet actions.

Configure the private staff server with an independent read-only credential in `CREDITS_STAFF_DIRECTORY_TOKEN` and the company identity listener's loopback origin in `CREDITS_STAFF_DIRECTORY_ORIGIN`. Keep both server-side and absent on general product servers. An installation with neither setting retains its original financial view. Partial configuration fails at startup. On the connected staff service search and pagination apply to the whole permitted registration set, 25 per page. Match the page to scoped financial rows by exact issuer and subject on the server. Never match by email or name. The browser receives no raw subject, phone number, referral detail or staff secret. Reading the table never provisions a user or wallet. Historical transactions remain on the ledger. The financial aggregates and original bounded overview retain their financial meaning.

## When changes take effect

Review the latest all-application revision under **定价与收费方案 → 全站会员**. The published revision sets the rates for a new offer. Keep prior payments, consent records and earned rewards at their original values. Each [revision](integration-contract.md#effective-pricing-revisions) takes effect for new business after confirmation. Complete any required notice or consent before making changes effective.

| What changes | First affected event | What stays fixed |
| --- | --- | --- |
| Membership price and reward settings | A newly reviewed offer after publication. A stale offer requires review again | Paid periods and their terms |
| Standalone product price, trial or bundle | New quote or trial after publication, including manual renewals | Valid accepted quotes, paid periods and trials already underway |
| Membership discount month | A qualifying direct invitee’s first payment | Existing consecutive windows keep their dates, including through lapses |
| Membership commission and safety period | An approved eligible direct referral’s first payment under the accepted terms | Previous quote rates, holds and posted amounts. Refunds reverse the recorded amount |
| Monthly usage, storage allowance and rate | A new quote or complimentary grant | Existing terms and accumulated units |

Review stale selections again. Never charge a difference for an existing term. The payment time must be inside the original quote window even if verification arrives later.

## Referral and subscription controls

On the dedicated staff service these optional panels require the [upgraded database and explicit setting](deployment.md#staff-database-compatibility). Only enable them with the corresponding staff scopes and grants.

Customers register through the company account service. The previous agent role has no login, menu or provisioning authority. An ordinary customer can earn rewards without staff permissions. The customer profile uses the authenticated product session and never opens the staff console.

Use **定价与收费方案 → 全站会员** for the all-app rates. A signup or code confirmation by itself earns no prepaid discount or commission. Only the first qualifying direct payment may earn a window. A cash award also needs the approved commission policy and personal eligibility. The original rate editor remains available only in the standalone product workflow.

In **邀请与佣金 → 推荐码与佣金资格**, locate the customer by their 16-character referral code. Record **变更依据**, check the person, direction and effect of the change, then confirm within five minutes. Each change is audited.

| Switch | Who can confirm | What changes |
| --- | --- | --- |
| 本人佣金资格 | Company owner with full pricing authority | This customer’s commission on future quotes from their direct referrals. Existing orders, earned amounts and referral months remain unchanged. |
| 新受邀人佣金资格 | The owner or a full-scope administrator | Initial eligibility on future first use, at signup or later in the profile. A new member’s own code follows the company default independently. |
| 新受邀人佣金总开关 | Company owner with full pricing authority | Resets the future-invitee setting for all codes and invalidates outdated code previews. Current customers keep their personal eligibility. |

Company-wide administrators use **赠送与用量** for the code setting. Changing a rate does not grant eligibility. Owners can adjust rates, review an unlink and change **佣金安全期** for new quotes. Check the [release conditions](integration-contract.md#optional-direct-member-commission) before any activation. An external transfer must be authorized separately and recorded once after verification.

On **赠送与用量**, select a product and enter **操作依据** and the recipient’s own **我的邀请码**. Choose **体验月 · 1 个月** or a month count, then **核对赠送 → 确认操作**. Verify one matching grant and its audit entry. A received invitation code identifies a different person. An owner can grant and withdraw that permission for a named administrator on the selected product. Check the product, code, dates, budget and reason before confirmation.

Original unconnected staff provisioning and adjustment operations remain disabled. Customer passwords are owned exclusively by company identity.

`GET /v1/platform/data?section=overview|customers|transactions|prices` remains a private credential-scoped metadata API for staff. No caller-selected application or role broadens it. Interactive pricing and the existing calculator now live at `/back-office/pricing` in this same original layout/session. `/v1/pricing` redirects there. Explicit `pricingPermissions` on staff control read/write/publication; no second local pricing token is needed. The optional legacy machine pricing API remains available only when separately configured. Credentials are never transferred by URL.

## Developer lockout and credential recovery

### HTTPS staff sign-in with an authenticator

The internet-facing console uses the same staff authority, product scopes, actions and audit as the original console. It requires a dedicated staff credential and a six-digit TOTP before issuing a staff session. Use the Microsoft Authenticator **其他账户** QR flow. The backend and database stay on their private listeners. The HTTPS staff host exposes only the console and its session-backed APIs. Its proxy excludes legacy credential-only sign-in, recovery and administrator-staged enrollment endpoints, and machine APIs.

Enroll the original creator through a private console origin. Additional owners may activate a short-lived invitation on the designated HTTPS host. An independently authorized SSH administrator stages a single short-lived enrollment and hands the QR file to its named holder privately. The first accepted code binds the factor. New sign-ins use a later code. The server encrypts the seed with a separately stored key. It records the most recent accepted time step and throttles bad codes per operator. Changing credentials, roles, scopes or factors revokes the associated sessions. A lost phone requires identity verification through the existing independent recovery channel and an audited SSH reset. Before opening the route, verify the initial owner sign-in, private authentication, permission and recovery checks and separate encrypted authority and key backups. If public verification fails, remove the staff HTTPS route and continue through SSH with the current staff data.

Use `add-reviewer` for a named read-only grant with explicitly authorized application codes. The reviewer can read the scoped dashboard, customer records, ledger, subscription contracts and pricing drafts, and run the calculator. Shared wallet balances are unavailable in that role because they can include activity from other applications. The API denies the other staff routes, including owner and staff management, settlements and pricing changes. The reviewer signs in only in authenticator mode.

Use `CREDITS_PLATFORM_OPERATORS_FILE` for an authoritative owner-only JSON credential document (legacy array or versioned envelope), initialized from the existing operator configuration. In file mode, the file replaces the environment array completely: every login, session-authorized request and broad staff bearer request reads current credentials. Atomic rotations invalidate the changed operator's old credential and sessions across instances on their next request. File loss, unsafe permissions or malformed data deny access; old environment tokens never become fallback passwords. Do not mount one file inode into containers: mount its private parent directory read-only so atomic replacements are visible. App service and pricing credentials remain separate and unchanged.

`npm run staff:credentials -- recover` is available only to an independently authorized server/secret-store administrator, requires no forgotten developer credential, preserves the existing account's ID/role/app scopes, and writes a new random256-bit credential to a new private staging file. Requested/completed audit events contain the incident reason and OS actor, never the credential. There is no default recovery password or email-to-admin promotion. A separately verified email-and-offline-code recovery flow is available after explicit enrollment; [setup](owner-email-recovery.md). A local socket-IP login limit adds20 attempts/minute per process; ingress must provide deployment-wide controls. Read the complete [developer recovery runbook](developer-account-recovery.md) before public staff access.

The original login now provides a recovery-help link and `/back-office/recovery`; the sidebar opens the same help. Optional `CREDITS_COMPANY_ACCOUNT_RECOVERY_URL` points to the existing company account UI/Better Auth reset, not a new Credits password database. It is unconfigured locally pending a verified company URL. The separate owner recovery address is privately staged as unverified; no email sender is configured. Company password reset does not alter Credits developer grants or recover a separate operator credential. External recovery alerts, a staffed verified contact process and staff SSO still require separate configuration.

## Product integration

An app credential with catalog permission may read `GET /v1/application`, with no caller-supplied app parameter. It returns the app's registered issuer, product/catalog/access keys, website path, price product code and explicit `commerceEnabled:false,paidAccessEnabled:false`. Customer provisioning/balance/unlink remain the existing strict authenticated `/v1/customer` contract. Published prices are app-scoped via `/v1/catalog/<product-code>`. Pricing staff are separately configured with `CREDITS_PRICING_OPERATORS`; scope them explicitly to all three products as needed. Pricing product selection accepts only a catalog identifier, never a credential. Atlas price inputs stay blank until staff choose a price/unit.

Both Atlases use their backend-only adapter in the Atlas repository and resolve the company session before customer access. Same-origin hosted session wiring, product profiles/roles, actual checkout/refunds, entitlement issuance and protected paid content are not activated by this registration. The identity fixture in local integration evidence is explicitly a fixture, while Credits HTTP/MySQL are real. A shared wallet, positive balance, app membership or price is never accepted as paid access.
