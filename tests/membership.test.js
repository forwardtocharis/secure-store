import test from 'node:test';
import assert from 'node:assert';
import { SignJWT } from 'jose';
import app from '../worker/index.js';

const SECRET = 'test-only-secret-0123456789abcdef0123456789';
const FILE_ID = '11111111-2222-4333-8444-555555555555';

function makeEnv(initial = {}) {
  const store = new Map(Object.entries(initial).map(([k, v]) => [k, JSON.stringify(v)]));
  const files = new Map();
  return {
    store,
    files,
    JWT_SECRET: SECRET,
    KV: {
      get: async (k) => (store.has(k) ? JSON.parse(store.get(k)) : null),
      put: async (k, v) => { store.set(k, v); },
      delete: async (k) => { store.delete(k); },
    },
    R2: { put: async (k) => { files.set(k, true); } },
  };
}

async function call(env, user, method, path, body) {
  const token = await new SignJWT({ sub: user })
    .setProtectedHeader({ alg: 'HS256' })
    .setExpirationTime('5m')
    .sign(new TextEncoder().encode(SECRET));
  return app.request(path, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body && { body: JSON.stringify(body) }),
  }, env);
}

const KEY = { type: 'passphrase', label: 'Primary Passphrase', wrappedMEK: 'w', iv: 'i', salt: 's' };
const existingVault = () => makeEnv({
  'vault:index': { iv: 'i', ciphertext: 'family-index' },
  'vault:item:1': { iv: 'i', ciphertext: 'item' },
  'user:owner:wrapped-keys': [{ id: 'k1', ...KEY }],
  'vault:users': [{ id: 'owner', email: 'owner@example.com' }, { id: 'guest', email: 'guest@example.com' }],
});

test('an account without a key cannot change an existing vault', async () => {
  const env = existingVault();
  const before = JSON.stringify([...env.store]);
  const attempts = [
    ['POST', '/api/keys', KEY],
    ['POST', '/api/keys/share', { targetEmail: 'owner@example.com', ...KEY }],
    ['PUT', '/api/items/index', { iv: 'x', ciphertext: 'empty' }],
    ['PUT', '/api/items/1', { iv: 'x', ciphertext: 'x' }],
    ['DELETE', '/api/items/1'],
    ['PUT', `/api/files/upload/${FILE_ID}`, { a: 1 }],
  ];
  for (const [method, path, body] of attempts) {
    const res = await call(env, 'guest', method, path, body);
    assert.strictEqual(res.status, 403, `${method} ${path}`);
  }
  assert.strictEqual(JSON.stringify([...env.store]), before);
  assert.strictEqual(env.files.size, 0);
});

test('a key holder can still change the vault', async () => {
  const env = existingVault();
  assert.strictEqual((await call(env, 'owner', 'PUT', '/api/items/index', { iv: 'n', ciphertext: 'new' })).status, 200);
  assert.strictEqual((await call(env, 'owner', 'PUT', '/api/items/2', { iv: 'n', ciphertext: 'n' })).status, 200);
  assert.strictEqual((await call(env, 'owner', 'DELETE', '/api/items/1')).status, 200);
  assert.strictEqual((await call(env, 'owner', 'POST', '/api/keys', KEY)).status, 201);
  assert.strictEqual((await call(env, 'owner', 'PUT', `/api/files/upload/${FILE_ID}`, { a: 1 })).status, 200);
  assert.strictEqual(JSON.parse(env.store.get('vault:index')).ciphertext, 'new');
});

test('sharing a key gives the other account write access', async () => {
  const env = existingVault();
  const shared = await call(env, 'owner', 'POST', '/api/keys/share', { targetEmail: 'guest@example.com', ...KEY });
  assert.strictEqual(shared.status, 200);
  assert.strictEqual((await call(env, 'guest', 'PUT', '/api/items/2', { iv: 'n', ciphertext: 'n' })).status, 200);
});

test('first-time setup still works on an empty vault', async () => {
  const env = makeEnv();
  assert.strictEqual((await call(env, 'owner', 'POST', '/api/keys', KEY)).status, 201);
  assert.strictEqual((await call(env, 'owner', 'PUT', '/api/items/index', { iv: 'i', ciphertext: 'first' })).status, 200);
});
