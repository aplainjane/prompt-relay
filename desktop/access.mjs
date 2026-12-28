import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

function denied() {
  return Object.assign(new Error('完全访问授权无效或过期，请重新验证登录密码。'), { code:'ACCESS_DENIED' });
}

// The server supplies the login scope. The browser holds only an opaque
// resume token across reloads. It cannot request a new grant without a password.
export function accessGuard(preferenceFile) {
  const pending = new Map();
  const grants = new Map();
  // Only the clients that should prompt for reauthorization survive a restart.
  const preferred = new Set();
  if (preferenceFile) {
    try {
      const saved = JSON.parse(readFileSync(preferenceFile,'utf8'));
      for (const app of ['codex','claude','antigravity']) if (saved?.[app] === true) preferred.add(app);
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('无法读取完全访问偏好，默认使用只读模式。');
    }
  }
  function prefer(app, full) {
    if (preferred.has(app) === full) return;
    if (full) preferred.add(app);
    else preferred.delete(app);
    if (!preferenceFile) return;
    try {
      mkdirSync(dirname(preferenceFile),{recursive:true,mode:0o700});
      const data = {codex:preferred.has('codex'),claude:preferred.has('claude'),antigravity:preferred.has('antigravity')};
      writeFileSync(preferenceFile+'.tmp',JSON.stringify(data),{mode:0o600});
      renameSync(preferenceFile+'.tmp',preferenceFile);
    } catch {
      if (full) preferred.delete(app);
      else preferred.add(app);
      throw new Error('无法保存完全访问偏好，请检查工作站的文件权限。');
    }
  }
  function grantId(scope, app) {
    if (!/^[a-f0-9]{32}$/.test(scope) || !['codex','claude','antigravity'].includes(app)) throw denied();
    return scope + ':' + app;
  }
  function unlock(scope, app) {
    const id = grantId(scope, app);
    const now = Date.now();
    for (const [k, grant] of grants) if (grant.until <= now) grants.delete(k);
    if (!grants.has(id) && grants.size >= 256) throw denied();
    const key = randomBytes(32).toString('hex');
    const resume = randomBytes(32).toString('hex');
    prefer(app,true);
    grants.set(id, { key, resume, until:now + 12*3600000 });
    return { key, resume };
  }
  function ticket(scope, proof) {
    const now = Date.now();
    const id = grantId(scope,proof?.app);
    const grant = grants.get(id);
    if (proof.readOnly === true) {
      grants.delete(id);
      prefer(proof.app,false);
      return {ok:true};
    }
    if (proof.restore === true) {
      const result = {preferred:preferred.has(proof.app)};
      if (grant?.until > now && matches(grant,proof.resume)) result.key=grant.key;
      return result;
    }
    if (!grant || grant.until <= now) throw denied();
    if (proof.resume !== undefined || proof.revoke) {
      if (!matches(grant,proof.resume)) throw denied();
      if (proof.revoke) {
        grants.delete(id);
        return {ok:true};
      }
      return {key:grant.key};
    }
    for (const [k, item] of pending) if (item.until <= now) pending.delete(k);
    if (pending.size >= 128) throw denied();
    const nonce = randomBytes(32).toString('hex');
    pending.set(nonce, { id, until: now + 60000 });
    return { nonce };
  }
  function matches(grant,resume) {
    return typeof resume==='string' && /^[0-9a-f]{64}$/.test(resume) &&
      timingSafeEqual(Buffer.from(grant.resume),Buffer.from(resume));
  }
  function verify({ action, app, job, id, projectId, fork, text, access, scope, proof, model = 'default', files = [], effort = 'default' }) {
    const nonce = proof?.nonce;
    const item = pending.get(nonce);
    pending.delete(nonce);
    const grantKey = grantId(scope,app);
    const grant = grants.get(grantKey);
    if (!item || item.until <= Date.now() || item.id !== grantKey || !grant || grant.until <= Date.now() ||
        !['send','steer'].includes(action) || access !== 'full' ||
        typeof proof.mac !== 'string' || !/^[a-f0-9]{64}$/.test(proof.mac)) throw denied();
    const parts = action==='steer' ? ['steer', app, access, job, text] :
      ['send', app, access, id ?? null, projectId ?? null, fork === true, text, model, files, effort];
    const expected = createHmac('sha256', grant.key).update(JSON.stringify(['relay-v1', nonce, ...parts])).digest();
    if (!timingSafeEqual(expected, Buffer.from(proof.mac, 'hex'))) throw denied();
  }
  return { ticket, verify, unlock };
}
