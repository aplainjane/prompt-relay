import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accessGuard } from '../desktop/access.mjs';

const browser = readFileSync(new URL('../public/access.js', import.meta.url), 'utf8');
const payload = { app: 'codex', access: 'full', id: null, projectId: 'project', text: 'Hello\n"test"' };
const denied = { code: 'ACCESS_DENIED' };

test('full-access supplements require a fresh signature bound to their job and text',async()=>{
  const {api,guard,scope}=setup();
  await api.unlock('codex');
  const msg={action:'steer',app:'codex',scope,access:'full',job:randomBytes(16).toString('hex'),text:'change'};
  const signed=async()=>({...msg,proof:await api.sign(msg,'steer')});
  const valid=await signed();
  guard.verify(valid);
  assert.throws(()=>guard.verify(valid),denied);
  for (const change of [{action:'send'},{job:'other'},{text:'other'},{access:'read'}]) {
    const m=await signed();
    assert.throws(()=>guard.verify({...m,...change}),denied);
  }
  const proof=await api.sign(msg);
  assert.throws(()=>guard.verify({...msg,proof}),denied);
});

function setup() {
  const scope = randomBytes(16).toString('hex');
  const guard = accessGuard();
  const stored = new Map();
  const reload = (login = scope, sendTicket = proof => guard.ticket(login, proof), grant = app => guard.unlock(login, app)) => runInNewContext(browser + '\nrelayAccess;', {
    window: { isSecureContext: true }, crypto, TextEncoder, AbortSignal,
    localStorage: {
      getItem: key => stored.get(key),
      setItem: (key, value) => stored.set(key, value),
      removeItem: key => stored.delete(key),
    },
    async request(action, data) {
      if (action === 'ticket') return sendTicket(data.proof);
      assert.equal(action, 'unlock');
      assert.deepEqual(Object.keys(data),['app']);
      return grant(data.app);
    },
  });
  const api = reload();
  const sign = async (params = payload) => ({
    ...params, action: 'send', scope, proof: await api.sign(params),
  });
  return { api, guard, sign, scope, reload, stored };
}

test('a valid signature is single-use and the browser forgets locked keys', async () => {
  const { api, guard, sign } = setup();
  assert.equal(api.enabled(), false);
  await api.unlock(payload.app);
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
  const { api, guard, sign } = setup();
  await api.unlock(payload.app);
  for (const change of [{ text: 'other' }, { id: 'other' }, { scope: 'other' }, { app: 'claude' },
    { model:'other' }, { effort:'high' }, { files:[{ name:'a', data:'YQ==' }] },
    { projectId: 'other' }, { fork: true }, { action: 'unlock' }, { access: 'read' }, { proof: null }]) {
    const msg = await sign();
    assert.throws(() => guard.verify({ ...msg, ...change }), denied);
  }
});

test('Antigravity requires its own grant, including queued messages',async()=>{
  const {guard,api,scope,sign,reload}=setup();
  await api.unlock('claude');
  const request={...payload,app:'antigravity'};
  await assert.rejects(sign(request));
  await api.unlock(request.app);
  guard.verify(await sign(request));
  const follow={app:request.app,access:'full',job:randomBytes(16).toString('hex'),text:'next'};
  const proof=await api.sign(follow,'steer');
  guard.verify({...follow,action:'steer',scope,proof});
  const tab=reload();
  await tab.restore();
  assert(tab.enabled(request.app));
  await tab.readOnly(request.app);
  await assert.rejects(sign(request));
  assert(tab.enabled('claude'));
});

test('expired tickets are rejected', async t => {
  const { api, guard, sign } = setup();
  await api.unlock(payload.app);
  const msg = await sign();
  const future = Date.now() + 61000;
  t.mock.method(Date, 'now', () => future);
  assert.throws(() => guard.verify(msg), denied);
});

test('client grants survive a reload independently and read-only revokes just one',async () => {
  const {api,guard,sign,scope,reload,stored}=setup();
  assert.throws(()=>guard.unlock(scope,'unknown'),denied);
  await api.unlock('codex');
  const previous=await sign();
  await assert.rejects(api.sign({...payload,app:'claude'}));
  await api.unlock('claude');
  guard.verify(previous);
  const tab=reload();
  await tab.restore();
  for (const app of ['codex','claude']) {
    const params={...payload,app,id:'another-thread',projectId:undefined};
    guard.verify({...params,action:'send',scope,proof:await tab.sign(params)});
  }
  const resume=stored.get('relay.access.v1.codex');
  const pending=await sign();
  await tab.lock('codex');
  assert.throws(()=>guard.verify(pending),denied);
  assert.throws(()=>guard.ticket(scope,{app:'codex',resume}),denied);
  const next=reload();
  await next.restore();
  assert.equal(next.enabled('codex'),false);
  assert.equal(next.enabled('claude'),true);
  next.lock();
  assert.equal(stored.size,0);
  assert.equal(next.enabled(),false);
});

test('only a temporary token is stored and it is bound to login and client',async () => {
  const {api,guard,scope,reload,stored}=setup();
  await api.unlock('codex');
  const [resume]=stored.values();
  const {key}=guard.ticket(scope,{app:'codex',resume});
  assert.deepEqual([...stored.values()],[resume]);
  assert.match(resume,/^[a-f0-9]{64}$/);
  assert.notEqual(resume,key);
  const other=randomBytes(16).toString('hex');
  guard.unlock(other,'codex');
  guard.unlock(scope,'claude');
  assert.throws(()=>guard.ticket(scope,{app:'claude',resume}),denied);
  assert.throws(()=>guard.ticket(scope,{app:'codex',resume:key}),denied);
  assert.throws(()=>guard.ticket(scope,{app:'codex',revoke:true}),denied);
  const tab=reload(other);
  await tab.restore();
  assert.equal(tab.enabled(),false);
  assert.equal(stored.size,0);
});

test('expired grants cannot be resumed or used to issue tickets',async t => {
  const {api,guard,scope,reload,stored}=setup();
  await api.unlock('codex');
  const future=Date.now()+12*3600000+1;
  t.mock.method(Date,'now',()=>future);
  const tab=reload();
  await tab.restore();
  assert.equal(tab.enabled(),false);
  assert.equal(tab.preferred('codex'),true);
  assert.equal(stored.size,0);
  assert.throws(()=>guard.ticket(scope,{app:'codex'}),denied);
});

test('a fresh login remembers each client and turns it on without a password',async()=>{
  const {api,reload,stored}=setup();
  await api.unlock('codex');
  await api.unlock('claude');
  api.lock();
  assert.equal(stored.size,0);
  const nextLogin=randomBytes(16).toString('hex');
  const next=reload(nextLogin);
  await next.restore();
  assert(next.preferred('codex') && next.preferred('claude'));
  assert.equal(next.enabled(),false);
  await assert.rejects(next.sign(payload));
  await next.unlock('claude');
  await next.readOnly('codex');
  const anotherTab=reload(nextLogin);
  await anotherTab.restore();
  assert.equal(anotherTab.enabled('claude'),true);
  assert.equal(anotherTab.preferred('codex'),false);
  await next.readOnly('claude');
  assert.equal(anotherTab.changed('unrelated'),false);
  assert(anotherTab.changed('relay.access.v1.claude'));
  await anotherTab.restore();
  assert.equal(anotherTab.enabled(),false);
  assert.equal(anotherTab.preferred('claude'),false);
});

test('only boolean client preferences survive connector restarts',t=>{
  const dir=mkdtempSync(join(tmpdir(),'relay-prefs-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'preferences.json');
  const scope=randomBytes(16).toString('hex');
  const guard=accessGuard(file);
  const proof={app:'codex',restore:true};
  assert.deepEqual(guard.ticket(scope,proof),{preferred:false});
  const grant=guard.unlock(scope,'codex');
  assert.deepEqual(JSON.parse(readFileSync(file,'utf8')),{codex:true,claude:false,antigravity:false});
  const restarted=accessGuard(file);
  assert.deepEqual(restarted.ticket(scope,{...proof,resume:grant.resume}),{preferred:true});
  assert.throws(()=>restarted.ticket(scope,{app:'codex'}),denied);
  restarted.ticket(scope,{app:'codex',readOnly:true});
  assert.deepEqual(accessGuard(file).ticket(scope,proof),{preferred:false});
});

test('restore can retry after disconnection and cannot undo a read-only click',async () => {
  const {api,guard,scope,reload,stored}=setup();
  await api.unlock('codex');
  const offline=reload(scope,()=>{throw new Error('offline')});
  await offline.restore();
  assert.equal(offline.enabled(),false);
  assert.equal(stored.size,1);
  const tab=reload();
  await tab.restore();
  assert.equal(tab.enabled('codex'),true);
  const loading=reload();
  const restore=loading.restore();
  await loading.lock('codex');
  await restore;
  assert.equal(loading.enabled(),false);
  assert.equal(stored.size,0);
  assert.throws(()=>guard.ticket(scope,{app:'codex'}),denied);
});

test('a restarted connector is granted again when the next message is signed',async t=>{
  const {api,guard,scope,reload}=setup();
  await api.unlock('codex');
  const dir=mkdtempSync(join(tmpdir(),'relay-renew-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'preferences.json');
  accessGuard(file).unlock(scope,'codex');
  const restarted=accessGuard(file);
  let live=guard;
  const tab=reload(scope,proof=>live.ticket(scope,proof),app=>live.unlock(scope,app));
  await tab.restore();
  assert(tab.enabled('codex'));
  live=restarted;
  restarted.verify({...payload,action:'send',scope,proof:await tab.sign(payload)});
});
