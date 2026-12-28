'use strict';

const relayAccess = (() => {
  let key = null;
  let revision = 0;
  const encode = text => new TextEncoder().encode(text);

  function lock() {
    revision++;
    key = null;
  }

  async function proof(secret, fields) {
    if (!secret || !window.isSecureContext || !crypto.subtle) throw new Error('请从可信 HTTPS 入口授权。');
    const { nonce } = await request('ticket', {});
    const data = encode(JSON.stringify(['relay-v1', nonce, ...fields]));
    const signed = await crypto.subtle.sign('HMAC', secret, data);
    const mac = Array.from(new Uint8Array(signed), x => x.toString(16).padStart(2, '0')).join('');
    return { nonce, mac };
  }

  async function unlock(value) {
    lock();
    const current = revision;
    const code = value.toLowerCase().replace(/[\s-]/g, '');
    if (!/^[a-f0-9]{24}$/.test(code)) throw new Error('请输入 24 位本机授权码。');
    if (!window.isSecureContext || !crypto.subtle) throw new Error('请从可信 HTTPS 入口授权。');
    const candidate = await crypto.subtle.importKey('raw', encode(code), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const result = await request('unlock', { proof: await proof(candidate, ['unlock']) });
    if (!result.ok || current !== revision) throw new Error('授权已取消。');
    key = candidate;
  }

  async function sign({ app, access, id, projectId, fork, text, model = 'default', files = [], effort = 'default' }) {
    const current = key;
    const result = await proof(current, ['send', app, access, id ?? null, projectId || null, fork === true, text, model, files, effort]);
    if (current !== key) throw new Error('授权已取消，消息未发送。');
    return result;
  }

  return { unlock, sign, lock, enabled: () => Boolean(key) };
})();
