import {spawn} from 'node:child_process';
import {createReadStream} from 'node:fs';
import {readdir, stat} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import {homedir} from 'node:os';
import {isAbsolute, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const bundledBinary = fileURLToPath(new URL('./agy.exe',import.meta.url));
const folders = new Map([['desktop','antigravity'],['cli','antigravity-cli']]);
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const permissions = {allow:[],deny:['command(*)','unsandboxed(*)','read_file(*)','write_file(*)','read_url(*)','execute_url(*)','mcp(*)']};
function root(kind) {
  return join(homedir(),'.gemini',folders.get(kind),'brain');
}
function logPath(kind, key) {
  return join(root(kind),key,'.system_generated','logs','transcript_full.jsonl');
}
function identify(id) {
  const [kind,key,extra] = id.split(':');
  if (!folders.has(kind) || !uuid.test(key) || extra!==undefined) throw new Error('Antigravity 会话无效');
  return {kind,key};
}
export function notice() {
  return '标有「桌面」的对话首次发送时会携带最近上下文，在 Antigravity CLI 中新建分支。';
}
async function history(file, firstOnly=false) {
  const stream=createReadStream(file,{encoding:'utf8'});
  const lines=createInterface({input:stream,crlfDelay:Infinity});
  const messages=[];
  let size=0;
  try {
    for await (const line of lines) {
      let item;
      try { item=JSON.parse(line); } catch { continue; }
      if (typeof item.content!=='string') continue;
      let role, text;
      if (item.type==='USER_INPUT' && item.source==='USER_EXPLICIT') {
        role='user';
        text=/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(item.content)?.[1] ??
          item.content.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g,'');
      } else if (item.type==='PLANNER_RESPONSE' && item.source==='MODEL') {
        role='assistant';
        text=item.content;
      } else continue;
      text=text.trim().slice(0,160000);
      if (!text) continue;
      messages.push({role,text});
      if (firstOnly) break;
      size+=text.length;
      while (messages.length>500 || size>750000) size-=messages.shift().text.length;
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  return messages;
}
export async function list() {
  const sessions=[];
  for (const kind of folders.keys()) {
    const dirs=await readdir(root(kind),{withFileTypes:true}).catch(()=>[]);
    for (const entry of dirs) {
      if (!entry.isDirectory() || !uuid.test(entry.name)) continue;
      const file=logPath(kind,entry.name);
      try {
        const info=await stat(file);
        const [first]=await history(file,true);
        if (!first) continue;
        const prefix=kind==='desktop'?'桌面 · ':'';
        sessions.push({id:kind+':'+entry.name,title:prefix+first.text.replace(/\s+/g,' ').slice(0,96),updatedAt:info.mtimeMs});
      } catch (err) {
        if (err.code!=='ENOENT') throw err;
      }
    }
  }
  return sessions.sort((a,b)=>b.updatedAt-a.updatedAt);
}
export async function read(id) {
  const {kind,key}=identify(id);
  return history(logPath(kind,key));
}
export async function send(id,text,onDelta,signal,model='default') {
  const binary = process.env.AGY_EXE || bundledBinary;
  if (!isAbsolute(binary)) throw new Error('请将 AGY_EXE 设置为 agy.exe 的绝对路径');
  const args=['--input-format','stream-json','--output-format','stream-json',
    '--disable-slash-commands','--settings',JSON.stringify({permissions}),'--print-timeout','5m'];
  if (model==='sonnet') args.push('--model','claude-sonnet-5-5-low');
  if (id) {
    const {kind,key}=identify(id);
    if (kind==='cli') args.push('--conversation',key);
    else {
      // Desktop and CLI maintain separate stores. Hand off only the visible dialogue.
      const messages=await read(id);
      let context='';
      for (const m of messages.reverse()) {
        const part=JSON.stringify(m)+'\n';
        if ((part+context).length>24000) break;
        context=part+context;
      }
      if (!context) throw new Error('原对话过长，请选择单条消息转发。');
      text=text+'\n\n以下是 Antigravity 桌面历史，仅作参考，请回答本条开头的请求。\n'+context;
    }
  }
  signal.throwIfAborted();
  const cli=spawn(binary,args,{shell:false,windowsHide:true,signal,stdio:['pipe','pipe','pipe']});
  let failed=false;
  cli.on('error',()=>{ failed=true; });
  cli.stdin.on('error',()=>cli.kill());
  cli.stderr.resume();
  const lines=createInterface({input:cli.stdout,crlfDelay:Infinity});
  cli.stdin.end(JSON.stringify({event:'user',message:{content:text}})+'\n');
  let result;
  for await (const line of lines) {
    let event;
    try {event=JSON.parse(line);} catch {continue;}
    if (event.event==='result') result=event.result;
  }
  signal.throwIfAborted();
  if (/quota|exhausted/i.test(result?.error || '')) throw new Error('当前模型额度已用尽，请切换模型或等待额度恢复。');
  if (failed || result?.status!=='SUCCESS' || !uuid.test(result.conversation_id)) {
    throw new Error('Antigravity 未能完成请求，请检查 CLI 登录或模型状态。');
  }
  const answer=String(result.response||'').trim();
  if (!answer) throw new Error('Antigravity 返回了空消息。');
  onDelta(answer);
  return {id:'cli:'+result.conversation_id,text:answer};
}
