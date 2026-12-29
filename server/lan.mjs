import nacl from '../public/vendor/nacl.min.js';
import { randomBytes } from 'node:crypto';

const keyPair = nacl.box.keyPair();
const challenges = new Map();
const b64 = bytes => Buffer.from(bytes).toString('base64');

setInterval(() => {
  for (const [nonce,item] of challenges) if (item.expires < Date.now()) challenges.delete(nonce);
},30000).unref();

export function challenge(ip) {
  if (challenges.size >= 2048) return null;
  const nonce = randomBytes(24).toString('base64');
  challenges.set(nonce,{ip,expires:Date.now()+60000});
  return {nonce,key:b64(keyPair.publicKey)};
}

// Single-use challenges keep captured requests from being replayed. The public
// page itself still relies on a trusted LAN for delivery when using HTTP.
export function openRequest(ip, packet) {
  const item=challenges.get(packet.nonce);
  if (!item || item.ip!==ip || item.expires<Date.now()) throw new Error('Invalid challenge');
  challenges.delete(packet.nonce);
  const clientKey = Buffer.from(packet.key,'base64');
  const bytes = nacl.box.open(Buffer.from(packet.box,'base64'),Buffer.from(packet.nonce,'base64'),clientKey,keyPair.secretKey);
  if (!bytes) throw new Error('Invalid request');
  const request=JSON.parse(Buffer.from(bytes).toString('utf8'));
  if (!['GET','POST'].includes(request.method) || typeof request.url!=='string' ||
      !request.url.startsWith('/api/') || !request.body || typeof request.body!=='object') {
    throw new Error('Invalid API request');
  }
  let seq=0;
  function encode(value) {
    const nonce=randomBytes(24);
    const data=Buffer.from(JSON.stringify({seq:seq++,value}));
    return {nonce:b64(nonce),box:b64(nacl.box(data,nonce,clientKey,keyPair.secretKey))};
  }
  return {request,encode};
}
