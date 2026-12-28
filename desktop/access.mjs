import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

function denied() {
  return Object.assign(new Error('完全访问授权无效或过期，请重新验证登录密码。'), { code:'ACCESS_DENIED' });
}

// Only the authenticated HTTPS server may request a grant after password verification.
// Never accept a browser-provided key, and never forward a password to the workstation.
export function accessGuard() {
  const pending = new Map();
  const grants = new Map();
  function unlock(scope, app) {
    if (!/^[a-f0-9]{32}$/.test(scope) || !['codex','claude'].includes(app)) throw denied();
    const now = Date.now();
    for (const [id, grant] of grants) if (grant.until <= now) grants.delete(id);
    if (!grants.has(scope) && grants.size >= 128) throw denied();
    const key = randomBytes(32).toString('hex');
    grants.set(scope, { key, app, until:now + 12*3600000 });
    return { key };
  }
  function ticket(scope) {
    const now = Date.now();
    const grant = grants.get(scope);
    if (!grant || grant.until <= now) throw denied();
    for (const [id, item] of pending) if (item.until <= now) pending.delete(id);
    if (pending.size >= 128) throw denied();
    const nonce = randomBytes(32).toString('hex');
    pending.set(nonce, { scope, until: now + 60000 });
    return { nonce };
  }
  function verify({ action, app, id, projectId, fork, text, access, scope, proof, model = 'default', files = [], effort = 'default' }) {
    const nonce = proof?.nonce;
    const item = pending.get(nonce);
    pending.delete(nonce);
    const grant = grants.get(scope);
    if (!item || item.until <= Date.now() || item.scope !== scope || !grant || grant.until <= Date.now() ||
        app !== grant.app || action !== 'send' || access !== 'full' ||
        typeof proof.mac !== 'string' || !/^[a-f0-9]{64}$/.test(proof.mac)) throw denied();
    const parts = ['send', app, access, id ?? null, projectId ?? null, fork === true, text, model, files, effort];
    const expected = createHmac('sha256', grant.key).update(JSON.stringify(['relay-v1', nonce, ...parts])).digest();
    if (!timingSafeEqual(expected, Buffer.from(proof.mac, 'hex'))) throw denied();
  }
  return { ticket, verify, unlock };
}
