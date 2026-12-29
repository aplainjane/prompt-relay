import { createServer as httpsServer } from 'node:https';
import { createSecureContext } from 'node:tls';
import { createServer as httpServer } from 'node:http';
import { BlockList, createServer as socketServer, isIPv4 } from 'node:net';
import { createInterface } from 'node:readline';
import { randomBytes, X509Certificate } from 'node:crypto';
import { accountStore } from './auth.mjs';
import { challenge, openRequest } from './lan.mjs';
import { readFileSync, unlinkSync, existsSync, lstatSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('../', import.meta.url)));
process.umask(0o077);
if (existsSync('.env')) process.loadEnvFile('.env');
const host = process.env.RELAY_HOST;
if (!host || !/^[a-z0-9.-]+$/i.test(host)) throw new Error('Set RELAY_HOST in .env');
const port = Number(process.env.RELAY_PORT || 18443);
const httpPort = Number(process.env.RELAY_HTTP_PORT || 18444);
const origin = new URL('https://' + host + ':' + port).origin;
const lanOrigin = new URL('http://' + host + ':' + httpPort).origin;
const domain = process.env.RELAY_DOMAIN?.toLowerCase();
if (domain && (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.duckdns\.org$/.test(domain) || domain === host)) {
  throw new Error('Set RELAY_DOMAIN to the DuckDNS hostname without protocol or port');
}
const domainOrigin = domain && new URL('https://' + domain + ':' + port).origin;
const networks = process.env.RELAY_ALLOWED_IPV4?.trim();
const allowedSources = new BlockList();
if (networks) {
  for (const cidr of networks.split(',')) {
    const [address, prefix = '32', ...extra] = cidr.trim().split('/');
    if (!isIPv4(address) || !/^\d{1,2}$/.test(prefix) || extra.length) throw new Error('Invalid RELAY_ALLOWED_IPV4');
    allowedSources.addSubnet(address, Number(prefix));
  }
}
const sessionAge = 12 * 3600;
const sessions = new Map();
const attempts = new Map();
const pending = new Map();
const auth = accountStore('private');
const allowedApps = new Set(['codex', 'claude', 'antigravity']);
const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/style.css', ['style.css', 'text/css']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/markdown-it.min.js', ['vendor/markdown-it.min.js', 'text/javascript']],
  ['/files.js', ['files.js', 'text/javascript']],
  ['/relay.svg', ['relay.svg', 'image/svg+xml']],
  ['/access.js', ['access.js', 'text/javascript']],
  ['/browser.js', ['browser.js', 'text/javascript']],
  ['/lan.js', ['lan.js', 'text/javascript']],
  ['/nacl.min.js', ['vendor/nacl.min.js', 'text/javascript']],
  ['/lucide.min.js', ['vendor/lucide.min.js', 'text/javascript']]
]);

function lineFor(res,value) {
  return JSON.stringify(res.encode ? res.encode(value) : value) + '\n';
}
function json(res, code, value) {
  if (res.destroyed || res.writableEnded) return;
  if (!res.headersSent) res.writeHead(code, {'Content-Type':'application/json; charset=utf-8'});
  res.end(lineFor(res,value));
}

function fail(res, code, error) {
  json(res, code, {error});
}

function loginCookie(id, seconds) {
  return '__Host-relay=' + id + '; Secure; HttpOnly; Path=/; SameSite=Strict; Max-Age=' + seconds;
}

function admitAttempt(ip, res) {
  const now = Date.now();
  const history = (attempts.get(ip) || []).filter(t => now - t < 600000);
  if (history.length >= 6) return fail(res,429,'尝试过于频繁，请稍后再试。');
  history.push(now);
  attempts.set(ip,history);
  return true;
}

async function login(ip, body, res) {
  if (!admitAttempt(ip,res)) return;
  if (!await auth.authenticate(body)) {
    const setup = auth.setup();
    const error = setup === 'new' ? '请检查初始化码、用户名和新密码。' :
      setup ? '请检查原访问密码、用户名和新密码。' : '用户名或密码有误。';
    return json(res,401,{error,setup});
  }
  attempts.delete(ip);
  const id = randomBytes(32).toString('hex');
  sessions.set(id,{ip,lan:!!res.encode,owner:auth.owner(),scope:randomBytes(16).toString('hex'),expires:Date.now()+1000*sessionAge});
  if (res.encode) return json(res,200,{ok:true,token:id});
  res.setHeader('Set-Cookie',loginCookie(id,sessionAge));
  json(res,200,{ok:true});
}

function closeSession(id) {
  sessions.delete(id);
  for (const [key,task] of pending) {
    if (task.session === id) cancel(key, '登录已过期。');
  }
}
setInterval(() => {
  for (const [id,s] of sessions) if (s.expires <= Date.now()) closeSession(id);
  for (const [ip,ts] of attempts) if (Date.now()-ts.at(-1)>600000) attempts.delete(ip);
},60000).unref();

// The desktop initiates a private SSH channel. No desktop ports are exposed.
let desktop = null;
function notify(message) {
  if (desktop && desktop.writable) desktop.write(JSON.stringify(message)+'\n');
}
function release(key) {
  const task = pending.get(key);
  if (!task) return;
  pending.delete(key);
  clearTimeout(task.timeout);
}
function cancel(key, reason) {
  const task = pending.get(key);
  if (!task) return;
  release(key);
  notify({key,action:'cancel'});
  if (reason) fail(task.res,504,reason);
}

const socketPath = 'private/bridge.sock';
if (existsSync(socketPath) && lstatSync(socketPath).isSocket()) unlinkSync(socketPath);
const channel = socketServer(sock => {
  if (desktop) return sock.destroy();
  desktop = sock;
  sock.on('error',()=>sock.destroy());
  sock.on('close',()=>{
    if (desktop !== sock) return;
    desktop = null;
    for (const [key,task] of pending) {
      release(key);
      fail(task.res,503,'本机连接已断开，请稍后刷新。');
    }
  });
  const lines = createInterface({input:sock,crlfDelay:Infinity});
  lines.on('error',()=>sock.destroy());
  lines.on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { return sock.destroy(); }
    const task = pending.get(message.key);
    if (!task) return;
    const {res} = task;
    if (typeof message.delta === 'string' && task.action === 'send') {
      if (!res.destroyed) res.write(lineFor(res,{delta:message.delta}));
      return;
    }
    release(message.key);
    if (message.error) return json(res,502,{error:message.error,code:message.code});
    if (task.action==='jobs') return json(res,200,{...message.result,preferences:auth.preferences()});
    json(res,200,message.result);
  });
});
channel.listen(socketPath);

// The shared browser never passes through chat jobs, which are stored on the workstation.
async function browse(name,{ip,lan,token,session,body},res) {
  if (lan) return fail(res,403,'浏览器仅限 HTTPS。');
  const {password,...rest} = body;
  if (name==='open') {
    if (!admitAttempt(ip,res)) return;
    if (!await auth.verifyPassword(password)) return fail(res,403,'登录密码错误，请重新输入。');
    if (sessions.get(token) !== session || session.expires <= Date.now()) return fail(res,401,'登录已过期。');
    attempts.delete(ip);
  }
  if (!desktop) return fail(res,503,'本机连接器离线。');
  const action='browser-'+name;
  // One waiting frame request per login is enough.
  if (name==='frame') for (const [key,task] of pending) {
    if (task.action===action && task.session===token) cancel(key,'画面请求已更新。');
  }
  if (pending.size >= 16) return fail(res,429,'正在处理其他请求，请稍后重试。');
  const key=randomBytes(16).toString('hex');
  pending.set(key,{action,res,session:token,timeout:setTimeout(()=>cancel(key,'等待本机响应超时。'),60000)});
  res.on('close',()=>cancel(key));
  notify({key,action,scope:session.scope,body:rest});
}

let uploads = 0;
async function handle(req,res) {
  res.setHeader('Cache-Control','no-store');
  res.setHeader('X-Content-Type-Options','nosniff');
  // WebKit sends Origin: null on same-origin POSTs under no-referrer.
  // Keep the origin available to our API and suppress referrers off-site.
  res.setHeader('Referrer-Policy','same-origin');
  res.setHeader('Content-Security-Policy',"default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'");
  const ip = req.socket.remoteAddress;
  if (networks && (!isIPv4(ip) || !allowedSources.check(ip))) return fail(res,403,'请从允许的网络访问。');
  const lan = !req.socket.encrypted;
  const usingDomain = !lan && domain && req.socket.servername && req.socket.servername.toLowerCase() === domain;
  const expectedOrigin = lan ? lanOrigin : usingDomain ? domainOrigin : origin;
  const expectedHost = usingDomain ? domain : host;
  if (req.headers.host !== new URL(expectedOrigin).host && req.headers.host !== expectedHost+':'+(lan?httpPort:port)) {
    return fail(res,403,'访问受限。');
  }
  let method=req.method;
  let url = new URL(req.url,expectedOrigin);
  let path = url.pathname;
  if (req.method === 'GET' && assets.has(path)) {
    const [file, mime] = assets.get(path);
    const data = readFileSync('public/'+file);
    res.writeHead(200,{'Content-Type':mime+'; charset=utf-8'});
    return res.end(data);
  }
  if (req.headers.origin && req.headers.origin !== expectedOrigin) return fail(res,403,'请求来源不符。');
  if (lan && path==='/api/challenge' && method==='GET') {
    const item=challenge(ip);
    return item ? json(res,200,item) : fail(res,429,'请稍后再试。');
  }
  if (lan && (method!=='POST' || path!=='/api/box')) return fail(res,403,'请从工作台访问。');
  let token = req.headers.cookie?.match(/(?:^|;\s*)__Host-relay=([a-f0-9]{64})(?:;|$)/)?.[1];
  let body = {};
  if (req.method === 'POST') {
    if (req.headers.origin !== expectedOrigin || req.headers['content-type']?.split(';')[0]!=='application/json') {
      return fail(res,403,'请求来源或类型不符。');
    }
    const big = lan || (['/api/send','/api/start'].includes(path) && sessions.get(token)?.ip === ip);
    const limit = big ? 13 * 1024 * 1024 : 300000;
    if (Number(req.headers['content-length']) > limit) return fail(res,413,'消息太长。');
    const chunks = [];
    let bytes = 0;
    let counted = false;
    try {
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > limit) return fail(res,413,'消息太长。');
        if (!counted && bytes > 300000) {
          if (uploads >= 3) return fail(res,429,'请稍后再上传。');
          counted = true;
          uploads++;
        }
        chunks.push(chunk);
      }
    } finally {
      if (counted) uploads--;
    }
    try { body=JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { return fail(res,400,'请求格式有误。'); }
    if (!body || typeof body!=='object') return fail(res,400,'无效请求。');
    if (lan) {
      try {
        const opened=openRequest(ip,body);
        res.encode=opened.encode;
        ({method,body,token}=opened.request);
        url=new URL(opened.request.url,expectedOrigin);
        path=url.pathname;
      } catch { return fail(res,400,'请求已过期，请刷新。'); }
    }
  }
  if (method==='POST' && path==='/api/login') return login(ip,body,res);
  const session = sessions.get(token);
  const authenticated = session?.ip === ip && session.lan === lan && session.expires > Date.now();
  if (path === '/api/status' && method==='GET') {
    return json(res,200,{authenticated, online:authenticated && !!desktop,httpsPort:port,setup:auth.setup(),
      preferences:authenticated ? auth.preferences() : undefined});
  }
  if (!authenticated) return fail(res,401,'请先登录。');
  if (method==='POST') {
    if (path==='/api/preferences') {
      const saved=auth.updatePreferences(body);
      return saved ? json(res,200,saved) : fail(res,400,'模型偏好参数有误。');
    }
    if (path==='/api/logout') {
      closeSession(token);
      if (!lan) res.setHeader('Set-Cookie',loginCookie('',0));
      return json(res,200,{ok:true});
    }
    const browsing=/^\/api\/browser\/(open|frame|input|close)$/.exec(path)?.[1];
    if (browsing) return browse(browsing,{ip,lan,token,session,body},res);
  }
  const action = new Map([['POST /api/start','send'],['POST /api/steer','steer'],['GET /api/jobs','jobs'],['GET /api/job','job'],['POST /api/stop','stop'],
    ['GET /api/models','models'],['GET /api/commands','commands'],['GET /api/quota','quota'],['GET /api/list','list'],['GET /api/read','read'],['POST /api/send','send'],
    ['POST /api/rename','rename'],['POST /api/ticket','ticket'],['POST /api/unlock','unlock']]).get(method+' '+path);
  if (!action) return fail(res,404,'无此接口。');
  const authorizing = action === 'ticket' || action === 'unlock';
  const app = ['ticket','jobs','job','stop'].includes(action) ? 'codex' : method === 'POST' ? body.app : url.searchParams.get('app');
  const writing=action==='send' || action==='steer';
  const access = writing && body.access !== undefined ? body.access : 'read';
  if (!['read','full'].includes(access) || (access === 'full' && !allowedApps.has(app))) {
    return fail(res,400,'权限参数无效。');
  }
  if (lan && (authorizing || access === 'full')) return fail(res,403,'完全访问仅限 HTTPS。');
  if (writing && access !== 'full' && body.proof != null) return fail(res,400,'权限与授权信息不匹配。');
  if (action==='steer' && (typeof body.job!=='string' || !/^[0-9a-f]{32}$/.test(body.job) ||
      body.files!=null || body.id!=null || body.projectId!=null || body.fork)) return fail(res,400,'补发参数无效。');
  const id = action==='send' || action==='rename' ? body.id : url.searchParams.get('id');
  const cursor=action==='read' ? url.searchParams.get('cursor') : null;
  if (cursor!=null && (!cursor || cursor.length>2048 || /[\x00-\x1f]/.test(cursor))) return fail(res,400,'历史分页参数有误。');
  if (action==='rename' && (!id || typeof body.title!=='string' || !body.title.trim() ||
      body.title.length>100 || /[\x00-\x1f\x7f]/.test(body.title))) return fail(res,400,'请输入 1 到 100 个字符的单行会话名。');
  if (!allowedApps.has(app) || (id!=null && (typeof id!=='string' || !id || id.length>140)) || (action==='read' && !id)) {
    return fail(res,400,'会话参数有误。');
  }
  if (action === 'unlock') {
    if (!admitAttempt(ip,res)) return;
    if (!await auth.verifyPassword(body.password)) return fail(res,403,'登录密码错误，请重新输入。');
    if (sessions.get(token) !== session || session.expires <= Date.now()) return fail(res,401,'登录已过期。');
    attempts.delete(ip);
    body = {};
  }
  if (writing && (typeof body.text!=='string' || !body.text.trim() || body.text.length>32000)) {
    return fail(res,400,'请发送 1 至 32000 个字符。');
  }
  const projectId = action==='commands' ? url.searchParams.get('projectId') :
    action === 'send' && body.projectId !== '' ? body.projectId : undefined;
  const model = action === 'send' ? body.model ?? 'default' : 'default';
  const effort = action === 'send' ? body.effort ?? 'default' : 'default';
  const files = action === 'send' ? body.files ?? [] : [];
  if (typeof model !== 'string' || !/^[a-zA-Z0-9][\w./:-]{0,99}$/.test(model) ||
      typeof effort !== 'string' || !/^(default|none|minimal|low|medium|high|xhigh|max|ultra|persistent)$/.test(effort) ||
      !Array.isArray(files) || files.length > 5 ||
      files.some(f => typeof f?.name !== 'string' || f.name.length > 200 || typeof f.data !== 'string') ||
      files.reduce((size,f) => size + f.data.length, 0) > 8 * 1024 * 1024 + 16) {
    return fail(res,400,'模型或附件参数有误。');
  }
  const fork = action === 'send' && body.fork === true;
  if ((projectId != null && (id || typeof projectId !== 'string' || !/^[a-f0-9]{24}$/.test(projectId))) ||
      (fork && (app !== 'codex' || !id)) || (action === 'send' && ('cwd' in body || 'path' in body))) {
    return fail(res,400,'会话与项目参数不匹配。');
  }
  if (!desktop) return fail(res,503,'本机连接器离线。');
  if (pending.size >= 16) return fail(res,429,'正在处理其他请求，请稍后重试。');
  const key=randomBytes(16).toString('hex');
  const timeout=setTimeout(()=>cancel(key,'等待本机响应超时。'), action==='send'?600000:60000);
  pending.set(key,{action,res,session:token,timeout});
  res.on('close',()=>cancel(key));
  if (action==='send' && path==='/api/send') {
    res.setHeader('Content-Type','application/x-ndjson; charset=utf-8');
    res.flushHeaders();
  }
  notify({key,action,app,id,projectId,fork,access,proof:body.proof,scope:lan?undefined:session.scope,
    title:action==='rename' ? body.title.trim() : undefined,
    refresh:action==='quota' && url.searchParams.get('refresh')==='1',
    owner:session.owner,cursor,background:path==='/api/start',job:method==='POST'?body.job:url.searchParams.get('job'),
    version:Number(url.searchParams.get('v') ?? -1),includeInput:url.searchParams.has('input'),
    text:body.text,model,effort,files});
}
function tlsOptions(dir = existsSync('private/public-tls') ? 'private/public-tls' : 'private') {
  return { key:readFileSync(dir+'/key.pem'), cert:readFileSync(dir+'/cert.pem'), minVersion:'TLSv1.2' };
}
function loadDomainContext() {
  if (!domain || !existsSync('private/domain-tls')) return null;
  const options = tlsOptions('private/domain-tls');
  const leaf = new X509Certificate(options.cert);
  if (!leaf.checkHost(domain)) throw new Error('Certificate does not match RELAY_DOMAIN');
  return createSecureContext(options);
}
let domainContext = loadDomainContext();
const server = httpsServer({
  ...tlsOptions(),
  SNICallback(name, done) {
    // IP-only clients, including the desktop proxy, keep the original TLS context.
    if (domain && name.toLowerCase() === domain && domainContext) return done(null, domainContext);
    done(null, undefined);
  },
  requestTimeout:20000,headersTimeout:10000
},(req,res)=>handle(req,res).catch(()=>fail(res,500,'服务暂时不可用。')));
server.listen(port,'0.0.0.0');
process.on('SIGHUP', () => {
  try {
    const next = loadDomainContext();
    server.setSecureContext(tlsOptions());
    domainContext = next;
    console.log('TLS certificate reloaded');
  } catch {
    console.error('TLS reload failed. Keeping the previous certificate.');
  }
});

if (httpPort) {
  httpServer({requestTimeout:20000,headersTimeout:10000}, (req,res) => {
    handle(req,res).catch(()=>fail(res,500,'服务暂时不可用。'));
  }).listen(httpPort,'0.0.0.0');
}
