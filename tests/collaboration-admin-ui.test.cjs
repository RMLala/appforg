const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const html = fs.readFileSync(path.join(__dirname, '..', 'AppForge_Studio_V15_7_Questionnaire_Client.html'), 'utf8');

test('Studio V15 exposes per-product Cloud and collaboration policy controls', () => {
  for (const marker of ['afLicenseFeatureProduct', 'afFeatureCloud', 'afFeatureCollaboration', 'afFeatureWorkspace', 'afFeatureUsers', 'afFeatureDevices', 'afFeatureSave']) {
    assert.ok(html.includes(marker), 'Missing control: ' + marker);
  }
  assert.ok(html.includes('/admin/apps/\'+encodeURIComponent(productId)+\'/features'));
  assert.match(html, /Le partage opérationnel[\s\S]{0,160}runtime collaboratif complet/);
});
