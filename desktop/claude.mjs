import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';

const loginHint = 'Cage 内的 Claude Desktop Code 会话只读。独立 Claude Code CLI 尚未登录。';
let needsLogin = false;
export function notice() { return needsLogin ? loginHint : 'Desktop Code 会话只读。新会话和 CLI 续聊使用 Cage 内的 Claude Code CLI。'; }
const sessionId = /^(?:local_)?[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

// Executed by the guest's Node runtime. Keep transcript files inside the VM.
// The program is constant; mode and UUID are argv, and user input is JSON on stdin.
async function inCage() {
  const fs = require('node:fs');
  const path = require('node:path');
  const os = require('node:os');
  const { createInterface } = require('node:readline');
  const { spawn, spawnSync } = require('node:child_process');
  const [mode, id] = process.argv.slice(1);
  const root = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');

  function textOf(entry) {
    if (entry.type !== 'user' && entry.type !== 'assistant') return '';
    if (entry.message?.role !== entry.type || entry.isMeta || entry.isSidechain ||
        entry.isCompactSummary || entry.isApiErrorMessage || entry.toolUseResult ||
        entry.parent_tool_use_id || entry.message.model === '<synthetic>') return '';
    const content = entry.message.content;
    if (Array.isArray(content) && content.some(part => part.type === 'tool_result')) return '';
    const text = typeof content === 'string' ? content :
      Array.isArray(content) ? content.filter(part => part.type === 'text').map(part => part.text).join('\n') : '';
    if (/<(?:system-reminder|system_instruction|tool_result|tool_use|command-name|command-message|local-command-[\w-]+|task-notification|teammate-message|ide_[\w-]+|thinking|antml:[\w-]+)\b/i.test(text)) return '';
    return text.trim();
  }

  async function inspect(files) {
    const messages = [];
    let bytes = 0;
    let title = '';
    let cwd;
    for (const { file, uuid } of files) {
      const lines = createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
      for await (const line of lines) {
        let entry;
        try { entry = JSON.parse(line); } catch { continue; }
        if (entry.sessionId !== uuid) continue;
        const text = textOf(entry);
        if (!text) continue;
        if (!title && entry.type === 'user') {
          title = text.replace(/\s+/g, ' ').slice(0, 90);
          cwd = entry.cwd;
          if (mode !== 'read') break;
        }
        const message = { role: entry.type, text: text.slice(0, 160000) };
        messages.push(message);
        bytes += Buffer.byteLength(JSON.stringify(message)) + 1;
        while (messages.length > 500 || bytes > 2000000) {
          bytes -= Buffer.byteLength(JSON.stringify(messages.shift())) + 1;
        }
      }
    }
    return { title, cwd, messages };
  }

  // Cage exposes shared Windows folders as Linux SSHFS mounts. A stale transcript
  // never authorizes a folder that is no longer mounted.
  const shares = [];
  if (mode !== 'read') {
    for (const row of fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n')) {
      if (!row.includes(' - fuse.sshfs ')) continue;
      const dir = row.split(' ')[4].replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));
      if (/^\/[a-z]\//i.test(dir)) shares.push(dir);
    }
  }
  function available(dir) {
    if (!dir || !shares.some(root => dir === root || dir.startsWith(root + '/'))) return false;
    try {
      fs.accessSync(dir, fs.constants.R_OK | fs.constants.X_OK);
      return fs.realpathSync(dir) === dir && fs.statSync(dir).isDirectory();
    } catch {
      return false;
    }
  }

  const summaries = [];
  let loggedIn;
  if (mode === 'list' || mode === 'send') {
    const auth = spawnSync('claude', ['auth', 'status', '--json'], {
      encoding: 'utf8', timeout: 10000, stdio: ['ignore','pipe','ignore'],
    });
    try { loggedIn = JSON.parse(auth.stdout).loggedIn; } catch {}
    console.log(JSON.stringify({ relayAuthRequired: loggedIn !== true }));
    if (mode === 'send' && loggedIn !== true) return;
  }
  const transcripts = new Map();
  const projects = fs.existsSync(root) ? fs.readdirSync(root, { withFileTypes: true }) : [];
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    const folder = path.join(root, project.name);
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      if (!entry.isFile() || !/^[a-f0-9-]{36}\.jsonl$/i.test(entry.name)) continue;
      const uuid = entry.name.slice(0, -6);
      const file = path.join(folder, entry.name);
      transcripts.set(uuid, { uuid, file, project: project.name, updatedAt: Math.floor(fs.statSync(file).mtimeMs) });
    }
  }

  // A Desktop Code session can span several local CLI transcripts. Never
  // infer a match from a title or timestamp, or send to the linked CLI IDs.
  const desktopRoot = path.join(os.homedir(), '.config', 'Claude', 'claude-code-sessions');
  const metadata = fs.existsSync(desktopRoot) ? fs.globSync('*/*/local_*.json', { cwd: desktopRoot }) : [];
  const accounts = new Set(metadata.map(file => path.dirname(file)));
  const desktopIds = new Set();
  for (const relative of metadata) {
    const file = path.join(desktopRoot, relative);
    let meta;
    try {
      if (fs.realpathSync(file) !== file) continue;
      meta = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch { continue; }
    const prior = Array.isArray(meta.priorCliSessionIds) ? meta.priorCliSessionIds : [];
    const refs = new Set([...prior, meta.cliSessionId].filter(Boolean));
    for (const uuid of refs) desktopIds.add(uuid);
    // Without a reliable account selector, avoid exposing an inactive profile.
    if (accounts.size !== 1 || meta.isArchived || path.basename(file, '.json') !== meta.sessionId) continue;
    if (id && id !== meta.sessionId) continue;
    const cwd = typeof meta.cwd === 'string' && path.isAbsolute(meta.cwd) ? meta.cwd : '';
    const project = cwd.replace(/[^a-zA-Z0-9]/g, '-');
    const parts = Array.from(refs, uuid => transcripts.get(uuid))
      .filter(part => part && part.project === project)
      .sort((a, b) => a.updatedAt - b.updatedAt);
    if (mode === 'read') {
      const { messages } = await inspect(parts);
      console.log(JSON.stringify({ messages }));
      return;
    }
    const title = typeof meta.title === 'string' ? meta.title.trim().slice(0, 100) : '';
    summaries.push({
      id: meta.sessionId, title: 'Desktop · ' + (title || '未命名对话'), cwd,
      updatedAt: Number(meta.lastActivityAt || meta.createdAt), readOnly: true,
      note: parts.length ? '这是 Desktop Code 的本地历史片段。请在 Cage 的 Claude Desktop 中继续对话。' :
        '本机只保存了这条会话的标题和项目。请在 Cage 的 Claude Desktop 中查看正文和继续对话。',
    });
  }

  let cwd;
  for (const part of transcripts.values()) {
    if (desktopIds.has(part.uuid) || (id && id !== part.uuid)) continue;
    const item = await inspect([part]);
    if (mode === 'read') {
      console.log(JSON.stringify({ messages: item.messages }));
      return;
    }
    const matched = item.cwd?.replace(/[^a-zA-Z0-9]/g, '-') === part.project;
    const current = matched && available(item.cwd);
    if (item.title) summaries.push({
      id: part.uuid, title: 'CLI · ' + item.title, cwd: matched ? item.cwd : '', updatedAt: part.updatedAt,
      readOnly: !current || !loggedIn,
      note: !current ? '原项目暂时不可用，请在 Cage 中重新挂载。' :
        !loggedIn ? '请在 Cage 的独立 Claude Code 终端执行 /login 后刷新。' : '',
    });
    if (id && current) cwd = item.cwd;
  }
  if (mode === 'list') {
    console.log(JSON.stringify({ summaries }));
    return;
  }
  if (mode === 'read') throw new Error('Unavailable session');
  const defaultDir = process.cwd();
  const directories = new Set(summaries.sort((a, b) => b.updatedAt - a.updatedAt)
    .map(item => item.cwd).filter(available));
  for (const dir of shares) if (available(dir)) directories.add(dir);
  if (mode === 'projects') {
    const projects = Array.from(directories, dir => ({
      cwd: dir, label: path.basename(dir), default: dir === defaultDir,
    }));
    console.log(JSON.stringify({ projects }));
    return;
  }
  if (mode !== 'send') throw new Error('Unsupported operation');
  process.stdin.setEncoding('utf8');
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const prompt = JSON.parse(input);
  if (!id) cwd = prompt.cwd || defaultDir;
  if (!directories.has(cwd) || !available(cwd)) {
    console.log(JSON.stringify({ unavailableProject: true }));
    return;
  }
  const options = [
    '--print', '--safe-mode', '--disable-slash-commands', '--strict-mcp-config',
    '--tools', '', '--permission-mode', 'dontAsk', '--permission-prompts', 'none',
    '--no-chrome', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
  ];
  if (id) options.push('--resume', id);
  const cli = spawn('claude', options, { cwd, shell: false, stdio: ['pipe', 'inherit', 'ignore'] });
  cli.stdin.on('error', () => { process.exitCode = 1; });
  cli.stdin.end(prompt.text);
  for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT']) {
    process.on(signal, () => cli.kill(signal));
  }
  cli.on('error', () => { process.exitCode = 1; });
  cli.on('close', code => { process.exitCode = code ?? 1; });
}

const guestProgram = '(' + inCage.toString() + ')().catch(() => { process.exitCode = 1; })';

async function invoke(mode, id, input, onEvent, signal) {
  const cage = process.env.CAGE_EXE;
  if (!cage || !isAbsolute(cage)) throw new Error('请将 CAGE_EXE 设置为 cage.exe 的绝对路径');
  if (id !== null && (typeof id !== 'string' || !sessionId.test(id))) {
    throw new Error('Claude Cage 会话 ID 无效');
  }
  signal?.throwIfAborted();
  const timeout = AbortSignal.timeout(mode === 'send' ? 300000 : 30000);
  const child = spawn(cage, ['run', 'node', '-e', guestProgram, mode, ...(id ? [id] : [])], {
    shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const closed = once(child, 'close').catch(() => [1]);
  let authRequired = false;
  child.stdin.on('error', () => child.kill());
  child.stdin.end(input);
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.startsWith('{')) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (event.unavailableProject) throw new Error('Cage 项目未挂载或不可用，请在 Cage 中打开项目后刷新');
      if (typeof event.relayAuthRequired === 'boolean') needsLogin = authRequired = event.relayAuthRequired;
      else onEvent(event);
    }
    const [code] = await closed;
    signal?.throwIfAborted();
    if (timeout.aborted) throw new Error('Claude Cage 响应超时');
    if (mode === 'send' && authRequired) throw new Error(loginHint);
    if (code !== 0) throw new Error('Claude Cage 请求失败，请检查环境、登录状态和会话目录');
  } finally {
    lines.close();
    if (child.exitCode === null && !child.killed) child.kill();
  }
}

export async function list() {
  let summaries;
  await invoke('list', null, '', event => { summaries = event.summaries; });
  if (!Array.isArray(summaries)) throw new Error('Claude Cage 会话列表不可用');
  return summaries.filter(item => sessionId.test(item.id)).sort((a, b) => b.updatedAt - a.updatedAt);
}

export async function projects() {
  let directories;
  await invoke('projects', null, '', event => { directories = event.projects; });
  if (!Array.isArray(directories)) throw new Error('Claude Cage 项目列表不可用');
  return directories;
}

export async function read(id) {
  if (!id) throw new Error('请选择 Claude Cage 会话');
  let messages;
  await invoke('read', id, '', event => { messages = event.messages; });
  if (!Array.isArray(messages)) throw new Error('Claude Cage 会话不可用');
  return messages;
}

export async function send(id, text, onDelta, signal, _model, cwd) {
  if (typeof id === 'string' && /^local_/i.test(id)) throw new Error('请在 Claude Desktop 中继续这条会话');
  if (typeof text !== 'string' || !text.trim()) throw new Error('请输入消息');
  let streamed = '';
  let result;
  await invoke('send', id, JSON.stringify({ text, cwd: id ? undefined : cwd }), event => {
    if (event.parent_tool_use_id) return;
    if (event.type === 'result' && !event.is_error) result = event;
    const delta = event.event?.delta;
    if (event.type === 'stream_event' && delta?.type === 'text_delta' && typeof delta.text === 'string') {
      streamed += delta.text;
      onDelta(delta.text);
    }
  }, signal);
  if (!result || !sessionId.test(result.session_id) || (id && id !== result.session_id)) {
    throw new Error('Claude Cage 未确认会话，请刷新记录后检查');
  }
  const answer = result.result || streamed;
  if (typeof answer !== 'string' || !answer) throw new Error('Claude Cage 没有返回正文');
  if (!streamed) onDelta(answer);
  return { id: result.session_id, text: answer };
}
