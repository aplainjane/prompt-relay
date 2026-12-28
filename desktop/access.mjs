import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const folder = join(process.env.LOCALAPPDATA || homedir(), 'PromptRelay');
const file = join(folder, 'access.txt');
const readCode = () => readFileSync(file, 'utf8').trim();

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const command = process.argv[2];
  if (!['init', 'rotate'].includes(command)) throw new Error('Usage: node desktop/access.mjs init | rotate');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(file, randomBytes(12).toString('hex') + '\n',
    { flag: command === 'rotate' ? 'w' : 'wx', mode: 0o600 });
  console.log('Windows access code file:', file);
}

function denied() {
  return Object.assign(new Error('完全访问授权无效或过期，请使用本机授权码重新验证。'), { code: 'ACCESS_DENIED' });
}

// Tickets belong to a single login and are consumed even on failed verification.
export function accessGuard(getCode = readCode) {
  const pending = new Map();
  function ticket(scope) {
    if (!/^[a-f0-9]{32}$/.test(scope)) throw denied();
    const now = Date.now();
    for (const [id, item] of pending) if (item.until <= now) pending.delete(id);
    if (pending.size >= 128) throw new Error('授权请求过多，请稍后再试。');
    const nonce = randomBytes(32).toString('hex');
    pending.set(nonce, { scope, until: now + 60000 });
    return { nonce };
  }
  function verify({ action, app, id, projectId, fork, text, access, scope, proof, model = 'default', files = [], effort = 'default' }) {
    const nonce = proof?.nonce;
    const item = pending.get(nonce);
    pending.delete(nonce);
    if (!item || item.until <= Date.now() || item.scope !== scope ||
        typeof proof.mac !== 'string' || !/^[a-f0-9]{64}$/.test(proof.mac)) throw denied();
    if (action !== 'unlock' && !(action === 'send' && app === 'codex' && access === 'full')) throw denied();
    let code;
    try { code = getCode(); } catch { throw denied(); }
    if (!/^[a-f0-9]{24}$/.test(code)) throw denied();
    const parts = action === 'unlock' ? ['unlock'] : ['send', app, access, id ?? null, projectId ?? null, fork === true, text, model, files, effort];
    const expected = createHmac('sha256', code).update(JSON.stringify(['relay-v1', nonce, ...parts])).digest();
    if (!timingSafeEqual(expected, Buffer.from(proof.mac, 'hex'))) throw denied();
  }
  return { ticket, verify };
}
