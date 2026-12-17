-- Register Mada Commerce Premium in the central AppForge licence catalog.
-- Safe on existing installations: never overwrite an existing product status or Cloud policy.
INSERT OR IGNORE INTO products(product_id,name,status,created_at)
VALUES('MADACOMMERCE','Mada Commerce Premium','active',CURRENT_TIMESTAMP);

-- Trial Cloud rights require an explicit product-level policy.
-- Keep collaboration and multi-user workspace disabled by default.
INSERT OR IGNORE INTO product_cloud_policies
  (product_id,cloud_enabled,collaboration_enabled,max_users,max_devices,workspace_enabled,updated_at,updated_by)
SELECT 'MADACOMMERCE',1,0,1,10,0,CURRENT_TIMESTAMP,'migration'
WHERE EXISTS (
  SELECT 1 FROM products
  WHERE product_id='MADACOMMERCE' AND status='active'
);
