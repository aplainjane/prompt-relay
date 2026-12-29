import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import * as fs from 'node:fs';
import {createRequire} from 'node:module';
import {runInNewContext} from 'node:vm';
import {renameSummary} from '../desktop/clients/antigravity.mjs';
import {inCage,isCliEntry} from '../desktop/clients/claude.mjs';

test('Antigravity renames the idle conversation and search index in one transaction',t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec("CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT, status TEXT, not_fully_idle INTEGER, preview TEXT);" +
    "INSERT INTO conversation_summaries VALUES ('a','original','CASCADE_RUN_STATUS_IDLE',0,'body'),('b','busy','CASCADE_RUN_STATUS_RUNNING',1,'other');"+
    "CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id UNINDEXED,title);"+
    "INSERT INTO conversations_fts VALUES ('a','original'),('b','busy')");
  const title="项目 'A' ✨";
  assert.equal(renameSummary(db,'a',title),title);
  assert.equal(db.prepare("SELECT title FROM conversations_fts WHERE conversation_id='a'").get().title,title);
  assert.equal(db.prepare("SELECT preview FROM conversation_summaries WHERE conversation_id='a'").get().preview,'body');
  assert.throws(()=>renameSummary(db,'b','bad'));
  assert.throws(()=>renameSummary(db,'unknown','bad'));
  db.exec('DROP TABLE conversations_fts; CREATE TABLE conversations_fts(conversation_id TEXT)');
  assert.throws(()=>renameSummary(db,'a','incomplete'));
  assert.equal(db.prepare("SELECT title FROM conversation_summaries WHERE conversation_id='a'").get().title,title);
  assert.equal(db.prepare("SELECT title FROM conversation_summaries WHERE conversation_id='b'").get().title,'busy');
});

test('Cage resolves the exact CLI transcript or Desktop metadata without changing messages',async t=>{
  const home=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'relay-cage-')));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const root=join(home,'.claude','projects');
  const folder=join(root,'-work');
  const meta=join(home,'.config','Claude','claude-code-sessions','one','two');
  for (const path of [folder,meta]) fs.mkdirSync(path,{recursive:true});
  const cli=randomUUID(),desktop=randomUUID();
  const original=id=>JSON.stringify({sessionId:id,type:'user',entrypoint:'cli',cwd:'/work',message:{role:'user',content:'original'}});
  const file=id=>join(folder,id+'.jsonl');
  for (const id of [cli,desktop]) fs.writeFileSync(file(id),original(id));
  const info={sessionId:'local_'+randomUUID(),cliSessionId:desktop,title:'old',cwd:'/work',keep:true};
  const metadata=join(meta,info.sessionId+'.json');
  fs.writeFileSync(metadata,JSON.stringify(info));
  const require=createRequire(import.meta.url);
  async function run(id,title,mode='rename',busy=false,cursor) {
    let response;
    const overrides={
      'node:os':{homedir:()=>home},
      'node:child_process':{spawnSync:()=>({status:busy?1:0,stdout:'[]'})},
      'node:fs':{...fs,readFileSync:(path,...args)=>path===0 ? JSON.stringify({title}) :
        path==='/proc/self/mountinfo' ? '' : fs.readFileSync(path,...args)},
    };
    await runInNewContext('('+inCage.toString()+')(isCliEntry)',{
      isCliEntry,Buffer,process:{argv:['node',mode,root,id,cursor]},require:key=>overrides[key] || require(key),
      console:{log:line=>{response=JSON.parse(line)}},
    });
    return response;
  }
  assert.equal((await run(cli,'CLI 测试')).title,'CLI 测试');
  const rows=fs.readFileSync(file(cli),'utf8').trim().split('\n');
  assert.equal(rows[0],original(cli));
  assert.deepEqual(JSON.parse(rows[1]),{type:'custom-title',customTitle:'CLI 测试',sessionId:cli});
  assert.equal((await run(desktop,'新名称')).title,'新名称');
  assert.deepEqual(JSON.parse(fs.readFileSync(metadata)),{...info,title:'新名称'});
  assert.equal(fs.readFileSync(file(desktop),'utf8'),original(desktop));
  assert.equal((await run(cli,'no','rename',true)).busy,true);
  await assert.rejects(run(randomUUID(),'unknown'));
  await assert.rejects(run(cli,'a\nb'));
  fs.appendFileSync(file(cli),JSON.stringify({type:'assistant',sessionId:cli,content:'x'.repeat(300000)})+'\n');
  const list=await run(null,null,'list');
  assert.deepEqual(list.summaries.map(row=>row.title).sort(),['CLI · CLI 测试','Desktop · 新名称']);
  const prior=randomUUID();
  fs.writeFileSync(metadata,JSON.stringify({...info,priorCliSessionIds:[prior]}));
  fs.writeFileSync(file(prior),Array.from({length:501},(_,i)=>original(prior).replace('original','old-'+i)).join('\n'));
  const page=await run(desktop,null,'read');
  assert.equal(page.messages.length,500);
  assert.equal(page.messages.at(-1).text,'original');
  assert.equal(page.nextCursor,'2');
  const older=await run(desktop,null,'read',false,page.nextCursor);
  assert.equal(older.messages[0].text,'old-0');
  assert.equal(older.messages[1].text,'old-1');
  assert.equal(older.nextCursor,null);
});
