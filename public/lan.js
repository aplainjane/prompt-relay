'use strict';

// The page and challenge key arrive over HTTP. This mode requires a trusted LAN.
const lanFetch = (() => {
  const tokenKey = 'relay.token';
  const utf8 = new TextEncoder();
  const decode = new TextDecoder();

  function failure(message) {
    const error = new Error(message);
    error.name = 'RelayError';
    return error;
  }

  function base64(bytes) {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 8192) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
    }
    return btoa(binary);
  }

  function bytes(encoded, length) {
    if (typeof encoded !== 'string') throw failure('缺少加密数据，请重试。');
    let binary;
    try {
      binary = atob(encoded);
    } catch {
      throw failure('加密数据格式错误，请重试。');
    }
    if (length && binary.length !== length) throw failure('加密参数错误，请重新连接。');
    const result = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) result[i] = binary.charCodeAt(i);
    return result;
  }

  function parse(line) {
    try {
      return JSON.parse(line);
    } catch {
      throw failure('服务返回的数据不完整，请重试。');
    }
  }

  async function* values(response, serverKey, secretKey) {
    if (!response.body) throw failure('服务没有返回数据，请重试。');
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let seq = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        buffer += decoder.decode(value, { stream: !done });
        const lines = buffer.split('\n');
        buffer = done ? '' : lines.pop();
        for (const line of lines) {
          if (!line.trim()) continue;
          const frame = parse(line);
          if (!frame?.box && typeof frame?.error === 'string') throw failure(frame.error);
          const raw = nacl.box.open(bytes(frame?.box), bytes(frame.nonce, 24), serverKey, secretKey);
          if (!raw) throw failure('无法验证回复，请重新连接。');
          const packet = parse(decode.decode(raw));
          if (packet?.seq !== seq || !packet.value) throw failure('回复顺序或内容异常，请重试。');
          seq++;
          yield packet.value;
        }
        if (done) break;
      }
      if (!seq) throw failure('服务没有返回数据，请重试。');
    } finally {
      reader.releaseLock();
      secretKey.fill(0);
    }
  }

  return async function lanFetch(url, options) {
    if (!window.nacl?.box) throw failure('加密组件加载失败，请刷新网页。');
    const token = sessionStorage.getItem(tokenKey) || '';
    if (url === '/api/logout') sessionStorage.removeItem(tokenKey);
    const init = { cache: 'no-store', mode: 'same-origin', redirect: 'error', signal: options.signal };
    const challenge = await fetch('/api/challenge', init);
    if (!challenge.ok) {
      if (challenge.status === 401) sessionStorage.removeItem(tokenKey);
      return challenge;
    }
    const { key, nonce } = parse(await challenge.text());
    const serverKey = bytes(key, 32);
    const pair = nacl.box.keyPair();
    const payload = { method: options.method || 'GET', url, body: options.body ? JSON.parse(options.body) : {}, token };
    const encrypted = nacl.box(utf8.encode(JSON.stringify(payload)), bytes(nonce, 24), serverKey, pair.secretKey);
    const response = await fetch('/api/box', {
      ...init,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: base64(pair.publicKey), nonce, box: base64(encrypted) }),
    });
    if (response.status === 401 && sessionStorage.getItem(tokenKey) === token) sessionStorage.removeItem(tokenKey);
    const packets = values(response, serverKey, pair.secretKey);
    if (response.ok && url === '/api/send') {
      const stream = new ReadableStream({
        async pull(controller) {
          const next = await packets.next();
          if (next.done) controller.close();
          else controller.enqueue(utf8.encode(JSON.stringify(next.value) + '\n'));
        },
        cancel() { return packets.return(); },
      });
      return new Response(stream, { status: response.status });
    }
    let value;
    try {
      for await (const packet of packets) value = packet;
    } catch (error) {
      if (response.ok || error.name === 'AbortError') throw error;
      value = { error: error.message };
    }
    if (response.ok && url === '/api/login') {
      if (!value.token) throw failure('没有收到会话令牌，请重新登录。');
      sessionStorage.setItem(tokenKey, value.token);
      delete value.token;
    }
    return { ok: response.ok, status: response.status, json: async () => value };
  };
})();
