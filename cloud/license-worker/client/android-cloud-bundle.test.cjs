const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// This test runs after npm run sync in CI. It validates the actual Android
// WebView bundle, not only the standalone HTML source file.
const bundlePath = path.join(__dirname, '../../../android/app/src/main/assets/public/index.html');
const bundle = fs.readFileSync(bundlePath, 'utf8');

test('Android bundle contains the owner-only V3 licence and Cloud flow', () => {
  assert.match(bundle, /https:\/\/appforge-license-api\.lalainaadclick\.workers\.dev/);
  assert.match(bundle, /appforge_studio_cloud_v3_owner/);
  assert.match(bundle, /\/v1\/status/);
  assert.match(bundle, /\/v1\/cloud\/token/);
  assert.match(bundle, /\/v1\/cloud\/snapshot\?resource=default/);
  assert.match(bundle, /licenseToken:owner\.licenseToken/);
});

test('Android bundle does not expose the retired email/password organization Cloud flow', () => {
  assert.doesNotMatch(bundle, /\/v1\/auth\/login/);
  assert.doesNotMatch(bundle, /\/v1\/session/);
  assert.doesNotMatch(bundle, /\/v1\/organizations\//);
  assert.doesNotMatch(bundle, /afSyncEmail|afSyncPassword|AppForgeCloudSession/);
  assert.doesNotMatch(bundle, /appforge-cloud-api\.appforge-licences-mg\.workers\.dev/);
});

test('Android bundle retains migration cleanup for the retired owner credential key', () => {
  assert.match(bundle, /appforge_studio_cloud_owner_v1/);
  assert.match(bundle, /native-storage-ready/);
});
