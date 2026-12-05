-- Brute-force protection for individual Mada Commerce accounts.
CREATE TABLE IF NOT EXISTS identity_login_attempts (
 tenant_id TEXT NOT NULL,
 username_hash TEXT NOT NULL,
 bucket INTEGER NOT NULL,
 failures INTEGER NOT NULL DEFAULT 0 CHECK (failures >= 0),
 PRIMARY KEY(tenant_id,username_hash,bucket),
 FOREIGN KEY (tenant_id) REFERENCES identity_tenants(tenant_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_identity_login_attempts_bucket ON identity_login_attempts(bucket,failures);
