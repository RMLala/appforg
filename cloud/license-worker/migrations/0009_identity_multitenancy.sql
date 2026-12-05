-- Mada Commerce multi-user / multi-store foundation.
-- Additive only: does not modify existing licence, activation or snapshot rows.
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS identity_tenants (
 tenant_id TEXT PRIMARY KEY, product_id TEXT NOT NULL, license_id TEXT NOT NULL,
 display_name TEXT NOT NULL, multi_user_enabled INTEGER NOT NULL DEFAULT 0 CHECK (multi_user_enabled IN (0,1)),
 multi_store_enabled INTEGER NOT NULL DEFAULT 0 CHECK (multi_store_enabled IN (0,1)),
 status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(product_id,license_id),
 FOREIGN KEY (license_id) REFERENCES licenses(id)
);
CREATE TABLE IF NOT EXISTS identity_users (
 user_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, username TEXT NOT NULL, username_normalized TEXT NOT NULL,
 display_name TEXT NOT NULL, password_hash TEXT NOT NULL, password_salt TEXT NOT NULL,
 password_iterations INTEGER NOT NULL CHECK (password_iterations >= 100000),
 status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_login_at TEXT,
 UNIQUE(tenant_id,username_normalized), UNIQUE(tenant_id,user_id),
 FOREIGN KEY (tenant_id) REFERENCES identity_tenants(tenant_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS identity_memberships (
 membership_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL,
 role TEXT NOT NULL CHECK (role IN ('owner','administrator','manager','salesperson','cashier','stock_manager')),
 status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(tenant_id,user_id), UNIQUE(tenant_id,membership_id),
 FOREIGN KEY (tenant_id,user_id) REFERENCES identity_users(tenant_id,user_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS identity_stores (
 store_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, store_code TEXT NOT NULL, name TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','inactive')),
 created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 UNIQUE(tenant_id,store_id), UNIQUE(tenant_id,store_code),
 FOREIGN KEY (tenant_id) REFERENCES identity_tenants(tenant_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS identity_membership_stores (
 tenant_id TEXT NOT NULL, membership_id TEXT NOT NULL, store_id TEXT NOT NULL, created_at TEXT NOT NULL,
 PRIMARY KEY(membership_id,store_id),
 FOREIGN KEY (tenant_id,membership_id) REFERENCES identity_memberships(tenant_id,membership_id) ON DELETE CASCADE,
 FOREIGN KEY (tenant_id,store_id) REFERENCES identity_stores(tenant_id,store_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS identity_sessions (
 session_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE,
 device_hash TEXT, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, last_seen_at TEXT, revoked_at TEXT,
 FOREIGN KEY (tenant_id,user_id) REFERENCES identity_users(tenant_id,user_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS identity_audit_log (
 event_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, actor_user_id TEXT, action TEXT NOT NULL,
 target_type TEXT, target_id TEXT, store_id TEXT, metadata_json TEXT, created_at TEXT NOT NULL,
 FOREIGN KEY (tenant_id,actor_user_id) REFERENCES identity_users(tenant_id,user_id),
 FOREIGN KEY (tenant_id) REFERENCES identity_tenants(tenant_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_identity_users_tenant_status ON identity_users(tenant_id,status);
CREATE INDEX IF NOT EXISTS idx_identity_memberships_user ON identity_memberships(tenant_id,user_id,status);
CREATE INDEX IF NOT EXISTS idx_identity_store_membership ON identity_membership_stores(tenant_id,store_id);
CREATE INDEX IF NOT EXISTS idx_identity_sessions_user_expiry ON identity_sessions(tenant_id,user_id,expires_at,revoked_at);
CREATE INDEX IF NOT EXISTS idx_identity_audit_tenant_date ON identity_audit_log(tenant_id,created_at);
