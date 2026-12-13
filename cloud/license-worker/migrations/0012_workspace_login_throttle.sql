-- Persist login throttling per workspace and normalized email hash.
CREATE TABLE IF NOT EXISTS workspace_login_limits (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  email_hash TEXT NOT NULL,
  window_started_at TEXT NOT NULL,
  failed_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
  locked_until TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(workspace_id, email_hash)
);
CREATE INDEX IF NOT EXISTS idx_workspace_login_limits_lock ON workspace_login_limits(locked_until);
