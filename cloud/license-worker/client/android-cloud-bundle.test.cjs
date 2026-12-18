const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// This test runs after npm run sync in CI. It validates the actual Android
// WebView bundle, not only the standalone HTML source file.
const bundlePath = path.join(__dirname, '../../../android/app/src/main/assets/public/index.html');
const bundle = fs.readFileSync(bundlePath, 'utf8');
const packageJson = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../package.json'), 'utf8'));
const gradle = fs.readFileSync(path.join(__dirname, '../../../android/app/build.gradle'), 'utf8');
const buildScript = fs.readFileSync(path.join(__dirname, '../../../scripts/build.cjs'), 'utf8');

test('Android bundle contains the owner-only V3 licence and Cloud flow', () => {
  assert.match(bundle, /https:\/\/appforge-license-api\.lalainaadclick\.workers\.dev/);
  assert.match(bundle, /appforge_studio_cloud_v3_owner/);
  assert.match(bundle, /\/v1\/status/);
  assert.match(bundle, /\/v1\/cloud\/token/);
  assert.match(bundle, /\/v1\/cloud\/snapshot\?resource=default/);
  assert.match(bundle, /licenseToken:\s*owner\.licenseToken/);
});

test('Android bundle does not expose the retired email/password organization Cloud flow', () => {
  assert.doesNotMatch(bundle, /\/v1\/auth\/login/);
  assert.doesNotMatch(bundle, /\/v1\/session/);
  assert.doesNotMatch(bundle, /afSyncEmail|afSyncPassword|AppForgeCloudSession/);
  assert.doesNotMatch(bundle, /appforge-cloud-api\.appforge-licences-mg\.workers\.dev/);
});

test('Android bundle retains migration cleanup for the retired owner credential key', () => {
  assert.match(bundle, /appforge_studio_cloud_owner_v1/);
  assert.match(bundle, /native-storage-ready/);
});

test('Studio version, About page and Android metadata are synchronized', () => {
  assert.equal(packageJson.version, '15.8.11');
  assert.match(gradle, /versionCode\s+173/);
  assert.match(gradle, /versionName\s+"15\.8\.11"/);
  assert.match(bundle, /<dt>Version<\/dt><dd>15\.8\.11<\/dd>/);
  assert.match(bundle, /Mise à jour du code<\/dt><dd>18 décembre 2026<\/dd>/);
  assert.match(bundle, /getStatus\(\)\s*\{\s*return\s*\{\s*connected:/);
  assert.doesNotMatch(bundle, /15\.8\.4/);
});

test('Android WebView runtime diagnostics are installed before application scripts', () => {
  const diagnosticStart = bundle.indexOf('<script id="appforge-runtime-diagnostics">');
  const firstApplicationScript = bundle.indexOf('<script', bundle.indexOf('</head>'));
  assert.ok(diagnosticStart >= 0, 'Early WebView diagnostics must be included in the Android bundle.');
  assert.ok(diagnosticStart < firstApplicationScript, 'Runtime diagnostics must be registered before application scripts.');
  assert.match(bundle, /addEventListener\(["']error["']/);
  assert.match(bundle, /addEventListener\(["']unhandledrejection["']/);
});

test('External Android JavaScript modules are transpiled for WebView 74', () => {
  const publicRoot = path.join(__dirname, '../../../android/app/src/main/assets/public');
  const capacitor = fs.readFileSync(path.join(publicRoot, 'capacitor.js'), 'utf8');
  const cloudSdk = fs.readFileSync(path.join(publicRoot, 'cloud/license-worker/client/appforge-cloud-sync.js'), 'utf8');
  assert.ok(capacitor.length > 1000, 'Transpiled Capacitor bridge must be present in the Android bundle.');
  assert.ok(cloudSdk.length > 1000, 'Transpiled Cloud SDK must be present in the Android bundle.');
  assert.match(buildScript, /transpileJsFile/);
  assert.match(buildScript, /target:'chrome74'/);
});

test('Studio bootstrap script is transpiled rather than left with optional chaining', () => {
  assert.doesNotMatch(bundle, /window\\.Capacitor\\?\\.registerPlugin/);
});

test('Android API29 WebView 74 compatibility is built into all delivered HTML modules', () => {
  const compatibility = bundle.indexOf('<script id="appforge-webview-compatibility">');
  const capacitor = bundle.indexOf('<script src="capacitor.js">');
  assert.ok(compatibility >= 0 && compatibility < capacitor, 'Compatibility polyfills must execute before Capacitor and application scripts.');
  assert.match(bundle, /replaceChildren/);
  assert.match(bundle, /structuredClone/);
  assert.match(bundle, /replaceAll/);
  assert.match(bundle, /randomUUID/);
  assert.match(buildScript, /target:'chrome74'/);
  assert.match(buildScript, /transpileInlineScripts/);
});

test('Android dashboard attention panel keeps readable contrast in dark and light themes', () => {
  assert.match(bundle, /id="todayAttentionPanel"/);
  const styleStart = bundle.indexOf('<style id="appforge-dashboard-contrast-fix">');
  const firstApplicationScript = bundle.indexOf('<script src="capacitor.js">');
  assert.ok(styleStart >= 0, 'Dashboard contrast CSS must exist in the generated Android bundle.');
  assert.ok(firstApplicationScript > 0 && styleStart < firstApplicationScript, 'Dashboard contrast CSS must be a real stylesheet before Capacitor and application scripts, not text inside a JavaScript template.');
  assert.match(bundle, /#page-dashboard #todayAttentionPanel #attention \.pills span/);
  assert.match(bundle, /background:var\(--p2\)!important;color:var\(--t\)!important/);
  assert.match(bundle, /body\.light\[data-theme="light"\]/);
  assert.match(bundle, /@media\(max-width:600px\)/);
});

