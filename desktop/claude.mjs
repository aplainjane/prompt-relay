import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { isAbsolute } from 'node:path';
import { createInterface } from 'node:readline';

const loginHint = 'Claude Cage 中的 Claude Code 需要重新登录。请在 Cage 内执行 /login，再刷新会话。';
let needsLogin = false;
export function notice() { return needsLogin ? loginHint : ''; }
const sessionId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

// Executed by the guest's Node runtime. Keep transcript files inside the VM.
// The program is constant; mode and UUID are argv, and prompt text is stdin.
async function inCage() {
  const fs = require('node:fs');
  const path = require('node:path');
  const os = require('node:os');
  const { createInterface } = require('node:readline');
  const { spawn } = require('node:child_process');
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

  async function inspect(file, uuid) {
    const messages = [];
    let bytes = 0;
    let title = '';
    let cwd;
    const lines = createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
    try {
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
    } finally {
      lines.close();
    }
    return { title, cwd, messages };
  }

  const summaries = [];
  if (mode === 'list' || mode === 'send') {
    const auth = require('node:child_process').spawnSync('claude', ['auth', 'status'], {
      encoding: 'utf8', timeout: 10000, stdio: ['ignore','pipe','ignore'],
    });
    let loggedIn;
    try { loggedIn = JSON.parse(auth.stdout).loggedIn; } catch {}
    console.log(JSON.stringify({ relayAuthRequired: loggedIn === false }));
    if (mode === 'send' && loggedIn === false) return;
  }
  let cwd;
  if (id || mode === 'list') {
    const projects = fs.existsSync(root) ? fs.readdirSync(root, { withFileTypes: true }) : [];
    for (const project of projects) {
      if (!project.isDirectory()) continue;
      const folder = path.join(root, project.name);
      for (const file of fs.readdirSync(folder, { withFileTypes: true })) {
        if (!file.isFile() || !/^[a-f0-9-]{36}\.jsonl$/i.test(file.name)) continue;
        const uuid = file.name.slice(0, -6);
        if (id && uuid !== id) continue;
        const location = path.join(folder, file.name);
        const item = await inspect(location, uuid);
        if (mode === 'list') {
          if (item.title) summaries.push({ id: uuid, title: item.title, updatedAt: Math.floor(fs.statSync(location).mtimeMs) });
        } else if (mode === 'read') {
          console.log(JSON.stringify({ messages: item.messages }));
          return;
        } else if (item.cwd && path.isAbsolute(item.cwd) &&
                   item.cwd.replace(/[^a-zA-Z0-9]/g, '-') === project.name &&
                   fs.realpathSync(item.cwd) === item.cwd) {
          cwd = item.cwd;
        }
      }
    }
    if (mode === 'list') {
      console.log(JSON.stringify({ summaries }));
      return;
    }
    if (!cwd) throw new Error('Unavailable session');
  }

  if (mode !== 'send') throw new Error('Unsupported operation');
  const options = [
    '--print', '--safe-mode', '--disable-slash-commands', '--strict-mcp-config',
    '--tools', '', '--permission-mode', 'dontAsk', '--permission-prompts', 'none',
    '--no-chrome', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
  ];
  if (id) options.push('--resume', id);
  const cli = spawn('claude', options, { cwd, shell: false, stdio: ['inherit', 'inherit', 'ignore'] });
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
  child.stdin.on('error', () => child.kill());
  child.stdin.end(input);
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.startsWith('{')) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (typeof event.relayAuthRequired === 'boolean') needsLogin = event.relayAuthRequired;
      else onEvent(event);
    }
    const [code] = await closed;
    signal?.throwIfAborted();
    if (timeout.aborted) throw new Error('Claude Cage 响应超时');
    if (mode === 'send' && needsLogin) throw new Error(loginHint);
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

export async function read(id) {
  if (!id) throw new Error('请选择 Claude Cage 会话');
  let messages;
  await invoke('read', id, '', event => { messages = event.messages; });
  if (!Array.isArray(messages)) throw new Error('Claude Cage 会话不可用');
  return messages;
}

export async function send(id, text, onDelta, signal) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('请输入消息');
  let streamed = '';
  let result;
  await invoke('send', id, text, event => {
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
