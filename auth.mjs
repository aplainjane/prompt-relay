import { pbkdf2, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

const derive = promisify(pbkdf2);
const hash = (password, salt) => derive(password, Buffer.from(salt, 'hex'), 600000, 32, 'sha256');

export function accountStore(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, 'auth.json');
  const bootstrap = join(directory, 'setup-code.txt');
  let account;
  if (existsSync(file)) {
    account = JSON.parse(readFileSync(file, 'utf8'));
    if (!/^[a-f0-9]{48}$/i.test(account.salt) || !/^[a-f0-9]{64}$/i.test(account.digest) ||
        ('username' in account && (typeof account.username !== 'string' || !account.username))) {
      throw new Error('Invalid account file');
    }
  } else if (!existsSync(bootstrap)) {
    // An unconfigured network service must not be claimable by the first visitor.
    writeFileSync(bootstrap, randomBytes(16).toString('hex') + '\n', { flag: 'wx', mode: 0o600 });
  }

  function setup() {
    return !account ? 'new' : account.username ? null : 'upgrade';
  }

  async function authenticate({ username, password, setupKey }) {
    const previous = account;
    const mode = setup();
    if (typeof username !== 'string' || typeof password !== 'string') return false;
    username = username.trim();
    if (!username || username.length > 64 || /[\u0000-\u001f\u007f]/.test(username) ||
        !password.trim() || password.length > 256) return false;
    if (!mode) {
      const candidate = await hash(password, previous.salt);
      return timingSafeEqual(candidate, Buffer.from(previous.digest, 'hex')) && username === previous.username;
    }
    if (typeof setupKey !== 'string' || !setupKey || setupKey.length > 256 || password.length < 8) return false;
    if (mode === 'new') {
      const key = readFileSync(bootstrap, 'utf8').trim();
      if (!/^[a-f0-9]{32}$/.test(key) || !/^[a-f0-9]{32}$/.test(setupKey) ||
          !timingSafeEqual(Buffer.from(key), Buffer.from(setupKey))) return false;
    } else {
      const candidate = await hash(setupKey, previous.salt);
      if (!timingSafeEqual(candidate, Buffer.from(previous.digest, 'hex'))) return false;
    }

    const salt = randomBytes(24).toString('hex');
    const digest = (await hash(password, salt)).toString('hex');
    // Two setup requests may finish hashing at the same time. Only one can win.
    if (account !== previous) return false;
    const next = { username, salt, digest };
    const temp = file + '.' + randomBytes(8).toString('hex');
    writeFileSync(temp, JSON.stringify(next), { flag: 'wx', mode: 0o600 });
    renameSync(temp, file);
    account = next;
    if (mode === 'new') {
      try { unlinkSync(bootstrap); } catch { console.warn('Remove the unused setup-code.txt from private/'); }
    }
    return true;
  }
  async function verifyPassword(password) {
    if (setup()) return false;
    return authenticate({username:account.username, password});
  }
  return { setup, authenticate, verifyPassword };
}
