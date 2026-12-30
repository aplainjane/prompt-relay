import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inCage, isCliEntry } from '../desktop/clients/claude.mjs';
import { restore, sendLimit as limit } from '../desktop/files/attachments.mjs';
import { fileSession, sendTool } from '../desktop/files/send.mjs';

const id = '11111111-2222-4333-8444-555555555555';
function setup(t) {
  const dir = mkdtempSync(join(tmpdir(),'relay-send-'));
  t.after(()=>rmSync(dir,{recursive:true}));
  const file = (name,body = name) => { writeFileSync(join(dir,name),body); return join(dir,name); };
  const files = [];
  const handle = fileSession(id,files,async()=>({}),join(dir,'cache'));
  const send = async(...paths)=>(await handle({id:1,method:'tools/call',params:{name:'send_files',arguments:{paths}}})).result;
  return {dir,file,files,handle,send};
}

test('Claude can attach files to its reply and they stay in the history',async t=>{
  const {dir,file,files,handle,send} = setup(t);
  assert.equal((await handle({id:1,method:'tools/list'})).result.tools[0].name,'send_files');
  const pdf = file('报告.pdf','%PDF-1.4 x');
  const result = await send(pdf,file('b.md'));
  assert.equal(result.isError,undefined);
  assert.deepEqual(files.map(f=>f.name),['报告.pdf','b.md']);
  assert.match((await send(pdf)).content[0].text,/Already/);
  const key = /\[Relay files ([a-f0-9]{32})\]$/.exec(result.content[0].text)[1];
  const cache = join(dir,'cache');
  const rows = restore('claude',id,[{role:'assistant',text:'ok',sent:[key]}],cache);
  assert.deepEqual(rows[0].files.map(f=>f.name),['报告.pdf','b.md']);
  assert.equal('sent' in rows[0],false);
  for (const bad of [['codex',id,key],['claude','other',key],['claude',id,'../'+key]]) {
    const [row] = restore(bad[0],bad[1],[{role:'assistant',text:'ok',sent:[bad[2]]}],cache);
    assert.equal(row.files,undefined);
    assert.match(row.text,/未加载/);
  }
});

test('credentials, folders, relative paths and oversized files are refused as a whole',async t=>{
  const {dir,file,files,send} = setup(t);
  const good = file('ok.txt');
  for (const path of [file('.env'),file('server.pem'),file('my-password.txt'),dir,'ok.txt',join(dir,'missing.txt'),
    file('big.bin',Buffer.alloc(limit+1))]) {
    const result = await send(good,path);
    assert.equal(result.isError,true,path);
  }
  assert.equal(files.length,0);
  for (let n=0;n<5;n++) assert.equal((await send(file(n+'.txt'))).isError,undefined);
  assert.match((await send(good)).content[0].text,/5 files/);
  assert.equal(files.length,5);
});

test('one file can use the whole limit and is still there after a reload',async t=>{
  const {dir,file,files,send} = setup(t);
  const result = await send(file('big.bin',Buffer.alloc(limit,1)));
  assert.equal(result.isError,undefined);
  assert.equal(Buffer.byteLength(files[0].data,'base64'),limit);
  assert.match((await send(file('more.txt'))).content[0].text,/20 MB in total/);
  const key = /([a-f0-9]{32})\]$/.exec(result.content[0].text)[1];
  const [row] = restore('claude',id,[{role:'assistant',text:'ok',sent:[key]}],join(dir,'cache'));
  assert.equal(row.files[0].data,files[0].data);
});

test('files inside the virtual machine are read there',{skip:process.platform !== 'win32'},async()=>{
  const files = [];
  const handle = fileSession(id,files,async path=>path === '/tmp/a.txt' ? {bytes:2,data:Buffer.from('hi').toString('base64')} : {},tmpdir());
  const send = path=>handle({id:1,method:'tools/call',params:{name:'send_files',arguments:{paths:[path]}}});
  assert.equal((await send('/tmp/b.txt')).result.isError,true);
  assert.equal(files.length,0);
});

test('the transcript reader puts sent files on the reply that follows the call',t=>{
  const home = realpathSync.native(mkdtempSync(join(tmpdir(),'relay-home-')));
  t.after(()=>rmSync(home,{recursive:true}));
  const projects = join(home,'.claude','projects');
  mkdirSync(join(projects,'-w'),{recursive:true});
  const key = 'a'.repeat(32), other = 'b'.repeat(32);
  let n = 0;
  const row = (role,content,extra)=>JSON.stringify({type:role,sessionId:id,uuid:String(n++),entrypoint:'sdk-cli',cwd:'/w',message:{role,content},...extra});
  const call = (tool,name)=>row('assistant',[{type:'tool_use',id:tool,name,input:{}}]);
  const result = (tool,value,extra)=>row('user',[{type:'tool_result',tool_use_id:tool,content:[{type:'text',text:'Attached\n[Relay files ' + value + ']'}],...extra}]);
  writeFileSync(join(projects,'-w',id+'.jsonl'),[row('user','send it'),call('t1',sendTool),result('t1',key),
    call('t2','Bash'),result('t2',other),call('t3',sendTool),result('t3',other,{is_error:true}),row('assistant',[{type:'text',text:'done'}])].join('\n'));
  const program = '(' + inCage + ')(' + isCliEntry + ',' + JSON.stringify(sendTool) + ')';
  const read = (...cursor)=>JSON.parse(execFileSync(process.execPath,['-e',program,'read',projects,id,...cursor],{env:{...process.env,HOME:home,USERPROFILE:home}}));
  assert.deepEqual(read().messages.map(m=>[m.role,m.text,m.sent]),[['user','send it',undefined],['assistant','done',[key]]]);
  // Turns stay whole across pages, long lines cross the read blocks, and no file is lost or shown twice.
  const lines = [], expected = [];
  const say = (role,text)=>{ lines.push(row(role,[{type:'text',text}])); expected.push([role,text,undefined]); };
  const noise = ()=>lines.push(row('user',[{type:'tool_result',tool_use_id:'x',content:'报告'.repeat(300000)}]));
  for (let turn=0;turn<9;turn++) {
    say('user','question '+turn);
    say('assistant','working '+turn);
    if (turn%3===0) noise();
    const sent = String(turn).repeat(32);
    lines.push(call('s'+turn,sendTool),result('s'+turn,sent));
    if (turn%2) say('assistant','answer '+turn);
    expected.at(-1)[2] = [sent];
  }
  say('user','long');
  for (let n=0;n<50;n++) say('assistant','step '+n);
  writeFileSync(join(projects,'-w',id+'.jsonl'),lines.join('\n')+'\n');
  const pages = [];
  let page = {};
  do {
    page = read(...(page.nextCursor ? [page.nextCursor] : []));
    pages.unshift(page.messages.map(m=>[m.role,m.text,m.sent]));
  } while (page.nextCursor);
  assert.deepEqual(pages.flat(),expected);
  assert.equal(pages.at(-1).length,40);
  for (const rows of pages.slice(0,-1)) assert.equal(rows[0][0],'user');
});
