'use strict';

const relayAccess = (() => {
  const keys = new Map();
  const tokens = new Map();
  const versions = new Map();
  const preferred = new Set();
  const apps = ['codex','claude','antigravity'];
  const encode = text => new TextEncoder().encode(text);
  const name = app => 'relay.access.v1.' + app;
  const valid = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  function storage() {
    try { return localStorage; } catch { return sessionStorage; }
  }

  function remember(app, token) {
    if (token) tokens.set(app,token);
    else tokens.delete(app);
    try {
      if (token) storage().setItem(name(app),token);
      else storage().removeItem(name(app));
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
      preferred.clear();
      return;
    }
    const resume = tokens.get(app);
    forget(app);
    if (resume) {
      return request('ticket',{proof:{app,resume,revoke:true}}).catch(()=>{});
    }
  }
  async function readOnly(app) {
    if (!apps.includes(app)) return;
    forget(app);
    preferred.delete(app);
    const result=await request('ticket',{proof:{app,readOnly:true}});
    if (!result.ok) throw new Error('只读偏好未保存，请刷新后重试。');
  }

  async function importKey(key) {
    if (!valid(key)) throw new Error('授权失败，请重试。');
    return crypto.subtle.importKey('raw',encode(key),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  }

  async function unlock(app) {
    if (!apps.includes(app) || !window.isSecureContext || !crypto.subtle) throw new Error('请从可信 HTTPS 入口开启。');
    versions.set(app,(versions.get(app) || 0)+1);
    const revision = versions.get(app);
    const result = await request('unlock',{app});
    const key = await importKey(result.key);
    if (revision !== versions.get(app)) throw new Error('授权已取消。');
    keys.set(app,key);
    preferred.add(app);
    if (valid(result.resume)) remember(app,result.resume);
  }

  async function restore() {
    if (!window.isSecureContext || !crypto.subtle) return;
    await Promise.all(apps.map(async app=>{
      let resume = tokens.get(app);
      try { resume = storage().getItem(name(app)) || undefined; } catch {}
      if (!valid(resume)) resume=undefined;
      // A click on Read-only must also revoke a grant while restore is in flight.
      if (resume) tokens.set(app,resume);
      const revision = versions.get(app);
      try {
        const result = await request('ticket',{proof:{app,restore:true,resume}},AbortSignal.timeout?.(8000));
        if (revision !== versions.get(app)) return;
        if (result.preferred) preferred.add(app);
        else preferred.delete(app);
        if (!resume || !result.key) {
          keys.delete(app);
          tokens.delete(app);
          try { if (resume && storage().getItem(name(app))===resume) storage().removeItem(name(app)); } catch {}
          return;
        }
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
    let key = keys.get(app);
    if (!key || !window.isSecureContext || !crypto.subtle) throw new Error('请先开启完全访问。');
    let ticket;
    try { ticket = await request('ticket',{proof:{app}}); }
    catch (error) {
      if (error.code !== 'ACCESS_DENIED') throw error;
      // The workstation restarted or the grant expired. Renew it unless another page chose read-only.
      const saved = await request('ticket',{proof:{app,restore:true}});
      if (!saved.preferred || key !== keys.get(app)) throw error;
      await unlock(app);
      key = keys.get(app);
      ticket = await request('ticket',{proof:{app}});
    }
    const {nonce} = ticket;
    if (!valid(nonce)) throw new Error('未取得授权凭证。');
    const fields = action==='steer' ? ['steer',app,access,job,text] :
      ['send',app,access,id ?? null,projectId || null,fork === true,text,model,files,effort];
    const data = encode(JSON.stringify(['relay-v1',nonce,...fields]));
    const signed = await crypto.subtle.sign('HMAC',key,data);
    if (key !== keys.get(app)) throw new Error('授权已取消，消息未发送。');
    const mac = Array.from(new Uint8Array(signed), x => x.toString(16).padStart(2,'0')).join('');
    return {nonce,mac};
  }

  function changed(key) {
    const app=apps.find(client=>name(client)===key);
    if (!app) return false;
    versions.set(app,(versions.get(app) || 0)+1);
    keys.delete(app);
    tokens.delete(app);
    return true;
  }
  return {unlock,restore,sign,lock,readOnly,changed,preferred:app=>preferred.has(app),
    enabled:app=>app ? keys.has(app) : keys.size>0};
})();
