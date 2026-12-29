import { openSync, closeSync, fstatSync, readSync, realpathSync, lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, win32 } from 'node:path';
import MarkdownIt from 'markdown-it';
import { imageType } from '../files/attachments.mjs';
import { localDirectory } from '../projects.mjs';

const md = new MarkdownIt();
const limit = 6 * 1024 * 1024;

// Only consume inline data from assistant content blocks, never resource URIs or tool inputs.
export function replyFiles(blocks, files = [], max = limit) {
  let left = Math.min(max,limit) - files.reduce((n, f) => n + Buffer.byteLength(f.data, 'base64'), 0);
  for (const block of blocks) {
    if (files.length >= 5 || left <= 0) break;
    if (!['image','imageGeneration','document','file','resource'].includes(block?.type)) continue;
    const src = block.resource ?? block.source ?? block;
    const raw = block.type === 'imageGeneration' ? block.result : src.data ?? src.blob;
    if (typeof raw !== 'string' || !raw || raw.length > Math.ceil(left/3)*4 + 100) continue;
    const data = raw.replace(/^data:image\/(?:png|jpeg|webp);base64,/, '');
    const bytes = Buffer.from(data, 'base64');
    if (!bytes.length || bytes.length > left || bytes.toString('base64') !== data || files.some(f => f.data === data)) continue;
    const type = imageType(bytes);
    if (!type && (block.type === 'image' || block.type === 'imageGeneration')) continue;
    const ext = type?.slice(6) || (bytes.toString('ascii',0,5) === '%PDF-' ? 'pdf' : 'bin');
    const name = [block.name, block.title, src.name].find(n => typeof n === 'string' &&
      n.length <= 200 && n.trim() && !/[\\/:*?"<>|\x00-\x1f]/.test(n) && !/^[. ]|[. ]$/.test(n));
    files.push({ name: name || 'output-' + (files.length + 1) + '.' + ext, type:type || 'application/octet-stream', data });
    left -= bytes.length;
  }
  return files;
}

function linkedFiles(text) {
  const links = new Set();
  for (const token of md.parse(text, {})) {
    for (const part of token.children || []) {
      if (part.type !== 'link_open' && part.type !== 'image') continue;
      const href = part.attrGet(part.type === 'image' ? 'src' : 'href');
      if (!href || href.length > 1500) continue;
      try {
        const path = decodeURIComponent(href.split(/[?#]/)[0]).replace(/^\/(?=[a-z]:\/)/i,'');
        if (/\.(?:png|jpe?g|webp|pdf|docx|xlsx|pptx|csv|txt|md|svg|zip|html|mp4|webm|mp3|wav)$/i.test(path)) links.add(path);
      } catch { /* Malformed URL. */ }
      if (links.size === 20) return links;
    }
  }
  return links;
}

// A path in chat alone cannot authorize a read. Require a new output from a
// successful write in this turn and an explicit link in the final reply.
function newOutput(root, path, writes, max) {
  if (/^[\\/]{2}|[\x00-\x1f]|(^|[\\/])\.\.([\\/]|$)/.test(path) ||
      path.replace(/^[a-z]:[\\/]/i,'').includes(':')) return;
  const file = win32.resolve(root, path);
  const rel = win32.relative(root, file);
  if (win32.isAbsolute(rel) || rel.startsWith('..') ||
      rel.split('\\').some(s => /^[. ]|[. ]$|^(?:nul|con|prn|aux|com\d|lpt\d)\./i.test(s)) ||
      /(?:passw(?:or)?d|credential|secret|token|api[-_]?key|private|auth\.json)/i.test(rel)) return;
  let fd;
  try {
    let parent = root;
    for (const part of rel.split('\\').slice(0,-1)) {
      parent = win32.join(parent,part);
      if (lstatSync(parent).isSymbolicLink()) return;
    }
    if (lstatSync(file).isSymbolicLink() || realpathSync.native(file).toLowerCase() !== file.toLowerCase()) return;
    const info = lstatSync(file);
    if (!info.isFile() || info.nlink !== 1 || !info.size || info.size > max) return;
    if (!writes.some(w => w.start <= info.birthtimeMs && info.birthtimeMs <= w.end &&
        info.mtimeMs <= w.end && (!w.path || win32.relative(w.path,file) === ''))) return;
    fd = openSync(file,'r');
    const current = fstatSync(fd);
    if (current.ino !== info.ino || current.dev !== info.dev || current.size !== info.size ||
        current.mtimeMs !== info.mtimeMs || current.nlink !== 1) return;
    const bytes = Buffer.alloc(info.size);
    if (readSync(fd, bytes) === bytes.length) return {type:'file', name:basename(file), data:bytes.toString('base64')};
  } catch { /* Missing, inaccessible or replaced files leave the original link intact. */ }
  finally { if (fd !== undefined) closeSync(fd); }
}

export function codexOutputs(cwd, text, items, max = limit, threadId) {
  const files = replyFiles(items.filter(i => i.type === 'imageGeneration' && !i.failure), [], max);
  const writes = [];
  for (const item of items) {
    const start = item.startedAtMs, end = item.completedAtMs;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start <= 0 || end < start || item.status !== 'completed') continue;
    if (item.type === 'imageGeneration' && !item.result && !item.failure && item.savedPath &&
        /^[a-f0-9-]{36}$/i.test(threadId) && /\.(png|webp|jpe?g)$/i.test(item.savedPath)) {
      const home = process.env.CODEX_HOME || win32.join(homedir(),'.codex');
      const root = win32.join(home,'generated_images',threadId);
      const saved = newOutput(root,item.savedPath,[{start,end}],Math.min(limit,max));
      if (saved) replyFiles([{...saved,type:'image'}],files,max);
    }
    if (item.type === 'commandExecution' && item.exitCode === 0) writes.push({start,end});
    if (item.type === 'fileChange') {
      for (const change of item.changes) {
        if (change.kind.type === 'add' && cwd) writes.push({start,end,path:win32.resolve(cwd,change.path)});
      }
    }
  }
  if (!writes.length || !text?.includes('[') || !localDirectory(cwd)) return files;
  for (const path of linkedFiles(text)) {
    const left = Math.min(max,limit) - files.reduce((n,f) => n + Buffer.byteLength(f.data,'base64'), 0);
    if (files.length >= 5 || left <= 0) break;
    const block = newOutput(cwd,path,writes,left);
    if (block) replyFiles([block],files);
  }
  return files;
}
