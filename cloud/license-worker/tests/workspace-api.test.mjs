import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { webcrypto } from 'node:crypto';
import fs from 'node:fs';
import { handleWorkspace } from '../src/workspace.js';

globalThis.crypto ??= webcrypto;

const enc = new TextEncoder();
const b64u = bytes => Buffer.from(bytes).toString('base64url');
const sha256 = async value => Buffer.from(await webcrypto.subtle.digest('SHA-256', enc.encode(value))).toString('hex');

function makeD1(db) {
  return {
    prepare(sql) {
      let params = [];
      const statement = db.prepare(sql);
      const api = {
        bind(...values) { params = values; return api; },
        async first() { return statement.get(...params) ?? null; },
        async all() { return { results: statement.all(...params) }; },
        async run() {
          const result = statement.run(...params);
          return { meta: { changes: Number(result.changes || 0), last_row_id: Number(result.lastInsertRowid || 0) } };
        }
      };
      return api;
    },
    async batch(statements) {
      db.exec('BEGIN');
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    }
  };
}

async function signedCloudToken(privateKey, claims) {
  const payload = b64u(enc.encode(JSON.stringify(claims)));
  const signature = await webcrypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, enc.encode(payload));
  return payload + '.' + b64u(signature);
}

function request(path, method, body, token) {
  return new Request('https://worker.test' + path, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(token ? { Authorization: 'Bearer ' + token } : {})
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
}

test('workspace API supports one shared licence, named users and shared revisioned snapshots', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  const migrations = new URL('../migrations/', import.meta.url);
  for (const file of fs.readdirSync(migrations).filter(name => name.endsWith('.sql')).sort())
    db.exec(fs.readFileSync(new URL(file, migrations), 'utf8'));

  const productId = 'CPV-TEST';
  const licenseId = 'license-cpv-workspace';
  const installationId = 'test-installation-device-0001';
  const installationHash = await sha256(installationId);
  const timestamp = new Date().toISOString();
  db.prepare("INSERT INTO products(product_id,name,status,created_at) VALUES(?,?,?,?)")
    .run(productId, 'CPV test', 'active', timestamp);
  db.prepare("INSERT INTO licenses(id,product_id,customer_name,customer_email,code_hash,status,paid_confirmed,plan,max_devices,expires_at,payment_reference,created_at,cloud_enabled,license_mode) VALUES(?,?,?,?,?,'active',1,'annual',5,NULL,'TEST-ONLY',?,1,'collaborative')")
    .run(licenseId, productId, 'Synthetic customer', '', 'test-only-code-hash', timestamp);
  db.prepare("INSERT INTO activations(license_id,installation_hash,activated_at,last_seen) VALUES(?,?,?,?)")
    .run(licenseId, installationHash, timestamp, timestamp);
  db.prepare("INSERT INTO product_cloud_policies(product_id,cloud_enabled,collaboration_enabled,max_users,max_devices,workspace_enabled,updated_at,updated_by) VALUES(?,1,1,3,5,1,?,'test')")
    .run(productId, timestamp);

  const pair = await webcrypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const privateJwk = await webcrypto.subtle.exportKey('jwk', pair.privateKey);
  const env = { DB: makeD1(db), LICENSE_SIGNING_PRIVATE_JWK: JSON.stringify(privateJwk) };
  const cloudToken = await signedCloudToken(pair.privateKey, {
    v: 1, kind: 'cloud', scope: 'license', product: productId, access: licenseId,
    install: installationHash, iat: timestamp, exp: new Date(Date.now() + 3600000).toISOString()
  });

  try {
    const bootstrap = await handleWorkspace(
      request('/v1/workspace/bootstrap', 'POST', {
        workspaceName: 'CPV Organisation',
        ownerName: 'Compte propriétaire',
        username: 'owner1',
        password: 'Correct-Horse-Workspace-2026'
      }, cloudToken),
      env,
      new URL('https://worker.test/v1/workspace/bootstrap')
    );
    assert.equal(bootstrap.status, 201);
    const ownerData = await bootstrap.json();
    assert.equal(ownerData.user.role, 'owner');

    // The same organization licence may authorize a second device, subject to its device cap.
    const secondInstallationId = 'test-installation-device-0002';
    const sharedSecondInstallationHash = await sha256(secondInstallationId);
    db.prepare("INSERT INTO activations(license_id,installation_hash,activated_at,last_seen) VALUES(?,?,?,?)")
      .run(licenseId, sharedSecondInstallationHash, timestamp, timestamp);
    const secondCloudToken = await signedCloudToken(pair.privateKey, {
      v: 1, kind: 'cloud', scope: 'license', product: productId, access: licenseId,
      install: sharedSecondInstallationHash, iat: timestamp, exp: new Date(Date.now() + 3600000).toISOString()
    });

    const invitationResponse = await handleWorkspace(
      request('/v1/workspace/invitations', 'POST', {
        username: 'member1',
        role: 'editor'
      }, ownerData.session.token),
      env,
      new URL('https://worker.test/v1/workspace/invitations')
    );
    assert.equal(invitationResponse.status, 201);
    const invitationData = await invitationResponse.json();

    const accepted = await handleWorkspace(
      request('/v1/workspace/invitations/accept', 'POST', {
        invitationToken: invitationData.invitation.invitationToken,
        installationId: 'collaborator-install-device-0003',
        displayName: 'Collaborateur',
        username: 'member1',
        password: 'Another-Strong-Workspace-2026'
      }),
      env,
      new URL('https://worker.test/v1/workspace/invitations/accept')
    );
    assert.equal(accepted.status, 201);
    const acceptedData = await accepted.json();
    assert.equal(acceptedData.user.role, 'editor');
    assert.ok(acceptedData.session.token, 'invitation must return a ready-to-use workspace session');
    const acceptedMe = await handleWorkspace(
      request('/v1/workspace/me', 'GET', undefined, acceptedData.session.token),
      env,
      new URL('https://worker.test/v1/workspace/me')
    );
    assert.equal(acceptedMe.status, 200);

    // The invited collaborator can sign in again on this authorized device without a licence code.
    const login = await handleWorkspace(
      request('/v1/workspace/login', 'POST', {
        workspaceId: ownerData.workspace.id,
        installationId: 'collaborator-install-device-0003',
        username: 'member1',
        password: 'Another-Strong-Workspace-2026'
      }),
      env,
      new URL('https://worker.test/v1/workspace/login')
    );
    assert.equal(login.status, 200);
    const memberData = await login.json();

    // A distinct named user can authenticate on the second activated device using the same licence.
    const secondDeviceLogin = await handleWorkspace(
      request('/v1/workspace/login', 'POST', {
        username: 'member1',
        password: 'Another-Strong-Workspace-2026'
      }, secondCloudToken),
      env,
      new URL('https://worker.test/v1/workspace/login')
    );
    assert.equal(secondDeviceLogin.status, 200);
    const secondDeviceMember = await secondDeviceLogin.json();
    assert.equal(secondDeviceMember.user.id, memberData.user.id);
    const secondDeviceMe = await handleWorkspace(
      request('/v1/workspace/me', 'GET', undefined, secondDeviceMember.session.token),
      env,
      new URL('https://worker.test/v1/workspace/me')
    );
    assert.equal(secondDeviceMe.status, 200);

    const write = await handleWorkspace(
      request('/v1/workspace/snapshot?resource=accounts', 'PUT', {
        expectedRevision: 0,
        snapshot: { accounts: [{ id: 'A-1', label: 'Shared account' }] }
      }, ownerData.session.token),
      env,
      new URL('https://worker.test/v1/workspace/snapshot?resource=accounts')
    );
    assert.equal(write.status, 200);
    assert.equal((await write.json()).revision, 1);

    const read = await handleWorkspace(
      request('/v1/workspace/snapshot?resource=accounts', 'GET', undefined, memberData.session.token),
      env,
      new URL('https://worker.test/v1/workspace/snapshot?resource=accounts')
    );
    assert.equal(read.status, 200);
    const shared = await read.json();
    assert.equal(shared.revision, 1);
    assert.equal(shared.snapshot.accounts[0].label, 'Shared account');

    const conflict = await handleWorkspace(
      request('/v1/workspace/snapshot?resource=accounts', 'PUT', {
        expectedRevision: 0,
        snapshot: { accounts: [] }
      }, memberData.session.token),
      env,
      new URL('https://worker.test/v1/workspace/snapshot?resource=accounts')
    );
    assert.equal(conflict.status, 409);

    const viewerInvitation = await handleWorkspace(
      request('/v1/workspace/invitations', 'POST', { username: 'viewer1', role: 'viewer' }, ownerData.session.token),
      env, new URL('https://worker.test/v1/workspace/invitations')
    );
    assert.equal(viewerInvitation.status, 201);
    const viewerInviteData = await viewerInvitation.json();

    const duplicateInvitation = await handleWorkspace(
      request('/v1/workspace/invitations', 'POST', { username: 'viewer1', role: 'viewer' }, ownerData.session.token),
      env, new URL('https://worker.test/v1/workspace/invitations')
    );
    assert.equal(duplicateInvitation.status, 409);

    const viewerAccepted = await handleWorkspace(
      request('/v1/workspace/invitations/accept', 'POST', {
        invitationToken: viewerInviteData.invitation.invitationToken,
        installationId: 'viewer-installation-device-0004',
        displayName: 'Lecteur',
        username: 'viewer1',
        password: 'Viewer-Strong-Workspace-2026'
      }),
      env, new URL('https://worker.test/v1/workspace/invitations/accept')
    );
    assert.equal(viewerAccepted.status, 201);

    const deniedAdminPromotion = await handleWorkspace(
      request('/v1/workspace/users/' + memberData.user.id, 'PATCH', { role: 'admin' }, ownerData.session.token),
      env, new URL('https://worker.test/v1/workspace/users/' + memberData.user.id)
    );
    assert.equal(deniedAdminPromotion.status, 400);
    const deniedEditorInvite = await handleWorkspace(
      request('/v1/workspace/invitations', 'POST', { role: 'viewer' }, memberData.session.token),
      env, new URL('https://worker.test/v1/workspace/invitations')
    );
    assert.equal(deniedEditorInvite.status, 403);
    const demoteMember = await handleWorkspace(
      request('/v1/workspace/users/' + memberData.user.id, 'PATCH', { role: 'editor' }, ownerData.session.token),
      env, new URL('https://worker.test/v1/workspace/users/' + memberData.user.id)
    );
    assert.equal(demoteMember.status, 200);
    const refreshedMemberLogin = await handleWorkspace(
      request('/v1/workspace/login', 'POST', {
        username: 'member1',
        password: 'Another-Strong-Workspace-2026'
      }, cloudToken),
      env, new URL('https://worker.test/v1/workspace/login')
    );
    assert.equal(refreshedMemberLogin.status, 200);
    memberData.session = (await refreshedMemberLogin.json()).session;

    const viewerLogin = await handleWorkspace(
      request('/v1/workspace/login', 'POST', {
        workspaceId: ownerData.workspace.id,
        installationId: 'viewer-installation-device-0004',
        username: 'viewer1', password: 'Viewer-Strong-Workspace-2026'
      }),
      env, new URL('https://worker.test/v1/workspace/login')
    );
    assert.equal(viewerLogin.status, 200);
    const viewerData = await viewerLogin.json();

    const deniedWrite = await handleWorkspace(
      request('/v1/workspace/snapshot?resource=accounts', 'PUT', {
        expectedRevision: 1, snapshot: { accounts: [] }
      }, viewerData.session.token),
      env, new URL('https://worker.test/v1/workspace/snapshot?resource=accounts')
    );
    assert.equal(deniedWrite.status, 403);

    // Viewer must be denied all workspace administration and audit endpoints, not only snapshot writes.
    const viewerUsers = await handleWorkspace(
      request('/v1/workspace/users', 'GET', undefined, viewerData.session.token),
      env, new URL('https://worker.test/v1/workspace/users')
    );
    assert.equal(viewerUsers.status, 403);
    const viewerAudit = await handleWorkspace(
      request('/v1/workspace/audit', 'GET', undefined, viewerData.session.token),
      env, new URL('https://worker.test/v1/workspace/audit')
    );
    assert.equal(viewerAudit.status, 403);
    const viewerInvite = await handleWorkspace(
      request('/v1/workspace/invitations', 'POST', { role: 'viewer' }, viewerData.session.token),
      env, new URL('https://worker.test/v1/workspace/invitations')
    );
    assert.equal(viewerInvite.status, 403);

    const quotaInvitation = await handleWorkspace(
      request('/v1/workspace/invitations', 'POST', { role: 'viewer' }, ownerData.session.token),
      env, new URL('https://worker.test/v1/workspace/invitations')
    );
    assert.equal(quotaInvitation.status, 409);

    const userList = await handleWorkspace(
      request('/v1/workspace/users', 'GET', undefined, ownerData.session.token),
      env, new URL('https://worker.test/v1/workspace/users')
    );
    assert.equal(userList.status, 200);
    assert.equal((await userList.json()).users.length, 3);

    const suspendViewer = await handleWorkspace(
      request('/v1/workspace/users/' + viewerData.user.id, 'PATCH', { status: 'suspended' }, ownerData.session.token),
      env, new URL('https://worker.test/v1/workspace/users/' + viewerData.user.id)
    );
    assert.equal(suspendViewer.status, 200);
    assert.equal((await suspendViewer.json()).sessionsRevoked, true);

    const suspendedViewerAccess = await handleWorkspace(
      request('/v1/workspace/me', 'GET', undefined, viewerData.session.token),
      env, new URL('https://worker.test/v1/workspace/me')
    );
    assert.equal(suspendedViewerAccess.status, 401);

    const auditLog = await handleWorkspace(
      request('/v1/workspace/audit?limit=20', 'GET', undefined, ownerData.session.token),
      env, new URL('https://worker.test/v1/workspace/audit?limit=20')
    );
    assert.equal(auditLog.status, 200);
    const auditData = await auditLog.json();
    assert.ok(auditData.events.some(event => event.action === 'user.updated'));

    const logout = await handleWorkspace(
      request('/v1/workspace/logout', 'POST', {}, memberData.session.token),
      env, new URL('https://worker.test/v1/workspace/logout')
    );
    assert.equal(logout.status, 200);
    const revokedSession = await handleWorkspace(
      request('/v1/workspace/me', 'GET', undefined, memberData.session.token),
      env, new URL('https://worker.test/v1/workspace/me')
    );
    assert.equal(revokedSession.status, 401);

    // A second organization with its own licence must never see CPV workspace snapshots.
    const suspendedWorkspaceInvite = await handleWorkspace(
      request('/v1/workspace/invitations', 'POST', { role: 'viewer' }, ownerData.session.token),
      env, new URL('https://worker.test/v1/workspace/invitations')
    );
    assert.equal(suspendedWorkspaceInvite.status, 201);
    const suspendedInviteData = await suspendedWorkspaceInvite.json();
    db.prepare("UPDATE workspaces SET status='suspended' WHERE id=?").run(ownerData.workspace.id);
    const deniedSuspendedAccept = await handleWorkspace(
      request('/v1/workspace/invitations/accept', 'POST', {
        invitationToken: suspendedInviteData.invitation.invitationToken,
        installationId: 'suspended-installation-device-0005',
        displayName: 'Compte suspendu',
        username: 'suspended1',
        password: 'Suspended-Strong-Workspace-2026'
      }),
      env, new URL('https://worker.test/v1/workspace/invitations/accept')
    );
    assert.equal(deniedSuspendedAccept.status, 403);
    db.prepare("UPDATE workspaces SET status='active' WHERE id=?").run(ownerData.workspace.id);

    const secondProductId = 'OTHER-TEST';
    const secondLicenseId = 'license-other-workspace';
    const otherInstallationHash = await sha256('other-installation-device-0002');
    db.prepare("INSERT INTO products(product_id,name,status,created_at) VALUES(?,?,?,?)")
      .run(secondProductId, 'Other test', 'active', timestamp);
    db.prepare("INSERT INTO licenses(id,product_id,customer_name,customer_email,code_hash,status,paid_confirmed,plan,max_devices,expires_at,payment_reference,created_at,cloud_enabled,license_mode) VALUES(?,?,?,?,?,'active',1,'annual',5,NULL,'TEST-ONLY-2',?,1,'collaborative')")
      .run(secondLicenseId, secondProductId, 'Other synthetic customer', '', 'test-only-code-hash-2', timestamp);
    db.prepare("INSERT INTO activations(license_id,installation_hash,activated_at,last_seen) VALUES(?,?,?,?)")
      .run(secondLicenseId, otherInstallationHash, timestamp, timestamp);
    db.prepare("INSERT INTO product_cloud_policies(product_id,cloud_enabled,collaboration_enabled,max_users,max_devices,workspace_enabled,updated_at,updated_by) VALUES(?,1,1,2,5,1,?,'test')")
      .run(secondProductId, timestamp);
    const otherProductCloudToken = await signedCloudToken(pair.privateKey, {
      v: 1, kind: 'cloud', scope: 'license', product: secondProductId, access: secondLicenseId,
      install: otherInstallationHash, iat: timestamp, exp: new Date(Date.now() + 3600000).toISOString()
    });
    const secondBootstrap = await handleWorkspace(
      request('/v1/workspace/bootstrap', 'POST', {
        workspaceName: 'Autre organisation',
        ownerName: 'Autre propriétaire',
        username: 'owner2',
        password: 'Other-Strong-Workspace-2026'
      }, otherProductCloudToken),
      env,
      new URL('https://worker.test/v1/workspace/bootstrap')
    );
    assert.equal(secondBootstrap.status, 201);
    const secondOwner = await secondBootstrap.json();
    const isolatedRead = await handleWorkspace(
      request('/v1/workspace/snapshot?resource=accounts', 'GET', undefined, secondOwner.session.token),
      env,
      new URL('https://worker.test/v1/workspace/snapshot?resource=accounts')
    );
    assert.equal(isolatedRead.status, 200);
    const isolatedData = await isolatedRead.json();
    assert.equal(isolatedData.revision, 0);
    assert.equal(isolatedData.snapshot, null);

    // Product collaboration policy cannot upgrade an individual commercial licence.
    const individualProductId = 'INDIVIDUAL-TEST';
    const individualLicenseId = 'license-individual-workspace';
    const individualInstallationHash = await sha256('individual-installation-device-0006');
    db.prepare("INSERT INTO products(product_id,name,status,created_at) VALUES(?,?,?,?)")
      .run(individualProductId, 'Individual test', 'active', timestamp);
    db.prepare("INSERT INTO licenses(id,product_id,customer_name,customer_email,code_hash,status,paid_confirmed,plan,max_devices,expires_at,payment_reference,created_at,cloud_enabled) VALUES(?,?,?,?,?,'active',1,'annual',5,NULL,'TEST-INDIVIDUAL',?,1)")
      .run(individualLicenseId, individualProductId, 'Individual customer', '', 'test-individual-hash', timestamp);
    db.prepare("INSERT INTO activations(license_id,installation_hash,activated_at,last_seen) VALUES(?,?,?,?)")
      .run(individualLicenseId, individualInstallationHash, timestamp, timestamp);
    db.prepare("INSERT INTO product_cloud_policies(product_id,cloud_enabled,collaboration_enabled,max_users,max_devices,workspace_enabled,updated_at,updated_by) VALUES(?,1,1,5,5,1,?,'test')")
      .run(individualProductId, timestamp);
    const individualCloudToken = await signedCloudToken(pair.privateKey, {
      v: 1, kind: 'cloud', scope: 'license', product: individualProductId, access: individualLicenseId,
      install: individualInstallationHash, iat: timestamp, exp: new Date(Date.now() + 3600000).toISOString()
    });
    const deniedIndividualBootstrap = await handleWorkspace(
      request('/v1/workspace/bootstrap', 'POST', {
        workspaceName: 'Must stay individual', ownerName: 'Individual owner',
        username: 'individual1', password: 'Individual-Strong-Workspace-2026'
      }, individualCloudToken),
      env, new URL('https://worker.test/v1/workspace/bootstrap')
    );
    assert.equal(deniedIndividualBootstrap.status, 403);
  } finally {
    db.close();
  }
});
