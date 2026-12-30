import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { jobStore } from '../desktop/jobs.mjs';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import { lastPage, queuedTurns } from '../desktop/clients/antigravity.mjs';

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

test('an Antigravity follow-up cancels the running turn and continues in the same session',async()=>{
  const calls=[], shown=[];
  let accept;
  const events={steer:fn=>{accept=fn},stage(){},thread(){}};
  const run=async (id,text,images,turn)=>{
    calls.push([id,text]);
    if (calls.length>1) return {id,text:'second answer',files:[]};
    await new Promise(done=>{ turn.cancel=done; });
    assert(turn.interrupted);
    return {id:'cli:one',text:'partial',files:[]};
  };
  const result=queuedTurns(null,'first',[],events,new AbortController().signal,text=>shown.push(text),run);
  accept('change');
  const answer=await result;
  assert.deepEqual(calls,[[null,'first'],['cli:one','change']]);
  assert.equal(answer.text,'partial\n\nsecond answer');
});

const task = (id,app='codex') => ({owner:'login',text:'prompt',id,app,job:randomBytes(16).toString('hex')});
test('a second login for the same owner can follow a task and recover the completed result after restart',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'relay-jobs-'));
  t.after(()=>rmSync(dir,{force:true,recursive:true}));
  const store=jobStore(dir),done=Promise.withResolvers();
  const msg={...task('thread'),scope:'first',model:'demo',effort:'high',files:[{data:'not-persisted'}]};
  const other={owner:msg.owner,scope:'second',job:msg.job,action:'job'};
  store.start(msg,async events=>{
    events.stage('working');
    events.context({used:15,limit:100});
    events.delta('partial answer');
    await done.promise;
    events.context({used:22,limit:100});
    return {id:msg.id,text:'finished',files:[{data:'not-persisted'}]};
  });
  await setImmediate();
  assert.equal(store.query(other).partial,'partial answer');
  assert.equal(store.query(other).effort,'high');
  assert.equal(store.query(other).stage,'working');
  assert.deepEqual(store.query(other).context,{used:15,limit:100});
  assert.throws(()=>store.query({...other,owner:'another account'}));
  done.resolve();
  await setImmediate();
  const restarted=jobStore(dir);
  assert.equal(restarted.query(other).result.text,'finished');
  assert.deepEqual(restarted.query(other).context,{used:22,limit:100});
  assert.equal(restarted.query({...other,action:'jobs'}).jobs.length,1);
  const history=restarted.annotate(msg,[{role:'assistant',text:'finished'}]);
  assert.equal(history[0].steps.at(-1),'working');
  assert(!readFileSync(join(dir,msg.job+'.json'),'utf8').includes('not-persisted'));
  assert.throws(()=>restarted.query({...other,owner:'another account'}));
});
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
test('a finished task that was opened or cleared stays dismissed everywhere, also after a restart',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'relay-seen-'));
  t.after(()=>rmSync(dir,{recursive:true}));
  const store=jobStore(dir);
  const seen=from=>Object.fromEntries(from.query({action:'jobs',owner:'me'}).jobs.map(j=>[j.job,j.seen]));
  const start=async(thread)=>{
    const job=randomBytes(16).toString('hex');
    store.start({job,app:'claude',owner:'me',text:'x'},async()=>({id:thread,text:'answer'}));
    await setImmediate();
    return job;
  };
  const [a1,a2,b,c]=[await start('a'),await start('a'),await start('b'),await start('c')];
  assert.deepEqual(seen(store),{[a1]:false,[a2]:false,[b]:false,[c]:false});
  store.query({action:'job',owner:'me',job:a2});
  store.see({owner:'me',app:'claude',id:'b'});
  store.see({owner:'other',app:'claude',id:'c'});
  assert.deepEqual(seen(store),{[a1]:true,[a2]:true,[b]:true,[c]:false});
  assert.deepEqual(seen(jobStore(dir)),{[a1]:true,[a2]:true,[b]:true,[c]:false});
  const {version}=store.query({action:'jobs',owner:'me'}).jobs.find(j=>j.job===c);
  assert.deepEqual(store.query({action:'job',owner:'me',job:c,version}),{unchanged:true});
  assert.equal(seen(jobStore(dir))[c],true);
});

test('Antigravity pages start at a question and continue where the last one began',()=>{
  const rows=Array.from({length:30},(_,i)=>({role:i%4?'assistant':'user',text:String(i)}));
  const page=lastPage({messages:rows,nextCursor:'7'});
  assert.equal(page.messages[0].text,'20');
  assert.equal(page.nextCursor,'27');
  assert.equal(lastPage({messages:rows.slice(0,8),nextCursor:null}).nextCursor,null);
});
