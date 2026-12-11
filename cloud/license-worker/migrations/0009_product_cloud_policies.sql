-- Product-level Cloud and optional collaboration policy.
-- Existing products retain Cloud availability; collaboration stays disabled by default.
CREATE TABLE IF NOT EXISTS product_cloud_policies (
  product_id TEXT PRIMARY KEY NOT NULL REFERENCES products(product_id),
  cloud_enabled INTEGER NOT NULL DEFAULT 1 CHECK (cloud_enabled IN (0,1)),
  collaboration_enabled INTEGER NOT NULL DEFAULT 0 CHECK (collaboration_enabled IN (0,1)),
  max_users INTEGER NOT NULL DEFAULT 1 CHECK (max_users BETWEEN 1 AND 100),
  max_devices INTEGER NOT NULL DEFAULT 10 CHECK (max_devices BETWEEN 1 AND 10),
  workspace_enabled INTEGER NOT NULL DEFAULT 0 CHECK (workspace_enabled IN (0,1)),
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL DEFAULT 'migration'
);

INSERT OR IGNORE INTO product_cloud_policies
  (product_id, cloud_enabled, collaboration_enabled, max_users, max_devices, workspace_enabled, updated_at, updated_by)
SELECT product_id, 1, 0, 1, 10, 0, CURRENT_TIMESTAMP, 'migration'
FROM products;
