import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { jobStore } from '../desktop/jobs.mjs';

const task = (id,app='codex') => ({owner:'login',text:'prompt',id,app,job:randomBytes(16).toString('hex')});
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
