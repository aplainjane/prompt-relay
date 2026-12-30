import { browserReady } from '../browser/service.mjs';
import { mcpSession, serverName } from '../browser/tools.mjs';
import { cageQuota } from './quota.mjs';
import { claudeUsage } from './context.mjs';
import { claudeCommands, slash } from './commands.mjs';
import { replyFiles } from './replies.mjs';
import { sendLimit } from '../files/attachments.mjs';
import { fileSession, filesServer, sendTool } from '../files/send.mjs';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, win32 } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const modelWindows = new Map();
function rememberWindow(model,limit) {
  if (typeof model==='string' && model && Number.isSafeInteger(limit) && limit>0) modelWindows.set(model,limit);
}
const loginHint = '请在电脑上运行 cage login，完成 Claude Code 授权后刷新。';
let needsLogin = false;
export function notice() { return needsLogin ? loginHint : ''; }
const sessionId = /^(?:local_)?[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function isCliEntry(value) {
  return value === 'cli' || value === 'sdk-cli';
}

// Read the guest's transcripts by Claude UUID. The workbench's own record IDs
// cannot be used with --resume, and Desktop may own several transcript segments.
export async function inCage(isCliEntry, sendTool) {
  const fs = require('node:fs');
  const path = require('node:path');
  const os = require('node:os');
  const { createInterface } = require('node:readline');
  const [mode, selected, id, cursor] = process.argv.slice(1);
  const newTitle=mode==='rename' ? JSON.parse(fs.readFileSync(0,'utf8')).title : null;
  if (mode==='rename' && (!id || typeof newTitle!=='string' || !newTitle.trim() ||
      newTitle.length>100 || /[\x00-\x1f\x7f]/.test(newTitle))) throw new Error('Invalid rename');
  const legacy = path.join(os.homedir(), '.claude', 'projects');
  let active;
  if (selected && fs.existsSync(selected)) {
    const real = fs.realpathSync(selected);
    const rel = path.relative(os.homedir(), real);
    if (real === legacy || /^\.local\/share\/(?:workbench|cage)\/claude-accounts\/[a-f0-9]{24}\/config\/projects$/.test(rel)) {
      active = real;
    }
  }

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
    return text.trim() || (entry.type === 'assistant' && Array.isArray(content) &&
      content.some(p => ['image','document'].includes(p.type) && p.source?.type === 'base64') ? '附件' : '');
  }

  // Finds the title and folder. A session started by another program is left out.
  async function inspect(file, uuid) {
    const input = fs.createReadStream(file);
    const lines = createInterface({ input, crlfDelay: Infinity });
    try {
      for await (const line of lines) {
        let entry;
        try { entry = JSON.parse(line); } catch { continue; }
        if (entry.sessionId !== uuid || entry.type !== 'user') continue;
        if (!isCliEntry(entry.entrypoint)) return;
        const text = textOf(entry);
        if (text) return { title: text.replace(/\s+/g, ' ').slice(0, 90), cwd: entry.cwd };
      }
    } finally {
      lines.close();
      input.destroy();
    }
  }

  // Transcripts can reach hundreds of megabytes, so pages are read from the end.
  function* linesBefore(fd, end) {
    const block = 1024 * 1024;
    let rest = [];
    while (end > 0) {
      const start = Math.max(0, end - block);
      const chunk = Buffer.alloc(end - start);
      let tail = fs.readSync(fd, chunk, 0, chunk.length, start);
      while (tail > 0) {
        const newline = chunk.lastIndexOf(10, tail - 1);
        if (newline < 0) break;
        yield { start: start + newline + 1, line: Buffer.concat([chunk.subarray(newline + 1, tail), ...rest]).toString() };
        rest = [];
        tail = newline;
      }
      if (tail > 0) rest.unshift(chunk.subarray(0, tail));
      end = start;
    }
    if (rest.length) yield { start: 0, line: Buffer.concat(rest).toString() };
  }

  function messageOf(entry, text) {
    const message = { role: entry.type, text: text.slice(0, 160000) };
    if (entry.type === 'user' && Array.isArray(entry.message.content) && !text.includes('[Relay files ')) {
      const images = [];
      let remaining = 8 * 1024 * 1024;
      for (const part of entry.message.content) {
        const src = part.source;
        if (part.type !== 'image' || src?.type !== 'base64' || typeof src.data !== 'string' ||
            src.data.length > remaining || !/^image\/(png|jpeg|webp)$/.test(src.media_type)) continue;
        images.push({ name:'image-' + (images.length + 1) + '.' + src.media_type.slice(6), type:src.media_type, data:src.data });
        remaining -= src.data.length;
      }
      if (images.length) message.files = images;
    }
    if (entry.type === 'assistant' && Array.isArray(entry.message.content)) {
      message.blocks = entry.message.content.filter(p => ['image','document'].includes(p.type) && p.source?.type === 'base64');
    }
    if (Buffer.byteLength(JSON.stringify(message))>9900000) {
      delete message.blocks;
      delete message.files;
    }
    return message;
  }

  // segments are the transcript files of one session, oldest first. The cursor is a segment and a byte offset.
  function readBack(segments) {
    const messages = [];
    const [from, offset] = cursor ? cursor.split('.').map(Number) : [segments.length - 1];
    if (!segments[from]) throw new Error('Invalid cursor');
    let bytes = 0, position, lastUsage, usageDone = Boolean(cursor);
    // Files sent with the workbench tool belong to the reply that follows the call,
    // or to the one before it if the turn ended there.
    const results = new Map();
    let unplaced = [];
    // Pages begin with a question so that a turn is not split, unless the turn is very long.
    const full = () => messages.length >= 40 || (messages.length >= 10 && messages[0].role === 'user');
    for (let segment = from; segment >= 0; segment--) {
      const { file, uuid } = segments[segment];
      const fd = fs.openSync(file, 'r');
      try {
        const size = fs.fstatSync(fd).size;
        for (const { start, line } of linesBefore(fd, segment === from && cursor ? Math.min(offset, size) : size)) {
          let entry;
          try { entry = JSON.parse(line); } catch { continue; }
          if (entry.sessionId !== uuid || entry.isSidechain || entry.parent_tool_use_id) continue;
          if (!usageDone && uuid === id) {
            if (entry.subtype === 'compact_boundary') usageDone = true;
            else if (entry.type === 'assistant' && entry.message?.usage && !entry.isApiErrorMessage &&
                entry.message.model !== '<synthetic>') {
              lastUsage = { model:entry.message.model, usage:entry.message.usage };
              usageDone = true;
            }
          }
          if (!full() && Array.isArray(entry.message?.content)) {
            for (const part of [...entry.message.content].reverse()) {
              if (entry.type === 'user' && part.type === 'tool_result' && !part.is_error) {
                const body = Array.isArray(part.content) ? part.content.map(p => p.text || '').join('\n') : String(part.content || '');
                const key = /\n\[Relay files ([a-f0-9]{32})\]\s*$/.exec(body)?.[1];
                if (key) results.set(part.tool_use_id, { key, reply:messages[0]?.role === 'assistant' && messages[0] });
              }
              if (entry.type !== 'assistant' || part.type !== 'tool_use' || part.name !== sendTool || !results.has(part.id)) continue;
              const { key, reply } = results.get(part.id);
              if (reply) reply.sent = [key, ...(reply.sent || [])];
              else unplaced.unshift(key);
            }
          }
          const text = textOf(entry);
          if (!text) continue;
          const message = messageOf(entry, text);
          bytes += Buffer.byteLength(JSON.stringify(message)) + 1;
          if (messages.length && (full() || bytes > 10000000)) return { messages, nextCursor:position, lastUsage };
          if (unplaced.length && message.role === 'assistant') {
            message.sent = unplaced;
            unplaced = [];
          }
          messages.unshift(message);
          position = segment + '.' + start;
        }
      } finally { fs.closeSync(fd); }
    }
    return { messages, nextCursor:null, lastUsage };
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

  // Follow Cage's live registry, including idle and paused clients. A failed
  // probe permits viewing history but never authorizes a second writer.
  function liveIds() {
    const { spawnSync } = require('node:child_process');
    const run = spawnSync('claude', ['agents', '--json'], {
      env: { ...process.env, CLAUDE_CONFIG_DIR: path.dirname(active) },
      timeout: 10000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (run.status !== 0) return null;
    try {
      const ids = new Set();
      for (const row of JSON.parse(run.stdout)) {
        if (!Number.isInteger(row.pid) || row.pid <= 0 || !row.sessionId) return null;
        try {
          const stat = fs.readFileSync('/proc/' + row.pid + '/stat', 'utf8');
          if (!/[ZXx]/.test(stat[stat.lastIndexOf(') ') + 2])) ids.add(row.sessionId);
        } catch (error) {
          if (error.code !== 'ENOENT') return null;
        }
      }
      return ids;
    } catch { return null; }
  }

  function customTitle(file,uuid) {
    const fd=fs.openSync(file,'r');
    try {
      // A single tool result may be larger than the tail. Scan backwards,
      // overlapping blocks so a title record can straddle the boundary.
      const size=fs.fstatSync(fd).size, block=128*1024;
      const buf=Buffer.alloc(Math.min(block+4096,size));
      for (let end=size;end>0;end-=block) {
        const start=Math.max(0,end-block);
        const count=fs.readSync(fd,buf,0,Math.min(buf.length,size-start),start);
        const part=buf.subarray(0,count);
        if (!part.includes('"custom-title"')) continue;
        for (const line of part.toString().split('\n').reverse()) {
          if (!line.includes('"custom-title"')) continue;
          try {
            const item=JSON.parse(line);
            if (item.type==='custom-title' && item.sessionId===uuid && typeof item.customTitle==='string') return item.customTitle;
          } catch {}
        }
      }
    } finally { fs.closeSync(fd); }
  }
  function idle(uuid) {
    const live=liveIds();
    if (live && !live.has(uuid)) return true;
    console.log(JSON.stringify({busy:true}));
    return false;
  }
  const summaries = [];
  const files = new Map();
  if (active) {
    for (const project of fs.readdirSync(active, { withFileTypes: true })) {
      if (!project.isDirectory()) continue;
      const folder = path.join(active, project.name);
      for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
        if (!entry.isFile() || !/^[a-f0-9-]{36}\.jsonl$/i.test(entry.name)) continue;
        const uuid = entry.name.slice(0, -6);
        const file = path.join(folder, entry.name);
        files.set(uuid, files.has(uuid) ? null : { file, project: project.name });
      }
    }
  }
  const desktopRoot = path.join(os.homedir(), '.config', 'Claude', 'claude-code-sessions');
  const metadata = active && fs.existsSync(desktopRoot) ? fs.globSync('*/*/local_*.json', { cwd: desktopRoot }) : [];
  const singleProfile = new Set(metadata.map(f => path.dirname(f))).size === 1;
  const owners = new Map();
  const desktop = [];
  for (const relative of metadata) {
    const file = path.join(desktopRoot, relative);
    let meta;
    try {
      if (fs.realpathSync(file) !== file) continue;
      meta = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch { continue; }
    const prior = Array.isArray(meta.priorCliSessionIds) ? meta.priorCliSessionIds : [];
    const refs = [...new Set([...prior, meta.cliSessionId].filter(Boolean))];
    for (const ref of refs) owners.set(ref, (owners.get(ref) || 0) + 1);
    if (singleProfile && !meta.isArchived && path.basename(relative, '.json') === meta.sessionId &&
        typeof meta.cwd === 'string' && path.isAbsolute(meta.cwd)) {
      desktop.push({ meta, refs, metadataFile:file });
    }
  }

  function add(row, resumable) {
    const mounted = available(row.cwd);
    row.readOnly = !resumable || !mounted;
    if (!resumable) row.note = '未找到当前会话段，仅可查看历史。';
    else if (!mounted) row.note = '原项目暂时不可用，请在 Cage 中重新挂载。';
    summaries.push(row);
  }
  for (const { meta, refs, metadataFile } of desktop) {
    const project = meta.cwd.replace(/[^a-zA-Z0-9]/g, '-');
    const matching = refs.filter(ref => owners.get(ref) === 1 && files.get(ref)?.project === project);
    if (!matching.length) continue;
    const current = matching.includes(meta.cliSessionId);
    // Pin the UI to the exact current UUID. If Desktop rotates it while
    // the page is open, the old UUID disappears on revalidation.
    const key = current ? meta.cliSessionId : meta.sessionId;
    if (id && id !== key) continue;
    const selectedId = current ? key : matching.at(-1);
    const { file } = files.get(selectedId);
    if (mode==='rename') {
      if (!idle(selectedId)) return;
      const original=fs.readFileSync(metadataFile,'utf8');
      if (JSON.stringify(JSON.parse(original))!==JSON.stringify(meta)) throw new Error('Session changed');
      const temp=metadataFile+'.'+require('node:crypto').randomUUID()+'.tmp';
      fs.writeFileSync(temp,JSON.stringify({...meta,title:newTitle}),{flag:'wx',mode:0o600});
      try {
        if (fs.readFileSync(metadataFile,'utf8')!==original) throw new Error('Session changed');
        fs.renameSync(temp,metadataFile);
      } finally { fs.rmSync(temp,{force:true}); }
      console.log(JSON.stringify({prefix:'Desktop · ',title:JSON.parse(fs.readFileSync(metadataFile,'utf8')).title}));
      return;
    }
    if (mode === 'read') {
      console.log(JSON.stringify(readBack(matching.map(ref=>({file:files.get(ref).file,uuid:ref})))));
      return;
    }
    const title = typeof meta.title === 'string' && meta.title.trim() || '未命名对话';
    add({ id: key, title: 'Desktop · ' + title.slice(0,100), cwd: meta.cwd,
      updatedAt: Math.max(Number(meta.lastActivityAt) || 0, fs.statSync(file).mtimeMs),
      note: '通过 Claude Code 接续当前记录，Desktop 窗口可能不会同步显示。' }, current);
  }
  for (const [uuid, record] of files) {
    if (!record || owners.has(uuid) || (id && id !== uuid)) continue;
    const item = await inspect(record.file, uuid);
    if (!item) continue;
    if (mode==='rename') {
      if (!idle(uuid)) return;
      if (fs.realpathSync(record.file)!==record.file || fs.statSync(record.file).nlink!==1) throw new Error('Ambiguous file');
      const entry=JSON.stringify({type:'custom-title',customTitle:newTitle,sessionId:uuid});
      const fd=fs.openSync(record.file,fs.constants.O_RDWR|fs.constants.O_APPEND|fs.constants.O_NOFOLLOW);
      try {
        const last=Buffer.alloc(1);
        fs.readSync(fd,last,0,1,fs.fstatSync(fd).size-1);
        fs.writeFileSync(fd,(last[0]===10?'':'\n')+entry+'\n');
      } finally { fs.closeSync(fd); }
      console.log(JSON.stringify({prefix:'CLI · ',title:customTitle(record.file,uuid)}));
      return;
    }
    if (mode === 'read') {
      console.log(JSON.stringify(readBack([{file:record.file,uuid}])));
      return;
    }
    const matched = item.cwd?.replace(/[^a-zA-Z0-9]/g, '-') === record.project;
    add({ id: uuid, title: 'CLI · ' + (customTitle(record.file,uuid) || item.title), cwd: matched ? item.cwd : '',
      updatedAt: fs.statSync(record.file).mtimeMs }, true);
  }
  if (mode !== 'list') throw new Error('Unavailable session');
  if (active && summaries.length) {
    const running = liveIds();
    for (const row of summaries) {
      if (!row.readOnly && (!running || running.has(row.id))) {
        row.readOnly = true;
        row.note = running ? '会话正被占用，请先退出 Desktop 或终端中的这条会话，再刷新。' : '暂时无法确认会话占用状态，请稍后刷新。';
      }
    }
  }
  const directories = new Set(shares.filter(available));
  for (const item of summaries) if (available(item.cwd)) directories.add(item.cwd);
  console.log(JSON.stringify({ summaries, directories: [...directories] }));
}

const guestProgram = '(' + inCage.toString() + ')(' + isCliEntry.toString() + ',' + JSON.stringify(sendTool) + ').catch(() => { process.exitCode = 1; })';

function executable() {
  const file = process.env.CAGE_EXE;
  if (!file || !isAbsolute(file)) throw new Error('请将 CAGE_EXE 设置为 cage.exe 的绝对路径');
  return file;
}

async function query(args, signal, input, options) {
  const command = execute(executable(), args, {
    windowsHide: true, timeout: 30000, signal, maxBuffer: 12 * 1024 * 1024, ...options,
  });
  if (input) {
    command.child.stdin.on('error',()=>{});
    command.child.stdin.end(JSON.stringify(input));
  }
  const {stdout}=await command;
  // Some releases print resource notices before the JSON object.
  return JSON.parse(stdout.slice(stdout.indexOf('{')));
}

// Opening a session follows the list, which has just looked up the signed-in account.
let known = {};
async function recentProfile(signal) {
  return known.until > Date.now() ? known.directory : profile(signal);
}
async function profile(signal) {
  known = {};
  try {
    const auth = await query(['claude', 'auth', 'status', '--json'], signal);
    if (auth.loggedIn === true && typeof auth.projectsDirectory === 'string' &&
        auth.projectsDirectory.startsWith('/')) {
      known = {directory:auth.projectsDirectory,until:Date.now() + 120000};
      return auth.projectsDirectory;
    }
  } catch {
    signal?.throwIfAborted();
  }
  return '';
}

async function guest(mode, id, directory, signal, cursor) {
  if (id != null && (typeof id !== 'string' || !sessionId.test(id))) throw new Error('Claude Cage 会话 ID 无效');
  try {
    return await query(['run', 'node', '-e', guestProgram, mode, directory || '-', ...(id ? [id] : []),...(cursor?[cursor]:[])], signal);
  } catch {
    signal?.throwIfAborted();
    throw new Error('无法读取 Cage 虚拟机中的会话，请检查环境是否已启动。');
  }
}

// Reads one file that exists only inside the virtual machine, for example under /tmp.
const fileProgram = 'const fs=require("node:fs");const [file,max]=process.argv.slice(1);let out={};'+
  'try{const s=fs.statSync(file);if(s.isFile())out={bytes:s.size,data:s.size>max?"":fs.readFileSync(file).toString("base64")}}catch{}'+
  'console.log(JSON.stringify(out))';
function guestFile(path,signal) {
  return query(['run','node','-e',fileProgram,path,String(sendLimit)],signal,undefined,{timeout:60000,maxBuffer:sendLimit * 1.5});
}

// A project launch can automatically share its cwd. Accept only an existing
// host folder already registered in Cage AND mounted in the guest.
export function sharedDirectory(guestPath, roots) {
  if (!/^\/[a-z]\/[^\\:\0]+$/i.test(guestPath) ||
      guestPath.slice(3).split('/').some(s => !s || s === '.' || s === '..' || /[. ]$/.test(s))) return;
  const local = win32.normalize(guestPath[1] + ':' + guestPath.slice(2));
  if (!roots.some(root => {
    const rel = win32.relative(root, local);
    return rel !== '..' && !rel.startsWith('..\\') && !win32.isAbsolute(rel);
  })) return;
  try {
    if (realpathSync.native(local).toLowerCase() === local.toLowerCase() && statSync(local).isDirectory()) return local;
  } catch { /* The project may have been unmounted. */ }
}

async function approvedRoots(signal) {
  const response = await query(['agent', 'request', 'GET', '/api/mobile/cli/projects'], signal);
  const { http_status, body } = response.data || {};
  if (http_status !== 200 || !body?.ready || !Array.isArray(body.projects)) throw new Error('Cage 共享项目尚未就绪。');
  return body.projects.flatMap(p => [p.path, ...(p.folders || [])]).filter(dir =>
    typeof dir === 'string' && /^[a-z]:[\\/].+/i.test(dir));
}

export async function inventory(signal) {
  const directory = await profile(signal);
  needsLogin = !directory;
  const { summaries, directories } = await guest('list', null, directory, signal);
  const roots = await approvedRoots(signal);
  const hosts = new Map();
  for (const dir of directories) {
    const host = sharedDirectory(dir, roots);
    if (host) hosts.set(dir, host);
  }
  const sessions = summaries.filter(row => sessionId.test(row.id)).sort((a, b) => b.updatedAt - a.updatedAt);
  for (const row of sessions) {
    if (!row.readOnly && !hosts.has(row.cwd)) {
      row.readOnly = true;
      row.note = '原项目不在 Cage 当前共享的目录中。';
    }
  }
  const preferred = sessions.find(row => !row.readOnly)?.cwd || hosts.keys().next().value;
  const projects = Array.from(hosts.keys(), cwd => ({ cwd, default: cwd === preferred }));
  return { sessions, projects, hosts, loggedIn: Boolean(directory) };
}

export async function rename(id,title,signal) {
  if (!sessionId.test(id)) throw new Error('Claude 会话编号无效。');
  const dir=await profile(signal);
  if (!dir) throw new Error(loginHint);
  const result=await query(['run','node','-e',guestProgram,'rename',dir,id],signal,{title}).catch(()=>{
    signal?.throwIfAborted();
    throw new Error('无法更新 Cage 会话名称，请检查虚拟机并刷新列表。');
  });
  if (result.busy) throw new Error('请先关闭正在占用这条会话的 Claude 客户端，再重试。');
  if (result.title!==title) throw new Error('Claude 未确认新标题，请刷新列表。');
  return result.prefix+result.title;
}

export async function read(id) {
  return (await readPage(id)).messages;
}
export async function readPage(id,cursor,signal) {
  if (!id) throw new Error('请选择 Claude Cage 会话');
  if (cursor && !/^\d{1,4}\.\d{1,15}$/.test(cursor)) throw new Error('历史分页参数有误。');
  const { messages,nextCursor,lastUsage } = await guest('read', id, await recentProfile(signal),signal,cursor);
  if (!Array.isArray(messages)) throw new Error('Claude Cage 会话不可用');
  return {messages:messages.map(({blocks,...row}) => blocks?.length ? {...row, files:replyFiles(blocks)} : row),nextCursor,
    context:claudeUsage(lastUsage?.usage,modelWindows.get(lastUsage?.model))};
}

export function resolveTurn({ sessions, hosts, loggedIn }, id, cwd) {
  if (!loggedIn) throw new Error(loginHint);
  if (id != null) {
    const row = sessions.find(item => item.id === id);
    if (!row || !sessionId.test(id)) throw new Error('请刷新后重新选择可用的会话。');
    if (row.readOnly || id.startsWith('local_')) throw new Error(row.note || '该记录仅可查看。');
    cwd = row.cwd;
  }
  const host = hosts.get(cwd);
  if (!host) throw new Error('Cage 项目未挂载，请刷新并重新选择项目。');
  const expected = id ?? randomUUID();
  return { expected, host, options: [id ? '--resume' : '--session-id', expected] };
}

export async function quota(signal, force = false) {
  const {data} = await query(['agent','request','GET','/api/claude-accounts'],signal);
  if (data?.http_status !== 200) throw new Error();
  const body=data.body;
  const account=body.accounts?.find(a=>a.id && a.id===body.default_account);
  // GET is a snapshot. Ask Cage to check its own account inside the guest.
  if (!account || (!force && (body.scheduling?.manual_usage_only ||
      Date.now()/1000 - (account.usage_checked_at || 0) < 60))) return cageQuota(body);
  try {
    const result=await query(['agent','call','claude-accounts.change','--input','-'],signal,
      {action:'refresh',id:account.id});
    if (result.status==='completed' && result.data?.accounts) return cageQuota(result.data);
  } catch { /* Keep the observation time of the last snapshot. */ }
  return cageQuota(body,true);
}

async function initialize(host,signal,onModels) {
  // Initialize the CLI's control channel without creating a chat or sending a prompt.
  const mode=host ? ['--setting-sources','user,project','--settings',JSON.stringify({disableAllHooks:true,
    env:{CLAUDE_CODE_DISABLE_CLAUDE_AI_MCP:'1'}})] : ['--safe-mode'];
  const child = spawn(executable(), ['claude','--print',...mode,
    '--strict-mcp-config','--tools','','--permission-mode','dontAsk','--no-chrome','--no-session-persistence',
    '--input-format','stream-json','--output-format','stream-json','--verbose'],
    { cwd:host,signal,windowsHide:true, timeout:15000, stdio:['pipe','pipe','ignore'] });
  const lines = createInterface({ input:child.stdout, crlfDelay:Infinity });
  child.on('error', () => lines.close());
  child.stdin.on('error', () => child.kill());
  child.stdin.write(JSON.stringify({ type:'control_request', request_id:'relay-models',
    request:{ subtype:'initialize' } }) + '\n');
  let catalog,windowTimer;
  try {
    for await (const line of lines) {
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (event.type==='control_response' && event.response?.request_id==='relay-window') {
        const info=event.response.response;
        rememberWindow(info?.model,info?.maxTokens);
        break;
      }
      const rows = event.response?.response?.models;
      if (event.type === 'control_response' && Array.isArray(rows) && rows.length) {
        const commands=event.response.response.commands || [];
        catalog={commands:claudeCommands(commands,host ? commands : []),
          models:rows.map(m => ({ id:m.value, label:m.value === 'default' ? '默认模型' : m.displayName,
            efforts:m.supportsEffort ? m.supportedEffortLevels : [] }))};
        if (!onModels) break;
        onModels(catalog.models);
        // Ask the existing safe-mode process for its own model's window only.
        // No session resume, additional model turn or hard-coded model sizes.
        windowTimer=setTimeout(()=>lines.close(),4500);
        child.stdin.end(JSON.stringify({type:'control_request',request_id:'relay-window',
          request:{subtype:'get_context_usage'}})+'\n');
      }
    }
  } finally {
    clearTimeout(windowTimer);
    lines.close();
    if (child.exitCode === null) child.kill();
  }
  if (catalog) return catalog;
  return {commands:[],models:['Sonnet', 'Opus', 'Haiku', 'Fable'].map(label => ({ id: label.toLowerCase(), label: 'Claude ' + label }))};
}

export function models() {
  // The optional context query must not delay the model picker.
  return new Promise((resolve,reject)=>{
    initialize(undefined,undefined,resolve).then(catalog=>resolve(catalog.models),reject);
  });
}
export async function commands(cwd,signal) {
  const {hosts}=await inventory(signal);
  const host=hosts.get(cwd);
  if (!host) throw new Error('请先挂载 Cage 工作目录。');
  return (await initialize(host,signal)).commands;
}

// Only signed full-access tasks may enable native tools and configured MCP servers.
export function claudeTools(access,command=false) {
  if (access==='full') return ['--tools','default','--permission-mode','bypassPermissions',
    '--settings',JSON.stringify({disableAllHooks:true}),'--permission-prompts','none'];
  return ['--safe-mode','--strict-mcp-config',...(command?[]:['--disable-slash-commands']),'--tools','','--permission-mode','dontAsk',
    '--permission-prompts','none','--no-chrome'];
}

// A follow-up interrupts the current step, so Claude must not read that as a refusal or drop the task.
const followUps='The user can send follow-up messages while you work. The step in progress is then interrupted so that you read the message at once. '+
  'An interrupted or rejected tool call directly before a follow-up is not a refusal. Handle the follow-up first. Unless it cancels or replaces the task, '+
  'then continue the original task, checking what the interrupted step completed before repeating it.';

export async function send(id, text, onDelta, signal, model = 'default', cwd, fork, access, images = [], effort, events) {
  if (typeof text !== 'string' || !text.trim()) throw new Error('请输入消息');
  const { expected, host, options } = resolveTurn(await inventory(signal), id, cwd);
  const {name}=slash(text);
  const command=name && (await initialize(host,signal)).commands.find(row=>row.name===name);
  if (command?.full && access!=='full') throw new Error('使用 Claude 自定义指令前请先开启完全访问。');
  if (command && images.length) throw new Error('Claude 快捷指令请与图片分开发送。');
  const args = [
    'claude', '--print', ...claudeTools(access,!!command),
    '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    ...options,
  ];
  if (model !== 'default') args.push('--model', model);
  if (effort) args.push('--effort', effort);
  args.push('--append-system-prompt',followUps,'--input-format','stream-json','--replay-user-messages');
  // Claude runs inside the Cage VM. Its browser and file calls travel over this process, not over a network port.
  const browsing=access==='full' && browserReady();
  const servers=access==='full' ? [filesServer,...(browsing ? [serverName] : [])] : [];
  if (servers.length) args.push('--mcp-config',JSON.stringify({mcpServers:Object.fromEntries(servers.map(name=>[name,{type:'sdk',name}]))}));
  const timeout = AbortSignal.timeout(7200000);
  events?.thread(expected);
  events?.stage('正在连接 Claude Code');
  const child = spawn(executable(), args, {
    cwd: host, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const closed = once(child, 'close').catch(() => [1]);
  let errorOutput = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { errorOutput = (errorOutput + chunk).slice(-3000); });
  child.stdin.on('error', () => child.kill());
  // Claude Code may fold more input into this turn or run it after the first result.
  // Keep stdin open until it has replayed all submitted user messages.
  const pending=new Map();
  let interrupting=false;
  function submit(value, pictures=[]) {
    if (signal?.aborted || !child.stdin.writable) throw new Error('Claude Code 会话已关闭。');
    const uuid=randomUUID();
    const content=pictures.map(i=>({type:'image',source:{type:'base64',media_type:i.type,data:i.data}}));
    content.push({type:'text',text:value});
    // Claude Code replays a message when it starts reading it. Only then is it delivered.
    const read=Promise.withResolvers();
    read.promise.catch(()=>{});
    pending.set(uuid,read);
    child.stdin.write(JSON.stringify({type:'user',uuid,message:{role:'user',content:command ? value : content}})+'\n',error=>{
      if (error) read.reject(new Error('Claude Code 未收到消息。'));
    });
    return read.promise;
  }
  function followUp(value) {
    if (signal?.aborted || !child.stdin.writable) throw new Error('Claude Code 会话已关闭。');
    // Without the interrupt, a message waits until the running tool returns.
    interrupting=true;
    child.stdin.write(JSON.stringify({type:'control_request',request_id:'relay-interrupt-'+randomUUID(),request:{subtype:'interrupt'}})+'\n');
    events?.stage('正在转达补充指令');
    const timer=AbortSignal.timeout(30000);
    return Promise.race([submit(value),new Promise((_,reject)=>timer.addEventListener('abort',
      ()=>reject(new Error('Claude Code 还没有读到补充指令，请稍后查看会话。')),{once:true}))]);
  }
  const ended=new AbortController();
  child.once('close',()=>ended.abort());
  const files = [];
  const handlers=new Map([[serverName,mcpSession(undefined,ended.signal)],
    [filesServer,fileSession(expected,files,path=>guestFile(path,ended.signal))]]);
  async function serveTools({request_id,request}) {
    if (request?.subtype!=='mcp_message' || !servers.includes(request.server_name)) return;
    const serve=handlers.get(request.server_name);
    // Notifications also need an acknowledgement on this transport.
    const answer=await serve(request.message) ?? {jsonrpc:'2.0',result:{},id:0};
    if (child.stdin.writable) child.stdin.write(JSON.stringify({type:'control_response',
      response:{subtype:'success',request_id,response:{mcp_response:answer}}})+'\n');
  }
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let streamed = '';
  let result;
  let lastMessage;
  let segment='';
  const answers=[];
  try {
    submit(text,images);
    if (!command) events?.steer?.(followUp);
    for await (const line of lines) {
      if (!line.startsWith('{')) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      if (event.type==='control_request') { serveTools(event); continue; }
      if (event.parent_tool_use_id || event.session_id !== expected) continue;
      if (event.type==='user' && event.isReplay && pending.has(event.uuid)) {
        pending.get(event.uuid).resolve();
        pending.delete(event.uuid);
        if (!pending.size) interrupting=false;
      }
      if (event.type === 'system' && event.subtype === 'init') {
        if (access==='full') {
          const connected=event.mcp_servers?.some(s=>s.name==='computer' && s.status==='connected');
          events?.stage('Claude Code · '+(event.tools?.length || 0)+' 个工具 · computer '+(connected?'已连接':'未连接'));
        } else events?.stage('正在生成回复');
      }
      if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
        if (event.message.usage && event.message.model!=='<synthetic>') {
          lastMessage=event.message;
          events?.context?.(claudeUsage(lastMessage.usage,modelWindows.get(lastMessage.model)));
        }
        replyFiles(event.message.content,files);
        for (const b of event.message.content) if (b.type==='tool_use') {
          segment='';
          events?.stage('调用 · '+b.name);
        }
      }
      if (event.type==='user' && Array.isArray(event.message?.content)) {
        for (const b of event.message.content) if (b.type==='tool_result') events?.stage(b.is_error?'工具调用失败':'工具执行完成');
      }
      if (event.type === 'result') {
        result=event;
        if (lastMessage) {
          const {model,usage}=lastMessage;
          rememberWindow(model,event.modelUsage?.[model]?.contextWindow);
          events?.context?.(claudeUsage(usage,modelWindows.get(model)));
        }
        // The interrupted part ends with its own error result. The follow-up comes next.
        const interrupted=event.is_error && interrupting && pending.size>0;
        if (!event.is_error && event.result) answers.push(event.result);
        else if (interrupted && segment.trim()) answers.push(segment.trim());
        segment='';
        if (!pending.size || (event.is_error && !interrupted)) {
          events?.steer?.(null);
          child.stdin.end();
        } else onDelta('\n\n');
      }
      const delta = event.event?.delta;
      if (event.type === 'stream_event' && delta?.type === 'text_delta' && typeof delta.text === 'string') {
        streamed += delta.text;
        segment += delta.text;
        onDelta(delta.text);
      }
    }
    const [code] = await closed;
    signal?.throwIfAborted();
    if (timeout.aborted) throw new Error('Claude Cage 响应超时');
    if (code !== 0 || !result || result.is_error || pending.size) {
      if (/需要.*登录|cage login|not logged in|oauth|authentication_error/i.test(errorOutput + (result?.result || ''))) {
        throw new Error(loginHint);
      }
      throw new Error('Cage 未完成回复，请检查账号、额度和会话状态。');
    }
    const answer = answers.join('\n\n') || streamed;
    if (typeof answer !== 'string' || (!answer && !files.length)) throw new Error('Claude Cage 没有返回正文');
    if (!streamed) onDelta(answer);
    return { id: expected, text: answer, files };
  } finally {
    for (const read of pending.values()) read.reject(new Error('任务已结束，补充指令没有送达。'));
    lines.close();
    if (child.exitCode === null && !child.killed) child.kill();
  }
}
