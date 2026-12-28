'use strict';

const relayAccess = (() => {
  const keys = new Map();
  const tokens = new Map();
  const versions = new Map();
  const apps = ['codex','claude'];
  const encode = text => new TextEncoder().encode(text);
  const name = app => 'relay.access.v1.' + app;
  const valid = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

  function remember(app, token) {
    if (token) tokens.set(app,token);
    else tokens.delete(app);
    try {
      if (token) sessionStorage.setItem(name(app),token);
      else sessionStorage.removeItem(name(app));
    } catch { /* Private browsers may only allow in-memory grants. */ }
  }

  function forget(app) {
    versions.set(app,(versions.get(app) || 0)+1);
    keys.delete(app);
    remember(app,null);
  }
  function lock(app) {
    if (!app) {
      for (const client of apps) forget(client);
      return;
    }
    const resume = tokens.get(app);
    forget(app);
    if (resume) {
      return request('ticket',{proof:{app,resume,revoke:true}}).catch(()=>{});
    }
  }

  async function importKey(key) {
    if (!valid(key)) throw new Error('授权失败，请重新验证。');
    return crypto.subtle.importKey('raw',encode(key),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  }

  async function unlock(password, app) {
    if (!apps.includes(app) || !window.isSecureContext || !crypto.subtle) throw new Error('请从可信 HTTPS 入口授权。');
    forget(app);
    const revision = versions.get(app);
    const result = await request('unlock',{app,password});
    const key = await importKey(result.key);
    if (revision !== versions.get(app)) throw new Error('授权已取消。');
    keys.set(app,key);
    if (valid(result.resume)) remember(app,result.resume);
  }

  async function restore() {
    if (!window.isSecureContext || !crypto.subtle) return;
    await Promise.all(apps.map(async app=>{
      let resume = tokens.get(app);
      try { resume ||= sessionStorage.getItem(name(app)); } catch {}
      if (!valid(resume)) return;
      // A click on Read-only must also revoke a grant while restore is in flight.
      tokens.set(app,resume);
      const revision = versions.get(app);
      try {
        const result = await request('ticket',{proof:{app,resume}},AbortSignal.timeout?.(8000));
        const key = await importKey(result.key);
        if (revision !== versions.get(app)) return;
        keys.set(app,key);
      } catch (error) {
        if (revision !== versions.get(app)) return;
        if (error.code === 'ACCESS_DENIED' || error.status === 401) forget(app);
      }
    }));
  }

  async function sign({ app, access, job, id, projectId, fork, text, model = 'default', files = [], effort = 'default' }, action='send') {
    const key = keys.get(app);
    if (!key || !window.isSecureContext || !crypto.subtle) throw new Error('完全访问授权已过期。');
    const {nonce} = await request('ticket',{proof:{app}});
    if (!valid(nonce)) throw new Error('未取得授权凭证。');
    const fields = action==='steer' ? ['steer',app,access,job,text] :
      ['send',app,access,id ?? null,projectId || null,fork === true,text,model,files,effort];
    const data = encode(JSON.stringify(['relay-v1',nonce,...fields]));
    const signed = await crypto.subtle.sign('HMAC',key,data);
    if (key !== keys.get(app)) throw new Error('授权已取消，消息未发送。');
    const mac = Array.from(new Uint8Array(signed), x => x.toString(16).padStart(2,'0')).join('');
    return {nonce,mac};
  }

  return {unlock,restore,sign,lock,enabled:app=>app ? keys.has(app) : keys.size>0};
})();
