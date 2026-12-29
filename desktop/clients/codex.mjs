import { browserReady } from '../browser/service.mjs';
import { serverName, stdioServer } from '../browser/tools.mjs';
import { codexQuota, gatewayUsage } from './quota.mjs';
import { codexCommands, slash } from './commands.mjs';
import { codexOutputs } from './replies.mjs';
import { codexHistoryUsage, codexUsage } from './context.mjs';
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const disabled = ['apps', 'plugins', 'computer_use', 'hooks',
  'multi_agent', 'multi_agent_v2', 'skill_mcp_dependency_install'];
const args = [
  'app-server', '--stdio', '-c', 'thread_unload_delay_secs=0',
];
const readArgs = [...args, ...disabled.flatMap(feature => ['--disable', feature]), '-c', 'mcp_servers={}', '-c', 'mcp_servers.node_repl.enabled=false', '-c', 'web_search="disabled"', '--disable', 'shell_tool', '--disable', 'unified_exec'];
const fullArgs = [...args, '-c', 'web_search="live"', '--enable', 'shell_tool', '--enable', 'unified_exec'];
// The browser tools exist for this process only. The user's Codex configuration is not modified.
function browserArgs() {
  if (!browserReady()) return [];
  const {command,args:entry} = stdioServer();
  const key = 'mcp_servers.' + serverName + '.';
  return ['-c',key+'command='+JSON.stringify(command),'-c',key+'args='+JSON.stringify(entry),'-c',key+'tool_timeout_sec=120'];
}
const filter = { currentAccountOnly: true, modelProviders: [], sourceKinds: ['cli', 'vscode', 'appServer'] };

function executable() {
  const folders = process.env.PATH.split(delimiter).filter(isAbsolute);
  const root = join(process.env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin');
  if (existsSync(root)) {
    const builds = readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => join(root, entry.name))
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    folders.push(...builds);
  }
  const file = folders.map(dir => join(dir, 'codex.exe')).find(existsSync);
  if (!file) throw new Error('本机未找到 Codex');
  return file;
}

// One stdio process per operation keeps turn notifications and cancellation isolated.
async function withServer(work, signal, full = false, plan = false) {
  signal?.throwIfAborted();
  const workspace = process.env.RELAY_WORKSPACE;
  if (!workspace || !isAbsolute(workspace)) throw new Error('请将 RELAY_WORKSPACE 设置为工作区绝对路径');
  const child = spawn(executable(), full ? [...fullArgs,...browserArgs()] : readArgs, {
    cwd: workspace, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const iterator = lines[Symbol.asyncIterator]();
  const stop = () => child.kill();
  child.on('error', () => lines.close());
  child.stdin.on('error', stop);
  const timer = setTimeout(stop, signal ? 7200000 : 45_000);
  let requestId = 0;
  let activeTurn;
  let interruptTimer;
  // Only next() reads stdout. Steering replies can arrive between tool events.
  const steering=new Map();
  function steer(text) {
    if (!activeTurn || signal?.aborted || !child.stdin.writable) throw new Error('当前轮次已结束。');
    const {threadId,turnId}=activeTurn;
    const id=++requestId;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{
        steering.delete(id);
        reject(new Error('未收到 Codex 补发确认，请先查看会话记录。'));
      },30000);
      steering.set(id,result=>{
        clearTimeout(timer);
        if (result?.turnId===turnId) resolve();
        else reject(new Error('Codex 未确认补发，当前轮次可能已结束。'));
      });
      write({id,method:'turn/steer',params:{threadId,expectedTurnId:turnId,input:[{type:'text',text}]}});
    });
  }
  function write(message) {
    child.stdin.write(JSON.stringify(message) + '\n');
  }
  function cancel() {
    if (!activeTurn) return stop();
    write({ id: ++requestId, method: 'turn/interrupt', params: activeTurn });
    interruptTimer = setTimeout(stop, 1500);
  }
  signal?.addEventListener('abort', cancel, { once: true });
  async function next() {
    while (true) {
      const { value, done } = await iterator.next();
      signal?.throwIfAborted();
      if (done) throw new Error('Codex 已退出或连接超时');
      const message = JSON.parse(value);
      if (message.method==='turn/started' && message.params?.turn?.id) {
        activeTurn={threadId:message.params.threadId,turnId:message.params.turn.id};
      }
      if (!message.method && steering.has(message.id)) {
        steering.get(message.id)(message.result);
        steering.delete(message.id);
        continue;
      }
      if (!message.method || message.id == null) return message;
      // Never forward local approval, credential or tool requests to the browser.
      write({ id: message.id, error: { code: -32601, message: 'Chat-only client' } });
    }
  }
  async function call(method, params) {
    const id = ++requestId;
    write({ id, method, params });
    while (true) {
      const message = await next();
      if (message.id !== id) continue;
      if (message.error) {
        if (method === 'thread/resume' && /already has an active writer/i.test(message.error.message)) {
          throw busyThread();
        }
        throw new Error('Codex 请求失败：' + method);
      }
      if (method === 'turn/start' || method==='review/start') activeTurn = { threadId: params.threadId, turnId: message.result.turn.id };
      return message.result;
    }
  }
  try {
    await call('initialize', { clientInfo: { name: 'prompt_relay', version: '1.0' },
      ...(plan && {capabilities:{experimentalApi:true}}) });
    write({ method: 'initialized' });
    return await work(call, next, workspace, steer);
  } finally {
    for (const settle of steering.values()) settle();
    signal?.removeEventListener('abort', cancel);
    clearTimeout(timer);
    clearTimeout(interruptTimer);
    lines.close();
    child.stdin.end();
    if (!child.killed) setTimeout(stop, 1500).unref();
  }
}

function visibleText(text) {
  return (text || '').replace(/<(environment_context|permissions instructions|system-reminder|developer_instructions|app-context|user_instructions)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/^# AGENTS\.md instructions[\s\S]*?<\/INSTRUCTIONS>\s*/i, '').trim();
}

export async function quota(signal) {
  const gateway = await gatewayUsage(signal);
  if (gateway) return gateway;
  return withServer(async call => codexQuota(await call('account/rateLimits/read',null)),signal);
}

async function skills(call,cwd) {
  const result=await call('skills/list',{cwds:[cwd]});
  return result.data[0]?.skills || [];
}

export async function commands(cwd,signal) {
  return withServer(async call=>codexCommands(await skills(call,cwd)),signal);
}
export async function models() {
  return withServer(async call => {
    const { data } = await call('model/list', { limit: 100 });
    return data.filter(m => !m.hidden && !(m.upgrade && /\blegacy\b/i.test(m.description)))
      .map(m => ({ id: m.model, label: m.displayName || m.model,
        efforts: m.supportedReasoningEfforts?.map(e => e.reasoningEffort) }));
  });
}

export async function list() {
  return withServer(async call => {
    const threads=new Map(),seen=new Set();
    let cursor;
    do {
      const page=await call('thread/list',{...filter,limit:100,sortKey:'updated_at',cursor});
      for (const row of page.data) if (!threads.has(row.id)) threads.set(row.id,row);
      if (seen.has(page.nextCursor)) break;
      cursor=page.nextCursor;
      seen.add(cursor);
    } while (cursor);
    return [...threads.values()].map(thread => ({
      id: thread.id,
      cwd: thread.cwd,
      title: visibleText(thread.name || thread.preview).replace(/\s+/g, ' ').slice(0, 120) || 'Codex',
      updatedAt: thread.updatedAt * 1000,
    }));
  });
}

async function checkThread(call, id) {
  if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/i.test(id)) throw new Error('无效的 Codex 会话');
  const { data } = await call('thread/list', { ...filter, includedThreadIds: [id] });
  const thread = data.find(t => t.id === id);
  if (!thread) throw new Error('当前账户无法访问该会话');
  return thread;
}

export async function rename(id,name,signal) {
  return withServer(async call=>{
    await checkThread(call,id);
    await call('thread/name/set',{threadId:id,name});
    const thread=await checkThread(call,id);
    if (thread.name!==name) throw new Error('Codex 尚未确认新名称，请刷新列表。');
    return thread.name;
  },signal);
}

export async function read(id) {
  return (await readPage(id)).messages;
}
export async function readPage(id,cursor,signal) {
  return withServer(async call => {
    const thread = await checkThread(call, id);
    const { data,nextCursor } = await call('thread/turns/list', {
      threadId: id, sortDirection: 'desc', limit: 50, itemsView: 'full',cursor:cursor || undefined,
    });
    const messages = [];
    let imageBudget = 8 * 1024 * 1024;
    let outputBudget = 6 * 1024 * 1024;
    // Prefer the most recent replies when loading a long thread.
    const outputs = new Map();
    for (const turn of data) {
      if (outputBudget <= 0 || turn.status !== 'completed') continue;
      const last = turn.items.findLast(i => i.type === 'agentMessage' && i.phase !== 'commentary' && i.text);
      const files = codexOutputs(thread.cwd,last?.text,turn.items,outputBudget,id);
      if (files.length) {
        outputs.set(last || turn,files);
        outputBudget -= files.reduce((n,f) => n + Buffer.byteLength(f.data,'base64'),0);
      }
    }
    for (const turn of data.reverse()) {
      const steps=[];
      for (const item of turn.items) {
        if (item.type==='agentMessage' && item.phase==='commentary' && item.text) steps.push(item.text);
        const label={commandExecution:'执行命令',fileChange:'修改文件',webSearch:'搜索网页',
          imageGeneration:'生成图片',imageView:'查看图片',mcpToolCall:'MCP · '+item.server+' / '+item.tool}[item.type];
        if (label) steps.push(label+' · '+(item.status==='failed' || item.exitCode>0?'失败':'完成'));
        if (item.type === 'userMessage') {
          const text = visibleText(item.content.filter(c => c.type === 'text').map(c => c.text).join('\n'));
          const files = [];
          // Only inline content belongs to this transcript. Never resolve file paths or remote URLs.
          for (const part of item.content) {
            if (part.type !== 'image' || typeof part.url !== 'string' || part.url.length > imageBudget) continue;
            const match = /^data:image\/(png|jpeg|webp);base64,([a-zA-Z0-9+/]+={0,2})$/.exec(part.url);
            if (!match) continue;
            files.push({ name: 'image-' + (files.length + 1) + '.' + match[1], type:'image/' + match[1], data:match[2] });
            imageBudget -= part.url.length;
          }
          if (text || files.length) messages.push({ role: 'user', text, files:files.length ? files : undefined });
        }
        if (item.type === 'agentMessage' && item.phase !== 'commentary' && item.text) {
          messages.push({ role: 'assistant', text: item.text, files:outputs.get(item),steps:steps.splice(0) });
        }
        if (item.type==='plan' && item.text) messages.push({role:'assistant',text:item.text});
        if (item.type==='exitedReviewMode' && item.review) messages.push({role:'assistant',text:item.review});
      }
      if (outputs.has(turn)) messages.push({role:'assistant', text:'', files:outputs.get(turn)});
    }
    return {messages,nextCursor,context:cursor ? undefined : await codexHistoryUsage(thread)};
  },signal);
}

function busyThread() {
  return Object.assign(new Error('Codex 桌面端或其他进程正在占用此会话。请释放后重试，或从已保存的上下文创建分支。'),
    { code: 'CODEX_BUSY' });
}

export async function send(id, text, onDelta, signal, model = 'default', cwd, fork = false, access = 'read', images = [], effort, events) {
  const full = access === 'full';
  const command=slash(text);
  const plan=command.name==='plan', review=command.name==='review', compact=command.name==='compact';
  if (plan && !command.args) throw new Error('请在 /plan 后输入需要规划的任务。');
  if (compact && (!id || command.args || images.length)) throw new Error('请在已有会话中单独发送 /compact。');
  if (review && images.length) throw new Error('代码审查请与图片分开发送。');
  return withServer(async (call, next, workspace, steer) => {
    const policy = { sandbox: full ? 'danger-full-access' : 'read-only', approvalPolicy: 'never' };
    const sandboxPolicy = full ? { type: 'dangerFullAccess' } : { type: 'readOnly', networkAccess: false };
    const original = id == null ? null : await checkThread(call, id);
    if (!fork && original?.status?.type === 'active') throw busyThread();
    const target = original ? original.cwd : cwd || workspace;
    if (!target || !existsSync(target)) throw new Error('Codex 工作目录不可用，请检查项目路径。');
    const input=[{type:'text',text:plan ? command.args : text}];
    const skillName=/^\$([\w-]+)(?=\s|$)/.exec(text)?.[1];
    if (skillName) {
      const skill=(await skills(call,target)).find(s=>s.enabled && s.name===skillName);
      if (skill) input.push({type:'skill',name:skill.name,path:skill.path});
    }
    const result = original
      ? await call(fork ? 'thread/fork' : 'thread/resume', { ...policy, threadId: id, cwd: target, excludeTurns: true })
      : await call('thread/start', { ...policy, cwd: target });
    const threadId = result.thread.id;
    if ((original && (threadId === id) === fork) || resolve(result.cwd).toLowerCase() !== resolve(target).toLowerCase()) {
      throw new Error('Codex 未确认指定会话或工作目录，消息未发送。');
    }
    events?.thread(threadId);
    const mcp = await call('mcpServerStatus/list', {threadId});
    if (full) for (const server of mcp.data) {
      const count=Object.keys(server.tools || {}).length;
      events?.stage('MCP · '+server.name+(count ? ' · '+count+' 个工具' : ' · 暂无可用工具'));
    }
    if (result.sandbox.type !== sandboxPolicy.type || (!full && result.sandbox.networkAccess) || result.approvalPolicy !== 'never'
      || (!full && (mcp.nextCursor || mcp.data.some(server => Object.keys(server.tools).length)))) {
      throw new Error('Codex 未进入所选权限模式，消息未发送。');
    }
    let turn;
    if (compact) {
      events?.stage('正在压缩会话上下文');
      await call('thread/compact/start',{threadId});
    } else if (review) {
      events?.stage('正在审查代码变更');
      const target=command.args ? {type:'custom',instructions:command.args} : {type:'uncommittedChanges'};
      ({turn}=await call('review/start',{threadId,target,delivery:'inline'}));
    } else ({turn}=await call('turn/start', {
      threadId, model: model === 'default' ? undefined : model, effort, approvalPolicy: 'never',
      ...(plan && {collaborationMode:{mode:'plan',settings:{model:model==='default'?result.model:model,
        reasoning_effort:effort || result.reasoningEffort || null,developer_instructions:null}}}),
      input: [...input, ...images.map(i => ({ type: 'image', url: 'data:' + i.type + ';base64,' + i.data }))],
      sandboxPolicy,
    }));
    if (!compact && !review) {
      events?.stage(plan?'正在制定计划':'正在处理请求');
      events?.steer?.(steer);
    }
    let answer = '';
    let context;
    const completed = [];
    const commentary = new Set();
    while (true) {
      const { method, params } = await next();
      if (params?.threadId !== threadId || (turn && (params.turnId ?? params.turn?.id) !== turn.id)) continue;
      if (method==='thread/tokenUsage/updated') {
        context=codexUsage(params.tokenUsage);
        events?.context?.(context);
      }
      if (compact && method==='turn/started') turn=params.turn;
      if (method==='item/completed' && params.item.type==='plan') answer=params.item.text;
      if (method==='item/completed' && params.item.type==='exitedReviewMode') answer=params.item.review;
      if (method === 'item/started' || method === 'item/completed') {
        const item=params.item;
        const label={commandExecution:'执行命令',fileChange:'修改文件',webSearch:'搜索网页',
          imageGeneration:'生成图片',imageView:'查看图片',collabAgentToolCall:'协作任务',
          mcpToolCall:'MCP · '+item.server+' / '+item.tool,dynamicToolCall:'工具 · '+item.tool}[item.type];
        if (label) events?.stage(label+' · '+(method==='item/started'?'进行中':
          (['failed','declined'].includes(item.status)||item.exitCode>0?'失败':'完成')));
        if (method==='item/completed' && item.type==='agentMessage' && item.phase==='commentary') events?.stage(item.text);
      }
      if (method === 'item/started' && params.item.phase === 'commentary') commentary.add(params.item.id);
      if (method === 'item/agentMessage/delta' && !commentary.has(params.itemId)) {
        answer += params.delta;
        onDelta(params.delta);
      }
      if (method === 'item/completed' && ['imageGeneration','commandExecution','fileChange'].includes(params.item.type)) {
        completed.push(params.item);
      }
      if (method === 'item/completed' && params.item.type === 'agentMessage' && params.item.phase !== 'commentary') {
        answer = params.item.text;
      }
      if (method === 'turn/completed') {
        events?.steer?.(null);
        if (/retired|model.*(?:not supported|not found|unavailable)/i.test(params.turn.error?.message)) {
          throw new Error('此 Codex 模型已下线或当前账号不可用，请切换模型后重试。');
        }
        if (/quota|usage limit/i.test(params.turn.error?.message)) throw new Error('Codex 模型额度不足，请更换模型或稍后重试。');
        if (params.turn.status !== 'completed') throw new Error('Codex 未完成回复');
        if (compact) answer='已压缩当前会话的上下文。';
        const files = codexOutputs(full ? target : null,answer,completed,undefined,threadId);
        if (!answer && !files.length) throw new Error('Codex 未完成回复');
        // Release our own writer before the next request starts another app-server.
        await call('thread/unsubscribe', { threadId }).catch(() => {});
        if (!context) events?.context?.(await codexHistoryUsage(result.thread));
        return { id: threadId, text: answer, files };
      }
    }
  }, signal, full, plan);
}
