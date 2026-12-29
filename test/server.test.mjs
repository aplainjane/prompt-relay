import { execFileSync, spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:https';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const root = fileURLToPath(new URL('../',import.meta.url));
const skip = process.platform === 'win32' ? 'the web service runs on Linux' :
  !existsSync(join(root,'public','vendor','nacl.min.js')) && 'run npm run assets first';

test('the web service serves the page and passes browser requests to the desktop only after a login',{skip},async t=>{
  const folder = mkdtempSync(join(tmpdir(),'relay-server-'));
  for (const name of ['server','public']) cpSync(join(root,name),join(folder,name),{recursive:true});
  mkdirSync(join(folder,'private'));
  execFileSync('openssl',['req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=relay','-addext','subjectAltName=IP:127.0.0.1',
    '-keyout',join(folder,'private/key.pem'),'-out',join(folder,'private/cert.pem')],{stdio:'ignore'});
  const port = 20000+Math.floor(Math.random()*20000);
  writeFileSync(join(folder,'.env'),'RELAY_HOST=127.0.0.1\nRELAY_PORT=' + port + '\nRELAY_HTTP_PORT=0\n');
  const env = {...process.env};
  for (const key of Object.keys(env)) if (key.startsWith('RELAY_')) delete env[key];
  const child = spawn(process.execPath,[join(folder,'server/server.mjs')],{cwd:'/',env,stdio:'ignore'});
  let desktop;
  t.after(()=>{ desktop?.destroy(); child.kill(); rmSync(folder,{recursive:true,force:true}); });
  let cookie;
  const call = (path,body)=>new Promise((done,fail)=>{
    const req = request({host:'127.0.0.1',port,path,method:body ? 'POST' : 'GET',rejectUnauthorized:false,
      headers:{Host:'127.0.0.1:' + port,...(cookie && {Cookie:cookie}),...(body && {Origin:'https://127.0.0.1:' + port,'Content-Type':'application/json'})}},async res=>{
      let text = '';
      for await (const chunk of res) text += chunk;
      done({status:res.statusCode,text,cookie:res.headers['set-cookie']?.[0].split(';')[0]});
    });
    req.on('error',fail);
    req.end(body && JSON.stringify(body));
  });
  for (let i=0;;i++) {
    try { await call('/'); break; }
    catch (error) { if (i>50) throw error; await new Promise(done=>setTimeout(done,100)); }
  }
  for (const path of ['/','/app.js','/browser.js','/access.js','/files.js','/lan.js','/style.css','/relay.svg','/lucide.min.js','/nacl.min.js','/markdown-it.min.js']) {
    assert.equal((await call(path)).status,200,path);
  }
  assert.equal((await call('/api/browser/frame',{view:'a'})).status,401);
  const setupKey = readFileSync(join(folder,'private/setup-code.txt'),'utf8').trim();
  const signed = await call('/api/login',{username:'tester',password:'test-password',setupKey});
  assert.equal(signed.status,200,signed.text);
  cookie = signed.cookie;
  assert.equal((await call('/api/browser/frame',{view:'a'})).status,503);

  desktop = connect(join(folder,'private/bridge.sock'));
  const seen = [];
  createInterface({input:desktop}).on('line',line=>{
    const message = JSON.parse(line);
    seen.push(message);
    if (message.action !== 'cancel' && message.body?.after !== 1) desktop.write(JSON.stringify({key:message.key,result:{echo:message.action}}) + '\n');
  });
  await new Promise(done=>desktop.once('connect',done));
  await new Promise(done=>setTimeout(done,100));
  assert.equal(JSON.parse((await call('/api/browser/frame',{view:'a'})).text).echo,'browser-frame');
  assert.match(seen[0].scope,/^[a-f0-9]{32}$/);
  assert.doesNotMatch(JSON.stringify(seen),/test-password/);
  // The login is the only check, also for full access.
  assert.equal(JSON.parse((await call('/api/unlock',{app:'codex'})).text).echo,'unlock');
  // A newer frame request replaces the one still waiting for the same page.
  const waiting = call('/api/browser/frame',{view:'a',after:1});
  await new Promise(done=>setTimeout(done,150));
  assert.equal((await call('/api/browser/frame',{view:'a',after:2})).status,200);
  assert.equal((await waiting).status,504);
  assert.equal((await call('/api/browser/open',{})).status,404);
});
