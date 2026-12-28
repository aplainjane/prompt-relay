import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, writeFileSync, rmSync } from 'node:fs';
import { randomBytes, pbkdf2Sync } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { accountStore } from '../auth.mjs';

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  return dir;
}

test('only one setup can claim a fresh server, and a restart retains the account', async t => {
  const dir = temporary(t);
  const store = accountStore(dir);
  assert.equal(store.setup(), 'new');
  assert.equal(await store.verifyPassword('example'),false);
  const file = join(dir, 'setup-code.txt');
  const setupKey = readFileSync(file, 'utf8').trim();
  const login = { username: '测试', password: randomBytes(16).toString('hex') };
  assert.equal(await store.authenticate(login), false);
  assert.equal(await store.authenticate({ ...login, setupKey, password:'short' }), false);
  const results = await Promise.all([1,2].map(() => store.authenticate({ ...login, setupKey })));
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(existsSync(file), false);
  assert.equal(readFileSync(join(dir,'auth.json'),'utf8').includes(login.password), false);
  const next = accountStore(dir);
  assert.equal(next.setup(), null);
  assert.equal(await next.verifyPassword('wrong'),false);
  assert.equal(await next.verifyPassword(login.password),true);
  assert.equal(await next.authenticate({ ...login, username:'other', setupKey }), false);
  assert.equal(await next.authenticate(login), true);
});

test('upgrade requires the legacy password, then invalidates it', async t => {
  const dir = temporary(t);
  const salt = randomBytes(24);
  const setupKey = randomBytes(12).toString('hex');
  const digest = pbkdf2Sync(setupKey, salt, 600000, 32, 'sha256').toString('hex');
  writeFileSync(join(dir, 'auth.json'), JSON.stringify({ salt:salt.toString('hex'), digest }));
  const store = accountStore(dir);
  const login = { username:'example', password:randomBytes(16).toString('hex') };
  assert.equal(store.setup(), 'upgrade');
  assert.equal(await store.authenticate({ ...login, setupKey:'wrong' }), false);
  assert.equal(await store.authenticate({ ...login, setupKey }), true);
  assert.equal(await store.authenticate({ ...login, password:setupKey }), false);
  assert.equal(await store.authenticate(login), true);
});
