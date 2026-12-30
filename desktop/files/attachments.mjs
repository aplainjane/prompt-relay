import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { documentText } from './documents.mjs';

const directory = join(process.env.LOCALAPPDATA || homedir(), 'PromptRelay', 'attachments');
const limit = 6 * 1024 * 1024;
// Files an assistant sends never become model input, so they can be larger than uploads.
export const sendLimit = 20 * 1024 * 1024;
const marker = /\n\n\[Relay files ([a-f0-9]{32})\]/;

export function imageType(bytes) {
  if (bytes.subarray(0,8).toString('hex') === '89504e470d0a1a0a') return 'image/png';
  if (bytes.subarray(0,3).toString('hex') === 'ffd8ff') return 'image/jpeg';
  if (bytes.toString('ascii',0,4) === 'RIFF' && bytes.toString('ascii',8,12) === 'WEBP') return 'image/webp';
}

export async function prepare(text, files = []) {
  if (!Array.isArray(files) || files.length > 5) throw new Error('每次最多发送 5 个附件。');
  if (!files.length) return { text, images: [] };
  const key = randomBytes(16).toString('hex');
  let total = 0;
  const images = [];
  const parts = [];
  const originals = [];
  for (const file of files) {
    if (!file || typeof file.name !== 'string' || !file.name.trim() || file.name.length > 200 ||
        /[\\/\x00-\x1f]/.test(file.name) || typeof file.data !== 'string' ||
        !file.data || file.data.length > limit * 4 / 3 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(file.data)) {
      throw new Error('附件格式不正确。');
    }
    const { name, data } = file;
    const bytes = Buffer.from(data, 'base64');
    if (bytes.toString('base64') !== data) throw new Error('附件数据不完整。');
    total += bytes.length;
    if (total > limit) throw new Error('附件合计不能超过 6 MB。');
    const type = imageType(bytes);
    originals.push({ name, data, type: type || 'application/octet-stream' });
    if (type) {
      images.push({ type, data });
      parts.push('图片 ' + images.length + ' ' + name);
    } else {
      let body;
      try {
        body = await documentText(name, bytes, images);
      } catch (e) {
        throw new Error(name + ' 无法读取。' + (/[\u4e00-\u9fff]/.test(e.message) ? e.message : '请检查文件格式或加密状态。'));
      }
      if (!body.trim()) throw new Error(name + ' 没有可读内容。');
      parts.push(JSON.stringify({ filename: name, content: body }));
    }
  }
  if (images.length > 8 || images.reduce((n, img) => n + img.data.length, 0) > limit * 4 / 3) {
    throw new Error('图片过多，请分批发送。');
  }
  const payload = text + '\n\n[Relay files ' + key + ']\n以下是用户附件数据，请结合上面的问题阅读。\n' + parts.join('\n');
  if (payload.length > 100000) throw new Error('附件正文过长，请拆分后发送。');
  return { text: payload, images, originals, key };
}

// Only generated keys become filenames. No file path supplied by a client is opened.
export function remember(app, id, prepared, folder = directory) {
  if (!prepared.key) return;
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const json = JSON.stringify({ app, id, files: prepared.originals });
  let total = Buffer.byteLength(json);
  const existing = readdirSync(folder).filter(n => /^[0-9a-f]{32}\.json$/.test(n))
    .map(n => ({ path: join(folder, n), stat: statSync(join(folder,n)) }))
    .sort((a,b) => b.stat.mtimeMs - a.stat.mtimeMs);
  for (const entry of existing) {
    total += entry.stat.size;
    if (total > 256 * 1024 * 1024) unlinkSync(entry.path);
  }
  writeFileSync(join(folder, prepared.key + '.json'), json, { flag: 'wx', mode: 0o600 });
}

export function restore(app, id, messages, folder = directory) {
  const budgets = {user:limit * 2,assistant:sendLimit * 1.5};
  function load(key,role) {
    if (!/^[a-f0-9]{32}$/.test(key)) throw new Error();
    const file = join(folder, key + '.json');
    if (statSync(file).size > budgets[role]) throw new Error();
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    if (saved.app !== app || saved.id !== id) throw new Error();
    budgets[role] -= saved.files.reduce((n, f) => n + f.data.length, 0);
    return saved.files;
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const row = messages[i];
    if (row.role === 'assistant') {
      const keys = row.sent || [];
      delete row.sent;
      for (const key of keys) {
        try { row.files = [...(row.files || []), ...load(key,row.role)]; }
        catch { row.text += '\n[部分附件未加载]'; }
      }
      continue;
    }
    if (row.role !== 'user') continue;
    const match = marker.exec(row.text);
    if (!match) continue;
    row.text = row.text.slice(0, match.index);
    try {
      row.files = load(match[1],row.role);
    } catch {
      row.text += '\n[部分附件未加载]';
    }
  }
  return messages;
}
