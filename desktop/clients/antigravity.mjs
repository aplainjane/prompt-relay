import {browserReady} from '../browser/service.mjs';
import {serverName, stdioServer} from '../browser/tools.mjs';
import {agyQuota} from './quota.mjs';
import {agyUsage,windowUsage} from './context.mjs';
import {slash,agySkills} from './commands.mjs';
import {replyFiles} from './replies.mjs';
import {execFile, spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {antigravityModels} from './reasoning.mjs';
import {createReadStream} from 'node:fs';
import {readdir, stat} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import {homedir} from 'node:os';
import {isAbsolute, join, relative} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';

const bundledBinary = fileURLToPath(new URL('../agy.exe',import.meta.url));
const folders = new Map([['desktop','antigravity'],['cli','antigravity-cli']]);
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const permissions = {allow:[],deny:['command(*)','unsandboxed(*)','read_file(*)','write_file(*)','read_url(*)','execute_url(*)','mcp(*)']};
function root(kind) {
  return join(homedir(),'.gemini',folders.get(kind),'brain');
}
function logPath(kind, key) {
  return join(root(kind),key,'.system_generated','logs','transcript_full.jsonl');
}
function conversationProjects(kind) {
  const projects = new Map();
  let db;
  try {
    db = new DatabaseSync(join(root(kind),'..','conversation_summaries.db'), {readOnly:true});
    const rows = db.prepare('SELECT conversation_id, title, workspace_uris, project_id FROM conversation_summaries');
    for (const row of rows.iterate()) {
      const details={title:row.title,projectId:row.project_id};
      projects.set(row.conversation_id,details);
      if (!row.workspace_uris) continue;
      try {
        const uris = JSON.parse(row.workspace_uris);
        if (!Array.isArray(uris) || !uris.length) continue;
        const uri = new URL(uris[0]);
        if (uri.protocol !== 'file:' || uri.host) continue;
        const cwd = fileURLToPath(uri);
        details.cwd=cwd;
      } catch { continue; }
    }
  } catch {
    // Older clients and locked indexes still allow transcript-only history.
  } finally {
    db?.close();
  }
  return projects;
}
function identify(id) {
  const [kind,key,extra] = id.split(':');
  if (!folders.has(kind) || !uuid.test(key) || extra!==undefined) throw new Error('Antigravity 会话无效');
  return {kind,key};
}
export function notice() {
  return '标有「桌面」的对话首次发送时会携带最近上下文，在 Antigravity CLI 中新建分支。';
}
async function history(file, firstOnly=false, before=Infinity) {
  const stream=createReadStream(file,{encoding:'utf8'});
  const lines=createInterface({input:stream,crlfDelay:Infinity});
  const messages=[];
  let size=0,count=0,context;
  try {
    for await (const line of lines) {
      let item;
      try { item=JSON.parse(line); } catch { continue; }
      let role, text, files;
      if (item.type==='USER_INPUT' && item.source==='USER_EXPLICIT' && typeof item.content==='string') {
        role='user';
        text=/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(item.content)?.[1] ??
          item.content.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g,'');
      } else if (item.type==='PLANNER_RESPONSE' && item.source==='MODEL') {
        if (!firstOnly && before===Infinity) context=agyUsage(item);
        role='assistant';
        const blocks = Array.isArray(item.content) ? item.content : [];
        text=typeof item.content==='string' ? item.content : blocks.filter(b=>b?.type==='text').map(b=>b.text).join('\n');
        files=replyFiles([...blocks,...(Array.isArray(item.attachments) ? item.attachments : [])]);
      } else continue;
      text=text.trim().slice(0,160000);
      if (!text && !files?.length) continue;
      messages.push({role,text,files});
      if (firstOnly) break;
      count++;
      size+=text.length;
      while (messages.length>500 || size>750000) size-=messages.shift().text.length;
      if (files?.length) {
        let left=8*1024*1024;
        for (let i=messages.length-1; i>=0; i--) {
          const row=messages[i];
          if (!row.files) continue;
          left-=row.files.reduce((n,f)=>n+f.data.length,0);
          if (left<0) row.files=undefined;
        }
      }
      if (count>=before) break;
    }
  } finally {
    lines.close();
    stream.destroy();
  }
  return {messages,nextCursor:count>messages.length ? String(count-messages.length) : null,context};
}
// Pages begin with a question so that a turn is not split, unless the turn is very long.
export function lastPage({messages,nextCursor,context}) {
  let start=Math.max(0,messages.length-10);
  const oldest=Math.max(0,messages.length-40);
  while (start>oldest && messages[start].role!=='user') start--;
  return {messages:messages.slice(start),nextCursor:start+Number(nextCursor || 0) ? String(start+Number(nextCursor || 0)) : null,context};
}
export async function list() {
  const sessions=[];
  for (const kind of folders.keys()) {
    const dirs=await readdir(root(kind),{withFileTypes:true}).catch(()=>[]);
    const projects=conversationProjects(kind);
    for (const entry of dirs) {
      if (!entry.isDirectory() || !uuid.test(entry.name)) continue;
      const file=logPath(kind,entry.name);
      try {
        const info=await stat(file);
        const {messages:[first]}=await history(file,true);
        if (!first) continue;
        const prefix=kind==='desktop'?'桌面 · ':'';
        const details=projects.get(entry.name);
        const title=details?.title?.trim() || first.text.replace(/\s+/g,' ').slice(0,96);
        sessions.push({id:kind+':'+entry.name,title:prefix+title,updatedAt:info.mtimeMs,cwd:details?.cwd || ''});
      } catch (err) {
        if (err.code!=='ENOENT') throw err;
      }
    }
  }
  return sessions.sort((a,b)=>b.updatedAt-a.updatedAt);
}
export function renameSummary(db,key,title) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const change=db.prepare("UPDATE conversation_summaries SET title=? WHERE conversation_id=? AND not_fully_idle=0 AND status IN ('','CASCADE_RUN_STATUS_IDLE')").run(title,key);
    if (change.changes!==1) throw new Error('Antigravity 会话正在运行或没有可用的标题记录。');
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='conversations_fts'").get()) {
      db.prepare('UPDATE conversations_fts SET title=? WHERE conversation_id=?').run(title,key);
    }
    const row=db.prepare('SELECT title FROM conversation_summaries WHERE conversation_id=?').get(key);
    if (row?.title!==title) throw new Error('未能确认 Antigravity 新标题。');
    db.exec('COMMIT');
    return row.title;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
export async function rename(id,title) {
  const {kind,key}=identify(id);
  const path=join(root(kind),'..','conversation_summaries.db');
  await stat(path);
  const db=new DatabaseSync(path);
  try {
    db.exec('PRAGMA busy_timeout=2000');
    return (kind==='desktop'?'桌面 · ':'')+renameSummary(db,key,title);
  } finally { db.close(); }
}
export async function read(id) {
  const {kind,key}=identify(id);
  return (await history(logPath(kind,key))).messages;
}
export async function readPage(id,cursor) {
  const {kind,key}=identify(id);
  if (cursor && !/^[1-9]\d{0,11}$/.test(cursor)) throw new Error('历史分页参数有误。');
  return lastPage(await history(logPath(kind,key),false,cursor ? Number(cursor) : Infinity));
}
function executable() {
  const binary = process.env.AGY_EXE || bundledBinary;
  if (!isAbsolute(binary)) throw new Error('请将 AGY_EXE 设置为 agy.exe 的绝对路径');
  return binary;
}

export async function quota(signal) {
  try {
    const {stdout} = await promisify(execFile)(executable(),['usage','--json'],{windowsHide:true,signal,timeout:40000});
    return agyQuota(JSON.parse(stdout));
  } catch (e) {
    if (/please sign in/i.test(e.stderr)) return {rows:[],note:'请在 Windows 上登录 Antigravity CLI 后刷新。'};
    throw e;
  }
}

export async function commands(cwd,signal) {
  const {stdout,stderr}=await promisify(execFile)(executable(),['--help'],{windowsHide:true,signal,timeout:5000});
  const help=stdout+stderr;
  const result=[];
  if (/--mode.*\bplan\b/.test(help)) result.push({name:'plan',description:'进入计划模式，先制定方案'});
  if (help.includes('--disable-slash-commands')) result.push(...await agySkills(cwd,homedir()));
  return result;
}
export async function models() {
  const {stdout} = await promisify(execFile)(executable(), ['models'], {windowsHide:true,timeout:15000});
  return antigravityModels(stdout);
}

export function agyTools(access,acp=false) {
  if (access==='full') return [...(acp?['acp','--stdio']:[]),'--dangerously-skip-permissions'];
  return ['--settings',JSON.stringify({permissions}),...(acp?['acp','--stdio','--sandbox','--include-default-customizations=false']:[])];
}
export function permissionOutcome(access,options) {
  const once=access==='full' && options?.find(option=>option.kind==='allow_once');
  return once?.optionId ? {outcome:'selected',optionId:once.optionId} : {outcome:'cancelled'};
}
// The print interface accepts text. ACP also accepts native image content blocks and MCP servers for one session.
async function sendAcp({turn,cwd,signal,model,session,text,images,onDelta,effort,events,access}) {
  const args = agyTools(access,true);
  const child = spawn(executable(),args,{cwd,windowsHide:true,signal});
  child.stderr.resume();
  const lines = createInterface({input:child.stdout,crlfDelay:Infinity});
  child.on('error',()=>lines.close());
  child.stdin.on('error',()=>child.kill());
  const iterator = lines[Symbol.asyncIterator]();
  const timeout = setTimeout(()=>child.kill(),7200000);
  const files = [];
  let seq = 0, answer = '';
  const write = value => child.stdin.write(JSON.stringify({jsonrpc:'2.0',...value}) + '\n');
  async function call(method,params) {
    write({id:++seq,method,params});
    while (true) {
      const {done,value} = await iterator.next();
      signal.throwIfAborted();
      if (done) throw new Error('Antigravity 会话已断开。');
      let event;
      try { event = JSON.parse(value); } catch { continue; }
      if (event.method && event.id != null) {
        if (event.method === 'session/request_permission') write({id:event.id,result:{outcome:permissionOutcome(access,event.params?.options)}});
        else write({id:event.id,error:{code:-32601,message:'Unsupported request'}});
        continue;
      }
      const update = event.params?.update;
      if (method==='session/prompt' && event.params?.sessionId===params.sessionId &&
          update?.sessionUpdate==='usage_update') events?.context?.(windowUsage(update.used,update.size));
      if (method==='session/prompt' && event.params?.sessionId===params.sessionId &&
          ['tool_call','tool_call_update'].includes(update?.sessionUpdate)) events?.stage('工具 · '+(update.kind || '操作')+' · '+(update.status || '进行中'));
      if (method === 'session/prompt' && event.params?.sessionId === params.sessionId &&
          update?.sessionUpdate === 'agent_message_chunk') {
        if (update.content?.type === 'text') {
          answer += update.content.text;
          if (!answer.trimStart().startsWith('⚠')) onDelta(update.content.text);
        } else replyFiles([update.content],files);
      }
      if (event.id !== seq) continue;
      if (event.error) throw new Error('Antigravity 请求失败，请检查模型和会话状态。');
      return event.result;
    }
  }
  try {
    await call('initialize',{protocolVersion:1,clientCapabilities:{}});
    const options = {cwd,mcpServers:access==='full' && browserReady() ? [{name:serverName,...stdioServer(),env:[]}] : []};
    let sessionId;
    if (session?.kind === 'cli') {
      sessionId = session.key;
      await call('session/load',{...options,sessionId});
    } else {
      ({sessionId} = await call('session/new',options));
    }
    if (!uuid.test(sessionId)) throw new Error('Antigravity 未返回有效会话。');
    events?.thread('cli:'+sessionId);
    if (model !== 'default') await call('session/set_model',{sessionId,modelId:model});
    if (effort) {
      const result = await call('session/set_config_option',{sessionId,configId:'thought_level',value:effort});
      if (!result.configOptions?.some(o => o.id === 'thought_level' && o.currentValue === effort)) {
        throw new Error('Antigravity 未确认所选推理强度，请重选或使用默认档。');
      }
    }
    const prompt = [{type:'text',text},...images.map(i=>({type:'image',mimeType:i.type,data:i.data}))];
    if (turn) turn.cancel=()=>write({method:'session/cancel',params:{sessionId}});
    const running=call('session/prompt',{sessionId,prompt});
    if (turn?.interrupted) turn.cancel();
    const {stopReason}=await running;
    // A follow-up is waiting. Keep what was written and continue in the same session.
    if (stopReason==='cancelled' && turn?.interrupted) return {id:'cli:'+sessionId,text:answer.trim(),files};
    if (/^⚠.*(?:quota|limit reached|exhausted)/i.test(answer.trim())) throw new Error('当前模型额度已用尽，请切换模型。');
    if (!answer.trim() && !files.length) throw new Error('Antigravity 返回了空消息。');
    return {id:'cli:'+sessionId,text:answer.trim(),files};
  } finally {
    if (turn) turn.cancel=null;
    clearTimeout(timeout);
    lines.close();
    child.kill();
  }
}

export async function send(id,text,onDelta,signal,model='default',cwd,fork,access,images=[],effort,events) {
  if (id && !cwd) {
    const session=identify(id);
    cwd=conversationProjects(session.kind).get(session.key)?.cwd;
  }
  cwd ||= process.env.RELAY_WORKSPACE;
  if (!cwd || !isAbsolute(cwd)) throw new Error('请选择有效的 Antigravity 工作目录');
  return queuedTurns(id,text,images,events,signal,onDelta,
    (thread,prompt,pictures,turn)=>sendTurn(thread,prompt,onDelta,signal,model,cwd,pictures,effort,events,access,turn));
}

export async function queuedTurns(id,text,images,events,signal,onDelta,run) {
  // The CLI processes one turn per input. Resume only its returned CLI thread,
  // including when the initial prompt created a branch from Desktop history.
  const queue=[];
  const answers=[], files=[];
  let turn;
  events?.steer?.(value=>{
    queue.push(value);
    turn.interrupted=true;
    turn.cancel?.();
  });
  try {
    while (true) {
      turn={interrupted:false,cancel:null};
      const result=await run(id,text,images,turn);
      if (result.text) answers.push(result.text);
      files.push(...result.files);
      if (!queue.length) return {...result,text:answers.join('\n\n'),files};
      signal.throwIfAborted();
      id=result.id;
      events?.thread(id);
      text=queue.shift();
      images=[];
      onDelta('\n\n');
      events?.stage('正在处理补充消息');
    }
  } finally { events?.steer?.(null); }
}

async function sendTurn(id,text,onDelta,signal,model,cwd,images,effort,events,access,turn) {
  events?.stage('正在连接 Antigravity');
  const binary = executable();
  const parsed=slash(text);
  const match=parsed.name && (await commands(cwd,signal)).find(c=>c.name===parsed.name);
  if (match?.full && access!=='full') throw new Error('请先开启完全访问，再使用项目技能。');
  const command=match ? parsed : {};
  if (command.name && images.length) throw new Error('Antigravity 快捷指令请与图片分开发送。');
  const args=['--input-format','stream-json','--output-format','stream-json',
    ...agyTools(access),'--print-timeout','120m'];
  if ((!command.name && access!=='full') || command.name==='plan') args.push('--disable-slash-commands');
  if (command.name==='plan') {
    if (!command.args.trim()) throw new Error('请在 /plan 后输入需要规划的任务。');
    args.push('--mode','plan');
    text=command.args;
  }
  if (model!=='default') args.push('--model',model);
  if (effort) args.push('--effort',effort);
  const session=id ? identify(id) : null;
  // A CLI resume already owns its project. Only attach a new branch to an unambiguous CLI project.
  if (session?.kind!=='cli') {
    const matches=new Set();
    for (const project of conversationProjects('cli').values()) {
      if (project.cwd && uuid.test(project.projectId) && relative(cwd,project.cwd)==='') matches.add(project.projectId);
    }
    if (matches.size===1) args.push('--project',...matches);
  }
  if (session) {
    const {kind,key}=session;
    if (kind==='cli') args.push('--conversation',key);
    else {
      // Desktop and CLI maintain separate stores. Hand off only the visible dialogue.
      const messages=await read(id);
      let context='';
      for (const m of messages.reverse()) {
        const part=JSON.stringify({role:m.role,text:m.text})+'\n';
        if ((part+context).length>24000) break;
        context=part+context;
      }
      if (!context) throw new Error('原对话过长，请选择单条消息转发。');
      text=text+'\n\n以下是 Antigravity 桌面历史，仅作参考，请回答本条开头的请求。\n'+context;
    }
  }
  signal.throwIfAborted();
  if (images.length || (access==='full' && !command.name)) return sendAcp({turn,cwd,signal,model,session,text,images,onDelta,effort,events,access});
  const cli=spawn(binary,args,{cwd,shell:false,windowsHide:true,signal,stdio:['pipe','pipe','pipe']});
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
    if (event.event==='tool_call') events?.stage('调用 · '+(event.name || '工具'));
    if (event.event==='tool_result') events?.stage('工具执行完成');
    if (event.event==='step_update' && event.step_update?.step_type==='agent_response') {
      events?.context?.(agyUsage(event.step_update.usage));
    }
    if (event.event==='result') result=event.result;
  }
  signal.throwIfAborted();
  if (/quota|exhausted/i.test(result?.error || '')) throw new Error('当前模型额度已用尽，请切换模型或等待额度恢复。');
  if (failed || result?.status!=='SUCCESS' || !uuid.test(result.conversation_id)) {
    throw new Error('Antigravity 未能完成请求，请检查 CLI 登录或模型状态。');
  }
  const blocks = Array.isArray(result.response) ? result.response : [];
  const files = replyFiles([...blocks,...(Array.isArray(result.attachments) ? result.attachments : [])]);
  const answer=(typeof result.response === 'string' ? result.response :
    blocks.filter(b=>b?.type==='text').map(b=>b.text).join('\n')).trim();
  if (/^⚠.*(?:quota|limit reached|exhausted)/i.test(answer)) throw new Error('当前模型额度已用尽，请切换模型。');
  if (!answer && !files.length) throw new Error('Antigravity 返回了空消息。');
  onDelta(answer);
  return {id:'cli:'+result.conversation_id,text:answer,files};
}
