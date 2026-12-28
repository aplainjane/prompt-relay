import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { jobStore } from '../desktop/jobs.mjs';
import { queuedTurns } from '../desktop/antigravity.mjs';

test('Antigravity drains queued text in order on the returned CLI thread without repeating images',async()=>{
  const calls=[], ctrl=new AbortController();
  let accept;
  const events={steer:fn=>{accept=fn},stage(){},thread(){}};
  const run=async (id,text,images)=>{
    calls.push([id,text,images.length]);
    return {id:'cli:assigned',text,files:[text]};
  };
  const result=queuedTurns('desktop:old','first',[{}],events,ctrl.signal,()=>{},run);
  accept('second');
  accept('third');
  const answer=await result;
  assert.deepEqual(calls,[['desktop:old','first',1],['cli:assigned','second',0],['cli:assigned','third',0]]);
  assert.equal(answer.text,'first\n\nsecond\n\nthird');
  assert.deepEqual(answer.files,['first','second','third']);
  assert.equal(accept,null);
  const stopped=queuedTurns(null,'stop',[],events,ctrl.signal,()=>{},run);
  accept('never');
  ctrl.abort();
  await assert.rejects(stopped,{name:'AbortError'});
  assert.equal(calls.length,4);
  assert.equal(accept,null);
});

const task = (id,app='codex') => ({owner:'login',text:'prompt',id,app,job:randomBytes(16).toString('hex')});
test('steering is scoped to the live job, login, client and original access mode',async()=>{
  const store=jobStore(),a={...task('a'),access:'full'},b={...task('b'),access:'read'};
  const done=Promise.withResolvers();
  const received=[];
  for (const msg of [a,b]) store.start(msg,async events=>{
    events.steer(text=>received.push([msg.id,text]));
    await done.promise;
    return {id:msg.id,text:'done'};
  });
  await assert.rejects(store.steer(a));
  await setImmediate();
  const get=()=>store.query({...a,action:'job'});
  assert.equal(get().steerable,true);
  for (const change of [{owner:'other'},{app:'claude'},{access:'read'},{job:b.job},{text:' '}]) {
    await assert.rejects(store.steer({...a,...change}));
  }
  const before=get().version;
  await store.steer({...a,text:'first'});
  await store.steer({...a,text:'second'});
  assert.deepEqual(received,[['a','first'],['a','second']]);
  assert.deepEqual(get().supplements,['first','second']);
  assert.ok(get().version>before);
  store.query({...b,action:'stop'});
  await assert.rejects(store.steer(b));
  done.resolve();
  await setImmediate();
  assert.equal(get().steerable,false);
  await assert.rejects(store.steer(a));
});

test('unconfirmed and overlapping supplements never appear as delivered',async()=>{
  const store=jobStore(),a={...task('thread'),access:'read'};
  const ack=Promise.withResolvers(), done=Promise.withResolvers();
  store.start(a,async events=>{
    events.steer(()=>ack.promise);
    await done.promise;
    return {id:a.id,text:'ok'};
  });
  await setImmediate();
  const first=store.steer(a);
  await assert.rejects(store.steer(a));
  ack.reject(new Error('closed'));
  await assert.rejects(first,/closed/);
  assert.deepEqual(store.query({...a,action:'job'}).supplements,[]);
  done.resolve();
});
test('job survives a missing subscriber, replays progress and keeps parallel turns separate',async()=>{
  const store=jobStore();
  const a=task('a'), b=task('b'), c=task('a','claude');
  const done=Promise.withResolvers();
  const run=async events=>{
    events.thread('assigned');
    events.stage('test progress');
    events.delta('part');
    await done.promise;
    return {id:'assigned',text:'answer'};
  };
  store.start(a,run);
  assert.throws(()=>store.start(task('a'),run),/正在运行/);
  store.start(b,async()=>({id:b.id,text:'second'}));
  store.start(c,async()=>({id:c.id,text:'third'}));
  await setImmediate();
  assert.throws(()=>store.start(task('assigned'),run),/正在运行/);
  assert.equal(store.running('codex','assigned'),true);
  assert.equal(store.running('claude','assigned'),false);
  const state=store.query({...a,action:'job',includeInput:true});
  assert.equal(state.partial,'part');
  assert.equal(state.input.text,'prompt');
  assert.equal(state.stage,'test progress');
  assert.deepEqual(store.query({...a,action:'job',version:state.version}),{unchanged:true});
  assert.equal(store.query({...b,action:'job'}).result.text,'second');
  assert.equal(store.query({...c,action:'job'}).result.text,'third');
  assert.deepEqual(store.query({action:'jobs',owner:'other'}).jobs,[]);
  assert.throws(()=>store.query({...a,action:'stop',owner:'other'}));
  done.resolve();
  await setImmediate();
  assert.equal(store.query({...a,action:'job'}).result.text,'answer');
  assert.equal(store.running('codex','assigned'),false);
  assert.equal(store.query({action:'jobs',owner:a.owner}).jobs.length,3);
});
test('stop is explicit and affects only its own job',async()=>{
  const store=jobStore();
  const a=task(null), b=task(null);
  const run=async (_,signal)=>new Promise((resolve,reject)=>{
    signal.addEventListener('abort',()=>reject(signal.reason));
  });
  store.start(a,run);
  store.start(b,run);
  await setImmediate();
  store.query({...a,action:'stop'});
  await setImmediate();
  assert.equal(store.query({...a,action:'job'}).state,'stopped');
  assert.equal(store.query({...b,action:'job'}).state,'running');
  store.query({...b,action:'stop'});
});
