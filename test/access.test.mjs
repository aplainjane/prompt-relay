import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accessGuard } from '../desktop/access.mjs';

const browser = readFileSync(new URL('../public/access.js', import.meta.url), 'utf8');
const payload = { app: 'codex', access: 'full', id: null, projectId: 'project', text: 'Hello\n"test"' };
const denied = { code: 'ACCESS_DENIED' };

function setup() {
  const code = randomBytes(12).toString('hex');
  const scope = randomBytes(16).toString('hex');
  const guard = accessGuard();
  const api = runInNewContext(browser + '\nrelayAccess;', {
    window: { isSecureContext: true }, crypto, TextEncoder,
    request(action, data) {
      if (action === 'ticket') return guard.ticket(scope);
      assert.equal(action, 'unlock');
      if (data.password !== code) throw Object.assign(new Error('wrong password'),denied);
      return guard.unlock(scope,data.app);
    },
  });
  const sign = async (params = payload) => ({
    ...params, action: 'send', scope, proof: await api.sign(params),
  });
  return { api, guard, sign, code, scope };
}

test('a valid signature is single-use and the browser forgets locked keys', async () => {
  const { api, guard, sign, code } = setup();
  await assert.rejects(api.unlock(randomBytes(12).toString('hex'),payload.app), denied);
  assert.equal(api.enabled(), false);
  await api.unlock(code, payload.app);
  const msg = await sign();
  guard.verify(msg);
  assert.throws(() => guard.verify(msg), denied);
  guard.verify(await sign({ ...payload, id: 'original', fork: true, projectId: undefined }));
  guard.verify(await sign({ ...payload, files: [{ name:'a', data:'YQ==' }], model:'example' }));
  api.lock();
  assert.equal(api.enabled(), false);
  await assert.rejects(sign());
});

test('signatures are bound to the login, operation, client, project, thread and message', async () => {
  const { api, guard, sign, code } = setup();
  await api.unlock(code, payload.app);
  for (const change of [{ text: 'other' }, { id: 'other' }, { scope: 'other' }, { app: 'claude' },
    { model:'other' }, { effort:'high' }, { files:[{ name:'a', data:'YQ==' }] },
    { projectId: 'other' }, { fork: true }, { action: 'unlock' }, { access: 'read' }, { proof: null }]) {
    const msg = await sign();
    assert.throws(() => guard.verify({ ...msg, ...change }), denied);
  }
});

test('expired tickets are rejected', async t => {
  const { api, guard, sign, code } = setup();
  await api.unlock(code, payload.app);
  const msg = await sign();
  const future = Date.now() + 61000;
  t.mock.method(Date, 'now', () => future);
  assert.throws(() => guard.verify(msg), denied);
});

test('a new Claude grant replaces the Codex grant and cannot sign for another client',async () => {
  const {api,guard,sign,code,scope}=setup();
  assert.throws(()=>guard.unlock(scope,'antigravity'),denied);
  await api.unlock(code,'codex');
  const previous=await sign();
  await api.unlock(code,'claude');
  assert.throws(()=>guard.verify(previous),denied);
  const other=await sign();
  assert.throws(()=>guard.verify(other),denied);
  guard.verify(await sign({...payload,app:'claude'}));
});
