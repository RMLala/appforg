import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';

function database() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  const dir = new URL('../migrations/', import.meta.url);
  for (const file of fs.readdirSync(dir).filter(name => name.endsWith('.sql')).sort()) {
    db.exec(fs.readFileSync(new URL(file, dir), 'utf8'));
  }
  return db;
}

test('workspace collaboration migration creates the isolated multi-user schema', () => {
  const db = database();
  try {
    const expected = [
      'workspaces',
      'workspace_users',
      'workspace_memberships',
      'workspace_invitations',
      'workspace_sessions',
      'workspace_audit_log',
      'workspace_snapshots',
      'workspace_login_limits'
    ];
    const actual = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name);
    for (const name of expected) assert.ok(actual.includes(name), `missing table ${name}`);
    const userColumns = db.prepare("PRAGMA table_info(workspace_users)").all().map(column => column.name);
    assert.ok(userColumns.includes('password_salt'), 'password_salt migration must be applied');
    assert.ok(userColumns.includes('password_scheme'), 'password scheme must be explicit');
    const invitationIndex = db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_workspace_invitation_pending_email'").get();
    assert.ok(invitationIndex?.sql?.includes("WHERE status='pending'"), 'pending invitation email must be unique per workspace');

    db.prepare("INSERT INTO products(product_id,name,status,created_at) VALUES(?,?,?,?)")
      .run('CPV-TEST', 'CPV test fixture', 'active', '2026-12-12T00:00:00.000Z');
    db.prepare("INSERT INTO licenses(id,product_id,customer_name,customer_email,code_hash,status,paid_confirmed,plan,max_devices,expires_at,payment_reference,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
      .run('lic-cpv-test', 'CPV-TEST', 'Synthetic test', '', 'synthetic-code-hash', 'active', 1, 'annual', 3, null, 'SYNTHETIC-NO-PAYMENT', '2026-12-12T00:00:00.000Z');

    db.prepare("INSERT INTO workspaces(id,product_id,license_id,name,created_at,updated_at) VALUES(?,?,?,?,?,?)")
      .run('ws-one', 'CPV-TEST', 'lic-cpv-test', 'CPV test workspace', '2026-12-12T00:00:00.000Z', '2026-12-12T00:00:00.000Z');
    assert.throws(() => db.prepare("INSERT INTO workspaces(id,product_id,license_id,name,created_at,updated_at) VALUES(?,?,?,?,?,?)")
      .run('ws-two', 'CPV-TEST', 'lic-cpv-test', 'Duplicate workspace', '2026-12-12T00:00:00.000Z', '2026-12-12T00:00:00.000Z'));

    db.prepare("INSERT INTO workspace_users(id,workspace_id,email_normalized,display_name,password_hash,password_scheme,status,created_at) VALUES(?,?,?,?,?,?,?,?)")
      .run('user-owner', 'ws-one', 'owner@example.invalid', 'Synthetic owner', 'test-hash-only', 'test-fixture', 'active', '2026-12-12T00:00:00.000Z');
    db.prepare("INSERT INTO workspace_memberships(workspace_id,user_id,role,status,created_at,updated_at) VALUES(?,?,?,?,?,?)")
      .run('ws-one', 'user-owner', 'owner', 'active', '2026-12-12T00:00:00.000Z', '2026-12-12T00:00:00.000Z');

    assert.throws(() => db.prepare("INSERT INTO workspace_memberships(workspace_id,user_id,role,status,created_at,updated_at) VALUES(?,?,?,?,?,?)")
      .run('ws-one', 'user-owner', 'superadmin', 'active', '2026-12-12T00:00:00.000Z', '2026-12-12T00:00:00.000Z'));
    assert.throws(() => db.prepare("INSERT INTO workspace_users(id,workspace_id,email_normalized,display_name,password_hash,password_scheme,status,created_at) VALUES(?,?,?,?,?,?,?,?)")
      .run('user-duplicate', 'ws-one', 'owner@example.invalid', 'Duplicate', 'test-hash-only', 'test-fixture', 'active', '2026-12-12T00:00:00.000Z'));

    db.prepare("INSERT INTO workspace_snapshots(workspace_id,resource,revision,payload,updated_by,updated_at) VALUES(?,?,?,?,?,?)")
      .run('ws-one', 'meetings', 1, '{"items":[]}', 'user-owner', '2026-12-12T00:00:00.000Z');
    assert.equal(db.prepare('SELECT revision FROM workspace_snapshots WHERE workspace_id=? AND resource=?').get('ws-one', 'meetings').revision, 1);
  } finally {
    db.close();
  }
});

test('Licence mode migration preserves existing workspaces and makes legacy owner lifetime', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  const dir = new URL('../migrations/', import.meta.url);
  const files = fs.readdirSync(dir).filter(name => name.endsWith('.sql')).sort();
  for (const file of files.filter(name => name < '0014_license_modes_owner_master.sql')) {
    db.exec(fs.readFileSync(new URL(file, dir), 'utf8'));
  }
  try {
    const now = '2026-12-23T00:00:00.000Z';
    const future = '2030-12-31T00:00:00.000Z';
    db.prepare("INSERT INTO products(product_id,name,status,created_at) VALUES(?,?,?,?)")
      .run('APPFORGE-STUDIO', 'Business Manager', 'active', now);
    db.prepare("INSERT INTO products(product_id,name,status,created_at) VALUES(?,?,?,?)")
      .run('CPV-MIGRATION', 'CPV migration fixture', 'active', now);
    const insertLicense = db.prepare("INSERT INTO licenses(id,product_id,customer_name,customer_email,code_hash,status,paid_confirmed,plan,max_devices,expires_at,payment_reference,created_at,license_type) VALUES(?,?,?,?,?,'active',1,?,5,?,?,?,?)");
    insertLicense.run('legacy-owner', 'APPFORGE-STUDIO', 'Legacy owner', '', 'owner-hash', 'lifetime', future, 'OWNER-TEST', now, 'owner');
    insertLicense.run('legacy-cpv', 'CPV-MIGRATION', 'Legacy CPV', '', 'cpv-hash', 'annual', future, 'CPV-TEST', now, 'annual');
    db.prepare("INSERT INTO workspaces(id,product_id,license_id,name,status,created_at,updated_at) VALUES(?,?,?,?,'active',?,?)")
      .run('existing-cpv-workspace', 'CPV-MIGRATION', 'legacy-cpv', 'Existing CPV workspace', now, now);

    db.exec(fs.readFileSync(new URL('0014_license_modes_owner_master.sql', dir), 'utf8'));
    const owner = db.prepare("SELECT license_mode,plan,expires_at FROM licenses WHERE id='legacy-owner'").get();
    assert.equal(owner.license_mode, 'owner_master');
    assert.equal(owner.plan, 'lifetime');
    assert.equal(owner.expires_at, null);
    const cpv = db.prepare("SELECT license_mode,expires_at FROM licenses WHERE id='legacy-cpv'").get();
    assert.equal(cpv.license_mode, 'collaborative');
    assert.equal(cpv.expires_at, future);
  } finally {
    db.close();
  }
});
