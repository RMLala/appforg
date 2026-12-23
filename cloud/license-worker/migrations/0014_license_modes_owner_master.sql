-- Explicit commercial access modes. Preserve existing licence rows and validity.
-- Legacy licences default to individual; legacy Business Manager owner licences are
-- migrated to the separate, non-expiring owner_master mode.
ALTER TABLE licenses
  ADD COLUMN license_mode TEXT NOT NULL DEFAULT 'individual'
  CHECK (license_mode IN ('individual','collaborative','owner_master'));

UPDATE licenses
SET license_mode = CASE
  WHEN COALESCE(license_type, plan) = 'owner' THEN 'owner_master'
  ELSE 'individual'
END;

CREATE INDEX IF NOT EXISTS idx_licenses_mode_status
  ON licenses(product_id, license_mode, status);

-- OWNER MASTER is always a lifetime internal entitlement.
UPDATE licenses
SET plan = 'lifetime', expires_at = NULL
WHERE license_mode = 'owner_master';
