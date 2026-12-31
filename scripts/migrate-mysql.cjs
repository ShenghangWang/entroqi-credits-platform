require("dotenv/config");

const mysql = require("mysql2/promise");

const MIGRATIONS = [
  {
    name: "000001_phase_0_foundation",
    statements: ["SELECT 1"]
  },
  {
    name: "000002_phase_1_core_schema",
    statements: [
      `CREATE TABLE IF NOT EXISTS users (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        email VARCHAR(320) NULL UNIQUE,
        phone VARCHAR(32) NULL UNIQUE,
        password_hash VARCHAR(255) NULL,
        status VARCHAR(32) NOT NULL DEFAULT 'active',
        created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
      )`,
      `CREATE TABLE IF NOT EXISTS tenants (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        type VARCHAR(32) NOT NULL,
        status VARCHAR(32) NOT NULL DEFAULT 'active',
        created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
        INDEX tenants_type_idx (type),
        INDEX tenants_status_idx (status)
      )`,
      `CREATE TABLE IF NOT EXISTS applications (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        code VARCHAR(100) NOT NULL UNIQUE,
        name VARCHAR(255) NOT NULL,
        description TEXT NULL,
        status VARCHAR(32) NOT NULL DEFAULT 'active',
        created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
        INDEX applications_status_idx (status)
      )`,
      `CREATE TABLE IF NOT EXISTS recharge_products (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        amount DECIMAL(18, 2) NOT NULL,
        points DECIMAL(18, 4) NOT NULL,
        bonus_points DECIMAL(18, 4) NOT NULL DEFAULT 0,
        currency VARCHAR(16) NOT NULL,
        sort INT NOT NULL DEFAULT 0,
        enabled BOOLEAN NOT NULL DEFAULT TRUE,
        created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
        CONSTRAINT recharge_products_amount_nonnegative_ck CHECK (amount >= 0),
        CONSTRAINT recharge_products_points_nonnegative_ck CHECK (points >= 0),
        CONSTRAINT recharge_products_bonus_points_nonnegative_ck CHECK (bonus_points >= 0),
        INDEX recharge_products_enabled_sort_idx (enabled, sort)
      )`,
      `CREATE TABLE IF NOT EXISTS tenant_members (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        tenant_id BIGINT NOT NULL,
        user_id BIGINT NOT NULL,
        role ENUM('owner', 'admin', 'employee') NOT NULL,
        status ENUM('active', 'disabled', 'invited') NOT NULL DEFAULT 'invited',
        joined_at TIMESTAMP(3) NULL,
        created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        CONSTRAINT tenant_members_tenant_user_unique UNIQUE (tenant_id, user_id),
        CONSTRAINT tenant_members_tenant_fk FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE RESTRICT,
        CONSTRAINT tenant_members_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE RESTRICT,
        INDEX tenant_members_tenant_id_idx (tenant_id),
        INDEX tenant_members_user_id_idx (user_id),
        INDEX tenant_members_role_idx (role),
        INDEX tenant_members_status_idx (status)
      )`,
      `CREATE TABLE IF NOT EXISTS credit_accounts (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        tenant_id BIGINT NULL,
        user_id BIGINT NULL,
        account_scope ENUM('personal', 'tenant') NOT NULL,
        total_balance DECIMAL(18, 4) NOT NULL DEFAULT 0,
        locked_balance DECIMAL(18, 4) NOT NULL DEFAULT 0,
        available_balance DECIMAL(18, 4) GENERATED ALWAYS AS (total_balance - locked_balance) STORED,
        currency VARCHAR(16) NOT NULL DEFAULT 'credits',
        status VARCHAR(32) NOT NULL DEFAULT 'active',
        created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
        CONSTRAINT credit_accounts_tenant_fk FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE RESTRICT,
        CONSTRAINT credit_accounts_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE RESTRICT,
        CONSTRAINT credit_accounts_scope_owner_ck CHECK (
          (account_scope = 'personal' AND user_id IS NOT NULL AND tenant_id IS NULL)
          OR
          (account_scope = 'tenant' AND tenant_id IS NOT NULL AND user_id IS NULL)
        ),
        CONSTRAINT credit_accounts_total_balance_nonnegative_ck CHECK (total_balance >= 0),
        CONSTRAINT credit_accounts_locked_balance_nonnegative_ck CHECK (locked_balance >= 0),
        CONSTRAINT credit_accounts_locked_not_above_total_ck CHECK (locked_balance <= total_balance),
        INDEX credit_accounts_tenant_id_idx (tenant_id),
        INDEX credit_accounts_user_id_idx (user_id),
        INDEX credit_accounts_scope_status_idx (account_scope, status)
      )`,
      `CREATE TABLE IF NOT EXISTS application_functions (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        application_id BIGINT NOT NULL,
        code VARCHAR(100) NOT NULL,
        name VARCHAR(255) NOT NULL,
        description TEXT NULL,
        charge_mode ENUM('fixed', 'dynamic', 'estimate_required') NOT NULL,
        default_points DECIMAL(18, 4) NOT NULL DEFAULT 0,
        status VARCHAR(32) NOT NULL DEFAULT 'active',
        created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
        CONSTRAINT application_functions_application_fk FOREIGN KEY (application_id) REFERENCES applications (id) ON DELETE RESTRICT,
        CONSTRAINT application_functions_application_code_unique UNIQUE (application_id, code),
        CONSTRAINT application_functions_default_points_nonnegative_ck CHECK (default_points >= 0),
        INDEX application_functions_application_id_idx (application_id),
        INDEX application_functions_status_idx (status)
      )`,
      `CREATE TABLE IF NOT EXISTS idempotency_keys (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        user_id BIGINT NOT NULL,
        idempotency_key VARCHAR(255) NOT NULL,
        request_hash VARCHAR(128) NOT NULL,
        response_body JSON NULL,
        status VARCHAR(32) NOT NULL,
        created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        expires_at TIMESTAMP(3) NOT NULL,
        CONSTRAINT idempotency_keys_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE RESTRICT,
        CONSTRAINT idempotency_keys_user_key_unique UNIQUE (user_id, idempotency_key),
        INDEX idempotency_keys_user_id_idx (user_id),
        INDEX idempotency_keys_expires_at_idx (expires_at)
      )`,
      `CREATE TABLE IF NOT EXISTS tenant_settlements (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        tenant_id BIGINT NOT NULL,
        period VARCHAR(64) NOT NULL,
        total_points DECIMAL(18, 4) NOT NULL DEFAULT 0,
        total_amount DECIMAL(18, 2) NOT NULL DEFAULT 0,
        status VARCHAR(32) NOT NULL,
        created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
        CONSTRAINT tenant_settlements_tenant_fk FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE RESTRICT,
        INDEX tenant_settlements_tenant_id_idx (tenant_id),
        INDEX tenant_settlements_period_idx (period)
      )`,
      `CREATE TABLE IF NOT EXISTS payment_orders (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        tenant_id BIGINT NULL,
        user_id BIGINT NOT NULL,
        account_id BIGINT NOT NULL,
        product_id BIGINT NOT NULL,
        order_no VARCHAR(100) NOT NULL UNIQUE,
        amount DECIMAL(18, 2) NOT NULL,
        points DECIMAL(18, 4) NOT NULL,
        bonus_points DECIMAL(18, 4) NOT NULL DEFAULT 0,
        pay_channel ENUM('alipay', 'wechat', 'card') NOT NULL,
        status ENUM('pending', 'paid', 'failed', 'refunded') NOT NULL DEFAULT 'pending',
        paid_at TIMESTAMP(3) NULL,
        notify_id VARCHAR(255) NULL,
        idempotency_key VARCHAR(255) NULL,
        created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
        CONSTRAINT payment_orders_tenant_fk FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE RESTRICT,
        CONSTRAINT payment_orders_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE RESTRICT,
        CONSTRAINT payment_orders_account_fk FOREIGN KEY (account_id) REFERENCES credit_accounts (id) ON DELETE RESTRICT,
        CONSTRAINT payment_orders_product_fk FOREIGN KEY (product_id) REFERENCES recharge_products (id) ON DELETE RESTRICT,
        CONSTRAINT payment_orders_amount_nonnegative_ck CHECK (amount >= 0),
        CONSTRAINT payment_orders_points_nonnegative_ck CHECK (points >= 0),
        CONSTRAINT payment_orders_bonus_points_nonnegative_ck CHECK (bonus_points >= 0),
        INDEX payment_orders_tenant_id_idx (tenant_id),
        INDEX payment_orders_user_id_idx (user_id),
        INDEX payment_orders_account_id_idx (account_id),
        INDEX payment_orders_product_id_idx (product_id),
        INDEX payment_orders_status_idx (status),
        INDEX payment_orders_notify_id_idx (notify_id),
        INDEX payment_orders_idempotency_key_idx (idempotency_key)
      )`,
      `CREATE TABLE IF NOT EXISTS billing_tasks (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        tenant_id BIGINT NULL,
        user_id BIGINT NOT NULL,
        account_id BIGINT NOT NULL,
        application_id BIGINT NOT NULL,
        function_id BIGINT NOT NULL,
        biz_type VARCHAR(100) NOT NULL,
        biz_id VARCHAR(255) NOT NULL,
        estimated_points DECIMAL(18, 4) NOT NULL DEFAULT 0,
        frozen_points DECIMAL(18, 4) NOT NULL DEFAULT 0,
        settled_points DECIMAL(18, 4) NOT NULL DEFAULT 0,
        status ENUM('estimated', 'frozen', 'settled', 'refunded', 'failed', 'cancelled') NOT NULL DEFAULT 'estimated',
        created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
        CONSTRAINT billing_tasks_tenant_fk FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE RESTRICT,
        CONSTRAINT billing_tasks_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE RESTRICT,
        CONSTRAINT billing_tasks_account_fk FOREIGN KEY (account_id) REFERENCES credit_accounts (id) ON DELETE RESTRICT,
        CONSTRAINT billing_tasks_application_fk FOREIGN KEY (application_id) REFERENCES applications (id) ON DELETE RESTRICT,
        CONSTRAINT billing_tasks_function_fk FOREIGN KEY (function_id) REFERENCES application_functions (id) ON DELETE RESTRICT,
        CONSTRAINT billing_tasks_estimated_points_nonnegative_ck CHECK (estimated_points >= 0),
        CONSTRAINT billing_tasks_frozen_points_nonnegative_ck CHECK (frozen_points >= 0),
        CONSTRAINT billing_tasks_settled_points_nonnegative_ck CHECK (settled_points >= 0),
        INDEX billing_tasks_tenant_id_idx (tenant_id),
        INDEX billing_tasks_user_id_idx (user_id),
        INDEX billing_tasks_account_id_idx (account_id),
        INDEX billing_tasks_application_id_idx (application_id),
        INDEX billing_tasks_function_id_idx (function_id),
        INDEX billing_tasks_biz_ref_idx (biz_type, biz_id),
        INDEX billing_tasks_status_idx (status)
      )`,
      `CREATE TABLE IF NOT EXISTS billing_locks (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        billing_task_id BIGINT NOT NULL,
        tenant_id BIGINT NULL,
        user_id BIGINT NOT NULL,
        account_id BIGINT NOT NULL,
        lock_type ENUM('freeze', 'settle') NOT NULL,
        points DECIMAL(18, 4) NOT NULL,
        status ENUM('active', 'released', 'expired') NOT NULL DEFAULT 'active',
        expire_at TIMESTAMP(3) NULL,
        created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
        CONSTRAINT billing_locks_billing_task_fk FOREIGN KEY (billing_task_id) REFERENCES billing_tasks (id) ON DELETE RESTRICT,
        CONSTRAINT billing_locks_tenant_fk FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE RESTRICT,
        CONSTRAINT billing_locks_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE RESTRICT,
        CONSTRAINT billing_locks_account_fk FOREIGN KEY (account_id) REFERENCES credit_accounts (id) ON DELETE RESTRICT,
        CONSTRAINT billing_locks_billing_task_unique UNIQUE (billing_task_id),
        CONSTRAINT billing_locks_points_positive_ck CHECK (points > 0),
        INDEX billing_locks_tenant_id_idx (tenant_id),
        INDEX billing_locks_user_id_idx (user_id),
        INDEX billing_locks_account_id_idx (account_id),
        INDEX billing_locks_status_idx (status),
        INDEX billing_locks_expire_at_idx (expire_at)
      )`,
      `CREATE TABLE IF NOT EXISTS payment_callbacks (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        payment_order_id BIGINT NOT NULL,
        callback_type VARCHAR(64) NOT NULL,
        notify_id VARCHAR(255) NULL,
        raw_data JSON NOT NULL,
        sign VARCHAR(512) NULL,
        status VARCHAR(32) NOT NULL,
        created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        CONSTRAINT payment_callbacks_payment_order_fk FOREIGN KEY (payment_order_id) REFERENCES payment_orders (id) ON DELETE RESTRICT,
        INDEX payment_callbacks_payment_order_id_idx (payment_order_id),
        INDEX payment_callbacks_notify_id_idx (notify_id)
      )`,
      `CREATE TABLE IF NOT EXISTS credit_transactions (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        tenant_id BIGINT NULL,
        user_id BIGINT NOT NULL,
        account_id BIGINT NOT NULL,
        billing_task_id BIGINT NULL,
        payment_order_id BIGINT NULL,
        application_id BIGINT NULL,
        function_id BIGINT NULL,
        txn_type ENUM('estimate', 'freeze', 'settle', 'refund', 'grant', 'recharge', 'bonus', 'adjustment', 'commission_grant') NOT NULL,
        points DECIMAL(18, 4) NOT NULL,
        balance_before DECIMAL(18, 4) NOT NULL,
        balance_after DECIMAL(18, 4) NOT NULL,
        biz_type VARCHAR(100) NULL,
        biz_id VARCHAR(255) NULL,
        ref_txn_id BIGINT NULL,
        remark TEXT NULL,
        created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        CONSTRAINT credit_transactions_tenant_fk FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE RESTRICT,
        CONSTRAINT credit_transactions_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE RESTRICT,
        CONSTRAINT credit_transactions_account_fk FOREIGN KEY (account_id) REFERENCES credit_accounts (id) ON DELETE RESTRICT,
        CONSTRAINT credit_transactions_billing_task_fk FOREIGN KEY (billing_task_id) REFERENCES billing_tasks (id) ON DELETE RESTRICT,
        CONSTRAINT credit_transactions_payment_order_fk FOREIGN KEY (payment_order_id) REFERENCES payment_orders (id) ON DELETE RESTRICT,
        CONSTRAINT credit_transactions_application_fk FOREIGN KEY (application_id) REFERENCES applications (id) ON DELETE RESTRICT,
        CONSTRAINT credit_transactions_function_fk FOREIGN KEY (function_id) REFERENCES application_functions (id) ON DELETE RESTRICT,
        CONSTRAINT credit_transactions_ref_txn_fk FOREIGN KEY (ref_txn_id) REFERENCES credit_transactions (id) ON DELETE RESTRICT,
        INDEX credit_transactions_tenant_id_idx (tenant_id),
        INDEX credit_transactions_user_id_idx (user_id),
        INDEX credit_transactions_account_id_idx (account_id),
        INDEX credit_transactions_billing_task_id_idx (billing_task_id),
        INDEX credit_transactions_payment_order_id_idx (payment_order_id),
        INDEX credit_transactions_type_created_idx (txn_type, created_at),
        INDEX credit_transactions_biz_ref_idx (biz_type, biz_id)
      )`,
      `CREATE TABLE IF NOT EXISTS agent_relations (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        agent_user_id BIGINT NOT NULL,
        referred_user_id BIGINT NOT NULL,
        tenant_id BIGINT NULL,
        relation_type ENUM('direct', 'indirect') NOT NULL,
        commission_rate DECIMAL(5, 4) NOT NULL,
        status VARCHAR(32) NOT NULL DEFAULT 'active',
        created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
        CONSTRAINT agent_relations_agent_user_fk FOREIGN KEY (agent_user_id) REFERENCES users (id) ON DELETE RESTRICT,
        CONSTRAINT agent_relations_referred_user_fk FOREIGN KEY (referred_user_id) REFERENCES users (id) ON DELETE RESTRICT,
        CONSTRAINT agent_relations_tenant_fk FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE RESTRICT,
        CONSTRAINT agent_relations_rate_ck CHECK (commission_rate >= 0 AND commission_rate <= 1),
        INDEX agent_relations_agent_user_id_idx (agent_user_id),
        INDEX agent_relations_referred_user_id_idx (referred_user_id),
        INDEX agent_relations_tenant_id_idx (tenant_id),
        INDEX agent_relations_status_idx (status)
      )`,
      `CREATE TABLE IF NOT EXISTS agent_commissions (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        agent_relation_id BIGINT NOT NULL,
        agent_user_id BIGINT NOT NULL,
        referred_user_id BIGINT NOT NULL,
        tenant_id BIGINT NULL,
        source_billing_task_id BIGINT NULL,
        source_transaction_id BIGINT NOT NULL,
        commission_transaction_id BIGINT NULL,
        application_id BIGINT NULL,
        function_id BIGINT NULL,
        consumed_points DECIMAL(18, 4) NOT NULL,
        commission_rate DECIMAL(5, 4) NOT NULL,
        commission_points DECIMAL(18, 4) NOT NULL,
        status ENUM('pending', 'settled', 'cancelled') NOT NULL DEFAULT 'pending',
        created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        settled_at TIMESTAMP(3) NULL,
        cancelled_at TIMESTAMP(3) NULL,
        CONSTRAINT agent_commissions_relation_fk FOREIGN KEY (agent_relation_id) REFERENCES agent_relations (id) ON DELETE RESTRICT,
        CONSTRAINT agent_commissions_agent_user_fk FOREIGN KEY (agent_user_id) REFERENCES users (id) ON DELETE RESTRICT,
        CONSTRAINT agent_commissions_referred_user_fk FOREIGN KEY (referred_user_id) REFERENCES users (id) ON DELETE RESTRICT,
        CONSTRAINT agent_commissions_tenant_fk FOREIGN KEY (tenant_id) REFERENCES tenants (id) ON DELETE RESTRICT,
        CONSTRAINT agent_commissions_source_billing_task_fk FOREIGN KEY (source_billing_task_id) REFERENCES billing_tasks (id) ON DELETE RESTRICT,
        CONSTRAINT agent_commissions_source_transaction_unique UNIQUE (source_transaction_id, agent_relation_id),
        CONSTRAINT agent_commissions_source_transaction_fk FOREIGN KEY (source_transaction_id) REFERENCES credit_transactions (id) ON DELETE RESTRICT,
        CONSTRAINT agent_commissions_commission_transaction_fk FOREIGN KEY (commission_transaction_id) REFERENCES credit_transactions (id) ON DELETE RESTRICT,
        CONSTRAINT agent_commissions_application_fk FOREIGN KEY (application_id) REFERENCES applications (id) ON DELETE RESTRICT,
        CONSTRAINT agent_commissions_function_fk FOREIGN KEY (function_id) REFERENCES application_functions (id) ON DELETE RESTRICT,
        INDEX agent_commissions_agent_user_id_idx (agent_user_id),
        INDEX agent_commissions_referred_user_id_idx (referred_user_id),
        INDEX agent_commissions_tenant_id_idx (tenant_id),
        INDEX agent_commissions_status_idx (status)
      )`
    ]
  },
  {
    name: "000003_phase_7_agent_approval",
    statements: [
      `CREATE TABLE IF NOT EXISTS platform_admins (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        user_id BIGINT NOT NULL,
        role ENUM('owner', 'admin', 'operator') NOT NULL DEFAULT 'admin',
        status ENUM('active', 'disabled') NOT NULL DEFAULT 'active',
        created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
        CONSTRAINT platform_admins_user_unique UNIQUE (user_id),
        CONSTRAINT platform_admins_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE RESTRICT,
        INDEX platform_admins_status_idx (status),
        INDEX platform_admins_role_idx (role)
      )`,
      `CREATE TABLE IF NOT EXISTS agent_profiles (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        user_id BIGINT NOT NULL,
        status ENUM('pending', 'approved', 'rejected', 'suspended') NOT NULL DEFAULT 'pending',
        applied_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        approved_by_user_id BIGINT NULL,
        approved_at TIMESTAMP(3) NULL,
        rejected_at TIMESTAMP(3) NULL,
        rejected_reason TEXT NULL,
        created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
        updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
        CONSTRAINT agent_profiles_user_unique UNIQUE (user_id),
        CONSTRAINT agent_profiles_user_fk FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE RESTRICT,
        CONSTRAINT agent_profiles_approved_by_user_fk FOREIGN KEY (approved_by_user_id) REFERENCES users (id) ON DELETE RESTRICT,
        INDEX agent_profiles_status_idx (status),
        INDEX agent_profiles_approved_by_user_id_idx (approved_by_user_id)
      )`
    ]
  },
  {
    name: "000003_users_username_identity",
    statements: [
      `ALTER TABLE users ADD COLUMN username VARCHAR(64) NULL AFTER id`,
      `CREATE UNIQUE INDEX users_username_idx ON users (username)`
    ]
  }
];

// Additive identity adapter; original tables and financial data remain unchanged.
MIGRATIONS.push({ name: "000009_entroqi_identity", statements: [
  `CREATE TABLE IF NOT EXISTS customer_external_identities (
    issuer VARCHAR(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    subject VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    user_id BIGINT NULL,
    account_id BIGINT NULL,
    PRIMARY KEY (issuer, subject),
    UNIQUE KEY identity_user_unique (user_id),
    UNIQUE KEY identity_account_unique (account_id),
    FOREIGN KEY (user_id) REFERENCES users(id),
    FOREIGN KEY (account_id) REFERENCES credit_accounts(id)
  )`
] });

// MySQL DDL commits implicitly. This migration checks existing data first and
// resumes by checking each index rather than assuming rollback undoes CREATE INDEX.
MIGRATIONS.push({ name: "000010_wallet_owner_currency_unique", statements: [], walletUniqueness: true });

async function ensureWalletUniqueness(connection) {
  for (const owner of ["user_id", "tenant_id"]) {
    const [duplicates] = await connection.query(`SELECT ${owner} AS owner_id, currency, COUNT(*) AS count
      FROM credit_accounts WHERE ${owner} IS NOT NULL GROUP BY ${owner}, currency HAVING COUNT(*) > 1 LIMIT 1`);
    if (duplicates.length) throw new Error(`Duplicate wallets for ${owner}; manual financial reconciliation required before migration`);
  }
  for (const [name, owner] of [["credit_accounts_user_currency_unique", "user_id"], ["credit_accounts_tenant_currency_unique", "tenant_id"]]) {
    const [indexes] = await connection.execute("SELECT index_name FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'credit_accounts' AND index_name = ?", [name]);
    if (!indexes.length) await connection.execute(`CREATE UNIQUE INDEX ${name} ON credit_accounts (${owner}, currency)`);
  }
}

MIGRATIONS.push({ name: "000011_company_identity_namespaces", statements: [
  `CREATE TABLE IF NOT EXISTS customer_identity_namespaces (
    issuer VARCHAR(100) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
    identity_mode ENUM('isolated','company') NOT NULL,
    onboarding ENUM('managed','self_service') NOT NULL
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS customer_application_namespaces (
    application VARCHAR(100) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
    issuer VARCHAR(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    UNIQUE KEY application_issuer_pair(application,issuer),
    FOREIGN KEY (issuer) REFERENCES customer_identity_namespaces(issuer)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS customer_application_memberships (
    application VARCHAR(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    issuer VARCHAR(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    subject VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    status ENUM('active','left','closed') NOT NULL,
    PRIMARY KEY(application,issuer,subject),
    FOREIGN KEY(application,issuer) REFERENCES customer_application_namespaces(application,issuer),
    FOREIGN KEY(issuer,subject) REFERENCES customer_external_identities(issuer,subject)
  ) ENGINE=InnoDB`
] });

MIGRATIONS.push({ name: "000012_operator_pricing_catalog", statements: [
  `CREATE TABLE IF NOT EXISTS pricing_products (
    product_code VARCHAR(130) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
    billing_type ENUM('one_time','monthly','usage') NOT NULL,
    revision BIGINT UNSIGNED NOT NULL DEFAULT 0,
    published_price_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS pricing_versions (
    id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
    product_code VARCHAR(130) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    revision BIGINT UNSIGNED NOT NULL,
    payload JSON NOT NULL,
    created_by VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    UNIQUE KEY pricing_revision_unique (product_code,revision),
    FOREIGN KEY (product_code) REFERENCES pricing_products(product_code)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS pricing_actions (
    actor_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    idempotency_key CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    request_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    response JSON NULL,
    created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY(actor_id,idempotency_key)
  ) ENGINE=InnoDB`,
  `CREATE TABLE IF NOT EXISTS pricing_publications (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    product_code VARCHAR(130) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    price_version_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    previous_price_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL,
    actor_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    note VARCHAR(1000) NOT NULL,
    created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    FOREIGN KEY(product_code) REFERENCES pricing_products(product_code),
    FOREIGN KEY(price_version_id) REFERENCES pricing_versions(id)
  ) ENGINE=InnoDB`
] });

const DOWN_TABLES = [
  "pricing_publications", "pricing_actions", "pricing_versions", "pricing_products",
  "customer_application_memberships",
  "customer_application_namespaces",
  "customer_identity_namespaces",
  "customer_external_identities",
  "agent_profiles",
  "platform_admins",
  "agent_commissions",
  "agent_relations",
  "credit_transactions",
  "payment_callbacks",
  "billing_locks",
  "billing_tasks",
  "payment_orders",
  "tenant_settlements",
  "idempotency_keys",
  "application_functions",
  "credit_accounts",
  "tenant_members",
  "recharge_products",
  "applications",
  "tenants",
  "users",
  "schema_migrations"
];

MIGRATIONS.push({
  name: "000013_company_application_products",
  statements: [`CREATE TABLE IF NOT EXISTS company_application_products (
    application_code VARCHAR(100) PRIMARY KEY,
    issuer VARCHAR(100) NOT NULL,
    product_key VARCHAR(100) NOT NULL UNIQUE,
    catalog_id VARCHAR(100) NULL UNIQUE,
    access_key VARCHAR(100) NOT NULL UNIQUE,
    base_path VARCHAR(160) NOT NULL UNIQUE,
    price_product_code VARCHAR(160) NOT NULL UNIQUE,
    created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    CONSTRAINT company_application_products_app_fk FOREIGN KEY (application_code) REFERENCES applications (code) ON DELETE RESTRICT
  ) ENGINE=InnoDB`]
});
DOWN_TABLES.unshift("company_application_products");

MIGRATIONS.push({
  name: "000014_commercial_offer_contracts",
  statements: [
    `CREATE TABLE IF NOT EXISTS commercial_trials (
      application VARCHAR(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      issuer VARCHAR(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      subject VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      price_version_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      started_at BIGINT UNSIGNED NOT NULL, expires_at BIGINT UNSIGNED NOT NULL,
      snapshot JSON NOT NULL, PRIMARY KEY(application,issuer,subject),
      FOREIGN KEY(price_version_id) REFERENCES pricing_versions(id)
    ) ENGINE=InnoDB`,
    `CREATE TABLE IF NOT EXISTS commercial_quotes (
      id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
      application VARCHAR(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      issuer VARCHAR(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      subject VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      price_version_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      snapshot JSON NOT NULL, expires_at BIGINT UNSIGNED NOT NULL,
      created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      FOREIGN KEY(price_version_id) REFERENCES pricing_versions(id),
      INDEX commercial_quote_subject(application,issuer,subject)
    ) ENGINE=InnoDB`,
    `CREATE TABLE IF NOT EXISTS commercial_grants (
      id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
      quote_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE,
      provider VARCHAR(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      payment_id VARCHAR(160) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      status ENUM('active','refunded') NOT NULL, snapshot JSON NOT NULL,
      created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      FOREIGN KEY(quote_id) REFERENCES commercial_quotes(id),
      UNIQUE KEY commercial_provider_payment(provider,payment_id)
    ) ENGINE=InnoDB`,
    `CREATE TABLE IF NOT EXISTS commercial_payment_events (
      provider VARCHAR(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      event_id VARCHAR(160) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      request_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
      response JSON NULL, created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      PRIMARY KEY(provider,event_id)
    ) ENGINE=InnoDB`
  ]
});
DOWN_TABLES.unshift('commercial_payment_events','commercial_grants','commercial_quotes','commercial_trials');

// Purchased intervals are relational, independently indexed by company identity/app.
MIGRATIONS.push({name:'000015_subscription_periods',statements:[
 `CREATE TABLE IF NOT EXISTS commercial_subscription_terms (
  grant_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  application VARCHAR(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  issuer VARCHAR(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  subject VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  price_version_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  interval_months SMALLINT UNSIGNED NOT NULL,
  amount_minor DECIMAL(16,0) UNSIGNED NOT NULL, currency CHAR(3) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  period_start BIGINT UNSIGNED NOT NULL, period_end BIGINT UNSIGNED NOT NULL,
  calendar_anchor_day SMALLINT UNSIGNED NOT NULL,
  FOREIGN KEY(grant_id) REFERENCES commercial_grants(id),
  FOREIGN KEY(price_version_id) REFERENCES pricing_versions(id),
  FOREIGN KEY(issuer,subject) REFERENCES customer_external_identities(issuer,subject),
  CONSTRAINT subscription_interval CHECK(interval_months IN (1,3,12,24)),
  CONSTRAINT subscription_dates CHECK(period_end>period_start),
  CONSTRAINT subscription_currency CHECK(currency='CNY'),
  CONSTRAINT subscription_anchor CHECK(calendar_anchor_day BETWEEN 1 AND 31),
  INDEX subscription_customer_access(application,issuer,subject,period_start,period_end)
 ) ENGINE=InnoDB`
]});
DOWN_TABLES.unshift('commercial_subscription_terms');

// Distinguish the subscription family from its1/3/12/24-month interval.
MIGRATIONS.push({name:'000016_subscription_price_family',statements:[
 "ALTER TABLE pricing_products MODIFY COLUMN billing_type ENUM('one_time','monthly','usage','subscription') NOT NULL"
]});

MIGRATIONS.push({name:'000017_staff_audit_events',statements:[
 `CREATE TABLE IF NOT EXISTS staff_audit_events (
  event_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  occurred_at BIGINT UNSIGNED NOT NULL,
  actor_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  action VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  target_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  reason VARCHAR(300) NOT NULL, details JSON NOT NULL,
  INDEX staff_audit_time(occurred_at,event_id), INDEX staff_audit_actor(actor_id,occurred_at)
 ) ENGINE=InnoDB`
]});
DOWN_TABLES.unshift('staff_audit_events');

// Additive bundle rule and aggregate purchase history; existing per-app grants remain authoritative.
MIGRATIONS.push({name:'000017_company_bundles',statements:[
 `CREATE TABLE IF NOT EXISTS bundle_rules (
 rule_key CHAR(64) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
 revision INT UNSIGNED NOT NULL DEFAULT 0, published_version_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL
 ) ENGINE=InnoDB`,
 `CREATE TABLE IF NOT EXISTS bundle_rule_versions (
 id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
 rule_key CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 revision INT UNSIGNED NOT NULL,payload JSON NOT NULL,created_by VARCHAR(64) NOT NULL,
 created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 UNIQUE KEY bundle_rule_revision(rule_key,revision),FOREIGN KEY(rule_key) REFERENCES bundle_rules(rule_key)
 ) ENGINE=InnoDB`,
 `CREATE TABLE IF NOT EXISTS bundle_quotes (
 id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
 issuer VARCHAR(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 subject VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 snapshot JSON NOT NULL,expires_at BIGINT UNSIGNED NOT NULL,
 created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
 FOREIGN KEY(issuer,subject) REFERENCES customer_external_identities(issuer,subject),INDEX bundle_quote_subject(issuer,subject)
 ) ENGINE=InnoDB`,
 `CREATE TABLE IF NOT EXISTS bundle_quote_items (
 bundle_quote_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 application VARCHAR(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 quote_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE,
 list_amount_minor DECIMAL(16,0) UNSIGNED NOT NULL,discount_minor DECIMAL(16,0) UNSIGNED NOT NULL,
 amount_minor DECIMAL(16,0) UNSIGNED NOT NULL,
 PRIMARY KEY(bundle_quote_id,application),FOREIGN KEY(bundle_quote_id) REFERENCES bundle_quotes(id),
 FOREIGN KEY(quote_id) REFERENCES commercial_quotes(id),
 CONSTRAINT bundle_line_money CHECK(amount_minor>0 AND list_amount_minor=discount_minor+amount_minor)
 ) ENGINE=InnoDB`,
 `CREATE TABLE IF NOT EXISTS bundle_payments (
 quote_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
 provider VARCHAR(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 payment_id VARCHAR(160) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
 status ENUM('active','refunded') NOT NULL,
 FOREIGN KEY(quote_id) REFERENCES bundle_quotes(id),UNIQUE KEY bundle_provider_payment(provider,payment_id)
 ) ENGINE=InnoDB`
]});
DOWN_TABLES.unshift('bundle_payments','bundle_quote_items','bundle_quotes','bundle_rule_versions','bundle_rules');

MIGRATIONS.push({name:'000018_alipay_subscription_orders',statements:[
 `CREATE TABLE IF NOT EXISTS alipay_subscription_orders (
  order_no VARCHAR(48) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  payment_mode ENUM('sandbox','production') NOT NULL,
  app_id VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  seller_id VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  quote_kind ENUM('single','bundle') NOT NULL,
  quote_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  issuer VARCHAR(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  subject VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  application VARCHAR(100) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  applications JSON NOT NULL,
  terms_revision VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  amount_minor DECIMAL(16,0) UNSIGNED NOT NULL,
  quoted_at BIGINT UNSIGNED NOT NULL,
  created_at BIGINT UNSIGNED NOT NULL,
  expires_at BIGINT UNSIGNED NOT NULL,
  period_start BIGINT UNSIGNED NOT NULL,
  period_end BIGINT UNSIGNED NOT NULL,
  trade_no VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  notified_paid_at BIGINT UNSIGNED NULL,
  paid_at BIGINT UNSIGNED NULL,
  refund_ack TINYINT UNSIGNED NOT NULL DEFAULT 0,
  status ENUM('awaiting','closed','paid','refund_pending','refunded') NOT NULL,
  UNIQUE KEY alipay_subscription_quote(payment_mode,quote_kind,quote_id),
  UNIQUE KEY alipay_subscription_trade(payment_mode,trade_no),
  INDEX alipay_subscription_customer(issuer,subject,status),
  FOREIGN KEY(issuer,subject) REFERENCES customer_external_identities(issuer,subject),
  CONSTRAINT alipay_subscription_amount CHECK(amount_minor>0),
  CONSTRAINT alipay_subscription_period CHECK(period_end>period_start AND expires_at>created_at)
 ) ENGINE=InnoDB`
]});
DOWN_TABLES.unshift('alipay_subscription_orders');

MIGRATIONS.push({name:'000019_direct_referrals',statements:[
 `CREATE TABLE IF NOT EXISTS referral_policies (
  scope_key VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  clearance VARCHAR(64) NULL, master_revision INT UNSIGNED NULL, revision INT UNSIGNED NOT NULL, bps SMALLINT UNSIGNED NOT NULL,
  actor VARCHAR(64) NOT NULL, reason VARCHAR(400) NOT NULL, effective_ms BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (scope_key,revision), INDEX switch_history(scope_key,master_revision,effective_ms,revision), CHECK (bps<=9900)
 ) ENGINE=InnoDB`,
 `CREATE TABLE IF NOT EXISTS referral_reviews (
  id CHAR(36) PRIMARY KEY, actor VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  decision JSON NOT NULL, expires_ms BIGINT UNSIGNED NOT NULL, confirmed_ms BIGINT UNSIGNED NULL
 ) ENGINE=InnoDB`,
 `CREATE TABLE IF NOT EXISTS referral_members (
  subject VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  code CHAR(16) CHARACTER SET ascii COLLATE ascii_bin UNIQUE NOT NULL,
  joined_ms BIGINT UNSIGNED NOT NULL, closed BOOLEAN NOT NULL DEFAULT FALSE,
  source_code CHAR(16) CHARACTER SET ascii COLLATE ascii_bin NULL, detached_ms BIGINT UNSIGNED NULL,
  member_clearance VARCHAR(64) NULL, member_epoch INT UNSIGNED NOT NULL DEFAULT 0,
  member_version INT UNSIGNED NOT NULL DEFAULT 0,
  personal_revision INT UNSIGNED NOT NULL DEFAULT 0, personal_clearance VARCHAR(64) NULL,
  invite_epoch INT UNSIGNED NULL, invite_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  invite_revision INT UNSIGNED NOT NULL DEFAULT 0, invite_clearance VARCHAR(64) NULL,
  discount_bps SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  reservation CHAR(36) NULL, slot_start BIGINT NULL, slot_end BIGINT NULL, INDEX by_quote(reservation), reserved_until BIGINT UNSIGNED NULL, consumed BOOLEAN NOT NULL DEFAULT FALSE,
  INDEX referral_ready (source_code,consumed,joined_ms), CHECK (code<>source_code),
  FOREIGN KEY(source_code) REFERENCES referral_members(code)
 ) ENGINE=InnoDB`,
 `CREATE TABLE IF NOT EXISTS referral_quotes (
  quote_id CHAR(36) PRIMARY KEY, buyer VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  reward_count INT UNSIGNED NOT NULL, reward_subject VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NULL,
  referrer_code CHAR(16) CHARACTER SET ascii COLLATE ascii_bin NULL,
  sale_state ENUM('pending','paid','refund_pending','refunded') NOT NULL DEFAULT 'pending',
  safety_days SMALLINT UNSIGNED NOT NULL, eligible_ms BIGINT UNSIGNED NULL,
  final_ms BIGINT UNSIGNED NULL, final_reference VARCHAR(96) UNIQUE, provider VARCHAR(40) NULL,
  INDEX direct_sales(referrer_code,sale_state,buyer), CHECK (safety_days BETWEEN 7 AND 365),
  payee_id BIGINT NULL, commission_bps SMALLINT UNSIGNED NOT NULL, member_revision INT UNSIGNED NULL,
  earning_clearance VARCHAR(64) NULL, personal_revision INT UNSIGNED NULL,
  invite_revision INT UNSIGNED NULL, invite_source CHAR(16) CHARACTER SET ascii COLLATE ascii_bin NULL,
  FOREIGN KEY(buyer) REFERENCES referral_members(subject), FOREIGN KEY(reward_subject) REFERENCES referral_members(subject)
 ) ENGINE=InnoDB`,
 `CREATE TABLE IF NOT EXISTS referral_commissions (
  quote_id CHAR(36) NOT NULL, entry_type ENUM('accrual','reversal') NOT NULL,
  buyer VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  payee_id BIGINT NOT NULL, paid_minor DECIMAL(16,0) NOT NULL, commission_bps SMALLINT UNSIGNED NOT NULL,
  amount_minor DECIMAL(16,0) NOT NULL, recorded_ms BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY(quote_id,entry_type), INDEX payee_statement(payee_id,recorded_ms),
  INDEX buyer_sales(buyer,entry_type), FOREIGN KEY(quote_id) REFERENCES referral_quotes(quote_id)
 ) ENGINE=InnoDB`
]});
DOWN_TABLES.unshift('referral_commissions','referral_quotes','referral_members','referral_reviews','referral_policies');

MIGRATIONS.push({name:'000020_subscription_benefits',statements:[
 `CREATE TABLE IF NOT EXISTS commission_requests (
   id CHAR(36) PRIMARY KEY, payee_id BIGINT NOT NULL, amount_minor DECIMAL(24,0) NOT NULL,
   state ENUM('requested','paid','void') NOT NULL, requested_ms BIGINT NOT NULL,
   resolved_ms BIGINT NULL, actor VARCHAR(64) NULL, reference_id VARCHAR(96) UNIQUE,
   INDEX by_payee(payee_id,state), CHECK (amount_minor>0)
 ) ENGINE=InnoDB`,
 `CREATE TABLE IF NOT EXISTS benefit_controls (
   scope_key VARCHAR(160) CHARACTER SET ascii COLLATE ascii_bin NOT NULL, revision INT NOT NULL,
   actor VARCHAR(64) NOT NULL, reason VARCHAR(400) NOT NULL, payload JSON NOT NULL,
   recorded_ms BIGINT NOT NULL, PRIMARY KEY (scope_key,revision)
 ) ENGINE=InnoDB`,
 `CREATE TABLE IF NOT EXISTS benefit_terms (
   id CHAR(36) PRIMARY KEY, subject VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
   application VARCHAR(64) NOT NULL, kind ENUM('complimentary','paid') NOT NULL,
   starts BIGINT NOT NULL, ends BIGINT NOT NULL, anchor_day INT NOT NULL, months INT NOT NULL,
   credits INT NOT NULL, storage_mib INT NOT NULL, storage_rate INT NOT NULL DEFAULT 0, revoked BOOLEAN NOT NULL DEFAULT FALSE,
   actor VARCHAR(64) NULL, reason VARCHAR(400) NULL, recorded_ms BIGINT NOT NULL,
   INDEX by_subject(subject,application,starts,ends), CHECK (months BETWEEN 1 AND 24 AND credits>=0 AND ends>starts)
 ) ENGINE=InnoDB`,
 `CREATE TABLE IF NOT EXISTS benefit_usage (
   id CHAR(36) PRIMARY KEY, subject VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
   application VARCHAR(64) NOT NULL, resource ENUM('ai','compute','storage') NOT NULL,
   reserved INT NOT NULL, actual INT NULL, volume_mib INT NULL, duration_hours INT NULL, created_ms BIGINT NOT NULL, settled_ms BIGINT NULL,
   INDEX by_subject(subject,application), CHECK((reserved>0 OR (reserved=0 AND resource='storage')) AND (actual IS NULL OR actual BETWEEN 0 AND reserved))
 ) ENGINE=InnoDB`
]});
DOWN_TABLES.unshift('benefit_usage','benefit_terms','benefit_controls','commission_requests');

// NULL preserves legacy registration attribution. A claim never rewrites the
// origin of a registration event, even if the outbox retries it after a claim.
MIGRATIONS.push({ name: '000021_profile_invitations', statements: [
  'ALTER TABLE referral_members ADD COLUMN claimed_ms BIGINT UNSIGNED NULL'
] });

MIGRATIONS.push({name:'000022_prepaid_reviews',statements:[
 `CREATE TABLE IF NOT EXISTS membership_reviews (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  subject VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  snapshot JSON NOT NULL, digest CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  expires_ms BIGINT UNSIGNED NOT NULL, accepted_ms BIGINT UNSIGNED NULL,
  receipt_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  payment_ref VARCHAR(160) CHARACTER SET ascii COLLATE ascii_bin UNIQUE NULL,
  paid_ms BIGINT UNSIGNED NULL, starts_ms BIGINT UNSIGNED NOT NULL, ends_ms BIGINT UNSIGNED NOT NULL,
  cancelled_ms BIGINT UNSIGNED NULL,
  INDEX review_customer(subject,ends_ms), INDEX review_pending(subject,expires_ms)
 ) ENGINE=InnoDB`,
 `CREATE TABLE IF NOT EXISTS membership_rewards (
  buyer VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  review_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL UNIQUE,
  payee VARCHAR(191) CHARACTER SET ascii COLLATE ascii_bin NULL,
  window_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL UNIQUE,
  decision JSON NOT NULL, starts_ms BIGINT UNSIGNED NULL, ends_ms BIGINT UNSIGNED NULL,
  used_by CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NULL, reversed_ms BIGINT UNSIGNED NULL,
  FOREIGN KEY(review_id) REFERENCES membership_reviews(id),
  FOREIGN KEY(used_by) REFERENCES membership_reviews(id),
  INDEX reward_coverage(payee,ends_ms)
 ) ENGINE=InnoDB`,
 `CREATE TABLE IF NOT EXISTS membership_refund_reviews (
  id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  review_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL, recorded_ms BIGINT UNSIGNED NOT NULL,
  evidence JSON NOT NULL, FOREIGN KEY(review_id) REFERENCES membership_reviews(id)
 ) ENGINE=InnoDB`,
]});
DOWN_TABLES.unshift('membership_refund_reviews','membership_rewards','membership_reviews');

MIGRATIONS.push({name:'000023_membership_funding',statements:[
 `CREATE TABLE IF NOT EXISTS membership_funding (
  review_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  allocation JSON NOT NULL,
  FOREIGN KEY(review_id) REFERENCES membership_reviews(id)
 ) ENGINE=InnoDB`
]});
DOWN_TABLES.unshift('membership_funding');

MIGRATIONS.push({name:'000024_membership_refund_requests',statements:[
 `CREATE TABLE IF NOT EXISTS membership_refund_requests (
  review_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
  requested_ms BIGINT UNSIGNED NOT NULL,
  reason ENUM('change','service','billing','other') NOT NULL,
  INDEX membership_request_time(requested_ms,review_id),
  FOREIGN KEY(review_id) REFERENCES membership_funding(review_id)
 ) ENGINE=InnoDB`
]});
DOWN_TABLES.unshift('membership_refund_requests');

MIGRATIONS.push({name:'000025_membership_commissions',statements:[
 `CREATE TABLE IF NOT EXISTS membership_commissions (
   review_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
   installment TINYINT UNSIGNED NOT NULL, payee_id BIGINT NOT NULL,
   base_minor BIGINT UNSIGNED NOT NULL, bps SMALLINT UNSIGNED NOT NULL,
   amount_minor BIGINT UNSIGNED NOT NULL, remaining_minor BIGINT UNSIGNED NOT NULL,
   eligible_ms BIGINT UNSIGNED NOT NULL, cleared_ms BIGINT UNSIGNED NULL,
   clearance VARCHAR(64) NOT NULL, evidence_ref VARCHAR(96) NULL, actor VARCHAR(64) NULL,
   PRIMARY KEY(review_id,installment), INDEX cash_review(payee_id,eligible_ms),
   FOREIGN KEY(review_id) REFERENCES membership_reviews(id), FOREIGN KEY(payee_id) REFERENCES users(id),
   CHECK(installment BETWEEN 1 AND 12 AND bps<10000 AND remaining_minor<=amount_minor)
 ) ENGINE=InnoDB`,
 `CREATE TABLE IF NOT EXISTS membership_offsets (
   review_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin PRIMARY KEY,
   payee_id BIGINT NOT NULL, amount_minor BIGINT UNSIGNED NOT NULL,
   restored_minor BIGINT UNSIGNED NOT NULL DEFAULT 0,
   INDEX offset_balance(payee_id), FOREIGN KEY(review_id) REFERENCES membership_reviews(id),
   FOREIGN KEY(payee_id) REFERENCES users(id), CHECK(amount_minor>0 AND restored_minor<=amount_minor)
 ) ENGINE=InnoDB`
]});
DOWN_TABLES.unshift('membership_offsets','membership_commissions');

function mysqlConfig() {
  return {
    ...require("../src/config/mysql-trust.cjs")(),
    host: process.env.MYSQL_HOST ?? "127.0.0.1",
    port: Number(process.env.MYSQL_PORT ?? 3306),
    user: process.env.MYSQL_USER ?? "credits",
    password: process.env.MYSQL_PASSWORD ?? "credits",
    database: process.env.MYSQL_DATABASE ?? "credits_platform",
    multipleStatements: false
  };
}

async function ensureMigrationTable(connection) {
  await connection.execute(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name VARCHAR(255) PRIMARY KEY,
      run_on TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
    )
  `);
}

async function up(connection) {
  await ensureMigrationTable(connection);

  for (const migration of MIGRATIONS) {
    const [existing] = await connection.execute("SELECT name FROM schema_migrations WHERE name = ? LIMIT 1", [
      migration.name
    ]);
    if (existing.length) {
      console.log(`Already applied: ${migration.name}`);
      continue;
    }

    if (migration.walletUniqueness) await ensureWalletUniqueness(connection);
    await connection.beginTransaction();
    try {
      for (const statement of migration.statements) {
        await connection.execute(statement);
      }
      await connection.execute("INSERT INTO schema_migrations (name) VALUES (?)", [migration.name]);
      await connection.commit();
      console.log(`Applied: ${migration.name}`);
    } catch (error) {
      await connection.rollback();
      throw error;
    }
  }
}

async function down(connection) {
  await connection.query("SET FOREIGN_KEY_CHECKS = 0");
  try {
    for (const table of DOWN_TABLES) {
      await connection.execute(`DROP TABLE IF EXISTS ${table}`);
      console.log(`Dropped: ${table}`);
    }
  } finally {
    await connection.query("SET FOREIGN_KEY_CHECKS = 1");
  }
}

async function main() {
  const connection = await mysql.createConnection(mysqlConfig());
  try {
    if (process.argv.includes("--down")) {
      await down(connection);
    } else {
      await up(connection);
    }
  } finally {
    await connection.end();
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = {
  MIGRATION_NAMES: MIGRATIONS.map(({ name }) => name),
  ensureWalletUniqueness
};
