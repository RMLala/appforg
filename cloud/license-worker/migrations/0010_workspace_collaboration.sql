-- Workspace collaboration foundation for products explicitly enabled by policy.
-- Does not change existing licence/device Cloud snapshots or enable collaboration by default.

CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY NOT NULL,
  product_id TEXT NOT NULL REFERENCES products(product_id),
  license_id TEXT NOT NULL REFERENCES licenses(id),
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','archived')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(product_id, license_id)
);
CREATE INDEX IF NOT EXISTS idx_workspaces_license ON workspaces(license_id, product_id, status);

CREATE TABLE IF NOT EXISTS workspace_users (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  email_normalized TEXT NOT NULL,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  password_scheme TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'invited' CHECK (status IN ('invited','active','suspended','disabled')),
  created_at TEXT NOT NULL,
  last_login_at TEXT,
  UNIQUE(workspace_id, email_normalized),
  UNIQUE(id, workspace_id)
);
CREATE INDEX IF NOT EXISTS idx_workspace_users_status ON workspace_users(workspace_id, status);

CREATE TABLE IF NOT EXISTS workspace_memberships (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner','admin','manager','editor','viewer')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('invited','active','suspended','revoked')),
  invited_by TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id, user_id),
  FOREIGN KEY(user_id, workspace_id) REFERENCES workspace_users(id, workspace_id) ON DELETE CASCADE,
  FOREIGN KEY(invited_by, workspace_id) REFERENCES workspace_users(id, workspace_id)
);
CREATE INDEX IF NOT EXISTS idx_workspace_memberships_user ON workspace_memberships(user_id, status);

CREATE TABLE IF NOT EXISTS workspace_invitations (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  email_normalized TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin','manager','editor','viewer')),
  token_hash TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','revoked','expired')),
  expires_at TEXT NOT NULL,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  accepted_at TEXT,
  FOREIGN KEY(created_by, workspace_id) REFERENCES workspace_users(id, workspace_id)
);
CREATE INDEX IF NOT EXISTS idx_workspace_invitations_pending ON workspace_invitations(workspace_id, status, expires_at);

CREATE TABLE IF NOT EXISTS workspace_sessions (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  installation_hash TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT,
  last_seen_at TEXT NOT NULL,
  FOREIGN KEY(workspace_id, user_id) REFERENCES workspace_memberships(workspace_id, user_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_workspace_sessions_user ON workspace_sessions(workspace_id, user_id, expires_at, revoked_at);
CREATE INDEX IF NOT EXISTS idx_workspace_sessions_install ON workspace_sessions(workspace_id, installation_hash, revoked_at);

CREATE TABLE IF NOT EXISTS workspace_audit_log (
  id TEXT PRIMARY KEY NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  actor_user_id TEXT,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  FOREIGN KEY(workspace_id, actor_user_id) REFERENCES workspace_memberships(workspace_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_workspace_audit_created ON workspace_audit_log(workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS workspace_snapshots (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  resource TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
  payload TEXT NOT NULL,
  updated_by TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id, resource),
  FOREIGN KEY(workspace_id, updated_by) REFERENCES workspace_memberships(workspace_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_workspace_snapshots_updated ON workspace_snapshots(workspace_id, updated_at DESC);
