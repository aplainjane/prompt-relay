import { createHash, pbkdf2, randomBytes, timingSafeEqual } from 'node:crypto';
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
  // Stable across logins for this account. Never use this identifier as an
  // access grant. Password reauthorization stays bound to a single login.
  function owner() {
    if (setup()) throw new Error('Account not initialized');
    return createHash('sha256').update('relay-owner-v1:'+account.salt).digest('hex');
  }
  let prefs;
  function preferences() {
    if (!prefs) {
      const path=join(directory,'preferences-'+owner()+'.json');
      prefs=existsSync(path) ? JSON.parse(readFileSync(path,'utf8')) : {version:0,models:{},efforts:{}};
    }
    return prefs;
  }
  function updatePreferences({app,model,effort,seed}) {
    if (!['codex','claude','antigravity'].includes(app) ||
      typeof model!=='string' || !/^[a-zA-Z0-9][\w./:-]{0,99}$/.test(model) ||
      typeof effort!=='string' || !/^(default|none|minimal|low|medium|high|xhigh|max|ultra|persistent)$/.test(effort)) return null;
    const old=preferences(), key=app+':'+model;
    if ((seed && old.models[app]) || (old.models[app]===model && old.efforts[key]===effort)) return old;
    const efforts={...old.efforts};
    delete efforts[key];
    efforts[key]=effort;
    if (Object.keys(efforts).length>256) delete efforts[Object.keys(efforts)[0]];
    const next={version:old.version+1,models:{...old.models,[app]:model},efforts};
    const path=join(directory,'preferences-'+owner()+'.json');
    writeFileSync(path+'.tmp',JSON.stringify(next),{mode:0o600});
    renameSync(path+'.tmp',path);
    return prefs=next;
  }
  return { setup, authenticate, verifyPassword, owner, preferences, updatePreferences };
}
