import { existsSync, readFileSync } from 'node:fs';
import { rootCertificates } from 'node:tls';
import { createServer } from 'node:http';
import { request } from 'node:https';
import { isIPv4 } from 'node:net';

const address = '127.0.0.1';
const localPort = 18444;
const localHost = address + ':' + localPort;
const localOrigin = 'http://' + localHost;
const getPaths = new Set(['/', '/app.js', '/markdown-it.min.js', '/files.js', '/relay.svg', '/access.js', '/browser.js', '/style.css', '/lucide.min.js', '/nacl.min.js', '/lan.js', '/api/status', '/api/jobs','/api/job','/api/models','/api/commands','/api/quota', '/api/list', '/api/read']);
const postPaths = new Set(['/api/login', '/api/logout', '/api/preferences','/api/start','/api/steer','/api/stop','/api/send', '/api/rename','/api/ticket', '/api/unlock',
  '/api/browser/open','/api/browser/frame','/api/browser/input','/api/browser/close']);
const responseHeaders = [
  'content-type', 'cache-control', 'content-security-policy', 'x-content-type-options', 'referrer-policy',
];

function fail(res, code, error) {
  if (res.destroyed) return;
  if (res.headersSent) return res.destroy();
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ error }));
}

function forward(req, res, target) {
  const post = req.method === 'POST';
  const path = req.url.split('?', 1)[0];
  const routes = post ? postPaths : getPaths;
  if ((!post && req.method !== 'GET') || !routes.has(path)) return fail(res, 404, '地址无效');

  // Allow a top-level visit from a link, but never rewrite a foreign API origin.
  const origin = req.headers.origin;
  const site = req.headers['sec-fetch-site'];
  if (req.headersDistinct.host?.length !== 1 || req.headers.host !== localHost ||
      ((post || origin !== undefined) && origin !== localOrigin) ||
      (path.startsWith('/api/') && site && site !== 'same-origin' && site !== 'none')) {
    return fail(res, 403, '请求来源不符');
  }
  const headers = { host: target.hostHeader };
  if (post) {
    if (req.headers['content-type']?.split(';', 1)[0] !== 'application/json') {
      return fail(res, 415, '仅支持 JSON 请求');
    }
    if (Number(req.headers['content-length']) > 13 * 1024 * 1024) return fail(res, 413, '消息太长');
    headers.origin = 'https://' + target.hostHeader;
    headers['content-type'] = 'application/json';
  }
  const cookie = req.headers.cookie?.match(/(?:^|;\s*)(__Host-relay=[a-f0-9]{64})(?:;|$)/);
  if (cookie && path.startsWith('/api/')) headers.cookie = cookie[1];

  const upstream = request({
    hostname: target.host, port: target.port, ca: target.ca, rejectUnauthorized: true,
    method: req.method, path: req.url, headers,
  }, reply => {
    reply.on('error', () => fail(res, 502, '远端响应中断'));
    for (const key of responseHeaders) {
      if (reply.headers[key]) res.setHeader(key, reply.headers[key]);
    }
    if (path === '/api/login' || path === '/api/logout') {
      const session = reply.headers['set-cookie']?.find(value =>
        /^__Host-relay=(?:[a-f0-9]{64})?; Secure; HttpOnly; Path=\/; SameSite=Strict; Max-Age=\d+$/.test(value));
      if (session) res.setHeader('Set-Cookie', session);
    }
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.writeHead(reply.statusCode);
    res.flushHeaders();
    reply.pipe(res);
  });
  upstream.setTimeout(360000, () => upstream.destroy(new Error('timeout')));
  upstream.on('error', () => fail(res, 502, '无法连接远端服务，请检查网络和证书'));
  res.on('close', () => { if (!res.writableFinished) upstream.destroy(); });
  req.on('error', () => upstream.destroy());
  if (post) req.pipe(upstream);
  else upstream.end();
}

export function listenLocal() {
  const host = process.env.RELAY_HOST;
  const port = Number(process.env.RELAY_PORT || 18443);
  if (!isIPv4(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
    console.error('本机网页入口未启动，请检查 RELAY_HOST 和 RELAY_PORT');
    return;
  }
  try {
    const privateCA = new URL('./relay-ca.pem', import.meta.url);
    const ca = existsSync(privateCA) ? [...rootCertificates, readFileSync(privateCA)] : undefined;
    const target = { host, port, ca, hostHeader: new URL('https://' + host + ':' + port).host };
    const server = createServer((req, res) => forward(req, res, target));
    server.on('error', error => console.error(
      error.code === 'EADDRINUSE' ? '本机网页端口 18444 已占用' : '本机网页入口启动失败，错误码 ' + error.code,
    ));
    server.listen(localPort, address, () => console.log('本机访问 ' + localOrigin));
    return server;
  } catch (error) {
    console.error('本机网页入口未启动，请检查 relay-ca.pem，错误码 ' + error.code);
  }
}
