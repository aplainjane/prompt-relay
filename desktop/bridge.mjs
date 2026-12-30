import { jobStore } from './jobs.mjs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { listenLocal } from './loopback.mjs';
import { accessGuard } from './access.mjs';
import { prepare, remember, restore } from './files/attachments.mjs';
import { catalogModels, resolveModel } from './clients/reasoning.mjs';
import { catalog, selectDirectory } from './projects.mjs';
import { browserReady, sharedBrowser } from './browser/service.mjs';
import { listenMcp } from './browser/tools.mjs';
import * as codex from './clients/codex.mjs';
import * as claude from './clients/claude.mjs';
import * as antigravity from './clients/antigravity.mjs';

process.loadEnvFile(fileURLToPath(new URL('../.env',import.meta.url)));
const remote = process.env.RELAY_SSH || process.env.RELAY_HOST;
const remoteDir = process.env.RELAY_DIR || 'prompt-relay';
if (!remote || remote.startsWith('-') || !/^[a-zA-Z0-9@_.-]+$/.test(remote) ||
    !/^[a-zA-Z0-9_./-]+$/.test(remoteDir)) throw new Error('检查 .env 中的服务器地址与目录');
const apps = new Map(Object.entries({codex,claude,antigravity}));
const allowed = new Map();
const directories=new Map();
const busy = new Set();
const tasks = jobStore(join(process.env.LOCALAPPDATA || homedir(),'PromptRelay','recent-tasks'));
setInterval(tasks.prune,60000).unref();
function safeError(error) {
  const reason=error?.message || '';
  return {code:['CODEX_BUSY','ACCESS_DENIED'].includes(error?.code)?error.code:undefined,
    message:/[\u4e00-\u9fff]/.test(reason)?display(reason).slice(0,180):'本机客户端暂时无法响应，请确认已登录并刷新。'};
}
const listing = new Map();
const guard = accessGuard(join(process.env.LOCALAPPDATA || homedir(),'PromptRelay','access-preferences.json'));
const catalogs = new Map();
const quotas = new Map();

function quota(app, client, force) {
  const prior = quotas.get(app);
  if (prior?.until > Date.now() && (!force || (prior.until===Infinity && prior.force))) return prior.result;
  const entry = {until:Infinity,force};
  entry.result = client.quota(AbortSignal.timeout(app === 'codex' ? 12000 : 42000),force)
    .then(data => ({...data, checked:Math.floor(Date.now()/1000)}))
    .catch(() => ({rows:[], note:'客户端未能提供额度，请检查登录状态和网络。'}))
    .finally(() => { entry.until = Date.now()+15000; });
  quotas.set(app,entry);
  return entry.result;
}

function models(client) {
  const current = catalogs.get(client);
  if (current?.until > Date.now()) return current.result;
  const result = client.models().then(catalogModels).catch(() => {
    catalogs.delete(client);
    return [];
  });
  catalogs.set(client, { result, until: Date.now() + 300000 });
  return result;
}

function display(value) {
  return String(value || '')
    .replace(/\b(?:sk-[a-z0-9_-]{20,}|gh[pousr]_[a-z0-9_]{20,}|github_pat_[a-z0-9_]{20,})/gi,'[已隐藏]')
    .replace(/((?:password|api[_-]?key|authorization|密码|访问口令)\s*["']?[:：=]?\s*["']?)(?:Bearer\s+)?[a-z0-9_./+~=-]{6,}/gi,'$1[已隐藏]');
}

async function sessions(app) {
  if (listing.has(app)) return listing.get(app);
  const client = apps.get(app);
  const listingData = client.inventory ? client.inventory() : client.list().then(sessions => ({ sessions }));
  const result = listingData.then(({sessions, projects}) => {
    const data = catalog(app, sessions, projects);
    allowed.set(app, new Set(data.sessions.map(item => item.id)));
    directories.set(app,data.projects);
    return data;
  }).finally(()=>listing.delete(app));
  listing.set(app,result);
  return result;
}

async function respond(message, delta, signal) {
  const {app,action,text,access = 'read'} = message;
  if (action?.startsWith('browser-')) return sharedBrowser().panel(message,signal);
  const client = apps.get(app);
  if (!client) throw new Error('客户端无效');
  if (action === 'ticket') return guard.ticket(message.scope,message.proof);
  if (action === 'unlock') return guard.unlock(message.scope,app);
  if (access === 'full') guard.verify(message);
  else if (access !== 'read' || message.proof != null) throw new Error('权限参数无效。');
  if (['jobs','job','stop'].includes(action)) {
    const result=tasks.query(message);
    // The page follows this to open the browser panel as soon as an assistant uses it.
    return browserReady() ? {...result,browser:sharedBrowser().activity()} : result;
  }
  if (action==='steer') return tasks.steer(message,display(text));
  if (action==='rename') {
    const {id,title}=message;
    if (typeof title!=='string' || !title.trim() || title.length>100 || /[\x00-\x1f\x7f]/.test(title)) {
      throw new Error('会话名无效。');
    }
    const lock=app+':'+id;
    if (busy.has(lock) || tasks.running(app,id)) throw new Error('会话正在使用中，请在任务完成后改名。');
    busy.add(lock);
    try {
      const data=await sessions(app);
      if (!data.sessions.some(row=>row.id===id)) throw new Error('未找到该会话，请刷新列表。');
      signal.throwIfAborted();
      const saved=await client.rename(id,title,signal);
      return {id,title:display(saved)};
    } finally { busy.delete(lock); }
  }
  if (action === 'models') return {models:await models(client)};
  if (action==='commands') {
    const projects=directories.get(app) || (await sessions(app)).projects;
    const cwd=selectDirectory(app,projects,message.projectId);
    const rows=await client.commands(cwd,signal);
    return {commands:rows.slice(0,500).map(({name,description,skill,full})=>({
      name,description:display(description).replace(/\s+/g,' ').slice(0,180),skill:!!skill,full:!!full,
    }))};
  }
  if (action === 'quota') return quota(app,client,message.refresh);
  if (action === 'list') {
    const data = await sessions(app);
    return {
      sessions: data.sessions.map(row => ({ ...row, title: display(row.title?.split('[Relay files ')[0]).trim().slice(0,140), note: display(row.note),
        projectLabel: display(row.projectLabel), projectPath: display(row.projectPath) })),
      projects: data.projects.map(p => ({ ...p, label: display(p.label), path: display(p.path) })),
      commandCatalog:true,
      notice: client.notice?.(),
    };
  }
  if (action !== 'send' && action !== 'read') throw new Error('无此功能');
  if (action==='send' && message.background) {
    return tasks.start({...message,text:display(text)},async (events,jobSignal)=>{
      try {
        return await execute(message,value=>events.delta(display(value)),jobSignal,{
          stage:value=>events.stage(display(value)),thread:events.thread,steer:events.steer,context:events.context,
        });
      } catch(e) { throw safeError(e); }
    });
  }
  return execute(message,delta,signal,{stage(){},thread(){}});
}

async function execute(message,delta,signal,events) {
  const {app,id,action,text,model,projectId,fork=false,access='read'}=message;
  const client=apps.get(app);
  if (id!=null && !allowed.get(app)?.has(id)) {
    await sessions(app);
    if (!allowed.get(app).has(id)) throw new Error('请刷新并重新选择会话');
  }
  signal.throwIfAborted();
  if (action === 'read') {
    if (!id) throw new Error('请选择会话');
    const page=await client.readPage(id,message.cursor,signal);
    const rows=restore(app,id,page.messages).filter(m=>['user','assistant'].includes(m.role))
      .map(m=>({role:m.role,text:display(m.text),files:m.files,steps:m.steps?.map(display)}));
    if (!message.cursor) tasks.see(message);
    return {messages:tasks.annotate(message,rows),nextCursor:page.nextCursor,context:page.context};
  }
  if (typeof text !== 'string' || !text.trim() || text.length > 32000) throw new Error('消息格式或长度有误');
  if ((id != null && projectId != null) || (fork && (app !== 'codex' || !id || fork !== true))) {
    throw new Error('会话与项目参数不匹配');
  }
  const lock=id ? app+':'+id : Symbol();
  if (busy.has(lock)) throw new Error('当前会话正在处理消息。');
  busy.add(lock);
  try {
    const cwd = id == null ? selectDirectory(app, (await sessions(app)).projects, projectId) : undefined;
    signal.throwIfAborted();
    const choices=model==='default' && message.effort==='default'?[]:await models(client);
    const options = resolveModel(choices, model, message.effort);
    const prepared = await prepare(text,message.files);
    signal.throwIfAborted();
    const answer = await client.send(id,prepared.text,delta,signal,options.model,cwd,fork,access,prepared.images,options.effort,events);
    quotas.delete(app);
    try { remember(app,answer.id,prepared); } catch { console.warn('未能缓存附件。'); }
    if (!allowed.has(app)) allowed.set(app,new Set());
    allowed.get(app).add(answer.id);
    return {id:answer.id,text:display(answer.text),files:answer.files};
  } finally {
    busy.delete(lock);
  }
}

function connect() {
  const requests = new Map();
  const ssh = spawn(join(process.env.SystemRoot,'System32','OpenSSH','ssh.exe'),[
    '-T','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ConnectTimeout=15',
    '-o','ServerAliveInterval=15','-o','ServerAliveCountMax=2',remote,
    // Servers that have not been updated yet still keep connect.mjs at the top level.
    'f='+remoteDir+'/server/connect.mjs; [ -f $f ] || f='+remoteDir+'/connect.mjs; exec /usr/bin/node $f'
  ],{windowsHide:true,shell:false,stdio:['pipe','pipe','ignore']});
  const lines = createInterface({input:ssh.stdout,crlfDelay:Infinity});
  const stop = () => ssh.kill();
  ssh.stdin.on('error',stop);
  ssh.on('error',stop);
  lines.on('error',stop);
  lines.on('line', async line=>{
    let msg;
    try { msg=JSON.parse(line); } catch {return;}
    const key=msg?.key;
    if (typeof key!=='string' || !/^[a-f0-9]{32}$/.test(key)) return;
    if (msg.action==='cancel') return requests.get(key)?.abort();
    if (requests.has(key) || requests.size>=16) return;
    const ctrl=new AbortController();
    requests.set(key,ctrl);
    function reply(data) {
      if (!ctrl.signal.aborted && ssh.stdin.writable) ssh.stdin.write(JSON.stringify({key,...data})+'\n');
    }
    try {
      const result = await respond(msg,value=>reply({delta:display(value)}),ctrl.signal);
      reply({result});
    } catch (error) {
      const {code,message}=safeError(error);
      reply({code,error:message});
    } finally {
      requests.delete(key);
    }
  });
  ssh.on('close',()=>{
    for (const controller of requests.values()) controller.abort();
    lines.close();
    setTimeout(connect,6000);
  });
}
if (browserReady()) listenMcp();
listenLocal();
connect();
