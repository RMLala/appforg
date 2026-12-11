import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';

function mockEnv(policy = { productId:'CPV', cloudEnabled:1, collaborationEnabled:0, maxUsers:1, maxDevices:10, workspaceEnabled:0, updatedAt:'2026-12-11T00:00:00.000Z' }) {
  const calls = [];
  const DB = {
    prepare(sql) {
      let values = [];
      return {
        bind(...args) { values = args; return this; },
        async first() {
          calls.push({ sql, values });
          if (sql.includes('SELECT product_id FROM products')) return { product_id: 'CPV' };
          if (sql.includes('SELECT product_id AS productId')) return { ...policy };
          return null;
        },
        async run() { calls.push({ sql, values }); return { meta: { changes: 1 } }; }
      };
    }
  };
  return { env: { DB, ADMIN_API_TOKEN: 'test-admin-token' }, calls };
}

const request = (method, body) => new Request('https://worker.test/admin/apps/CPV/features', {
  method,
  headers: { Authorization: 'Bearer test-admin-token', ...(body ? { 'Content-Type':'application/json' } : {}) },
  body: body ? JSON.stringify(body) : undefined
});

test('GET product feature policy returns defaults from D1', async () => {
  const { env } = mockEnv();
  const response = await worker.fetch(request('GET'), env);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.productId, 'CPV');
  assert.equal(data.collaborationEnabled, 0);
  assert.equal(data.maxUsers, 1);
});

test('PUT rejects collaborative mode without Cloud workspace and 2 users', async () => {
  const { env } = mockEnv();
  const response = await worker.fetch(request('PUT', {
    cloudEnabled: true, collaborationEnabled: true, maxUsers: 1, maxDevices: 2, workspaceEnabled: false
  }), env);
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /mode collaboratif exige/i);
});

test('PUT accepts a valid per-product collaboration policy', async () => {
  const policy = { productId:'CPV', cloudEnabled:1, collaborationEnabled:1, maxUsers:12, maxDevices:4, workspaceEnabled:1, updatedAt:'2026-12-11T00:00:00.000Z' };
  const { env } = mockEnv(policy);
  const response = await worker.fetch(request('PUT', {
    cloudEnabled: true, collaborationEnabled: true, maxUsers: 12, maxDevices: 4, workspaceEnabled: true
  }), env);
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.ok, true);
  assert.equal(data.collaborationEnabled, 1);
  assert.equal(data.maxUsers, 12);
  assert.equal(data.maxDevices, 4);
});
