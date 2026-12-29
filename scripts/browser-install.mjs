// Downloads the pinned browser kernel into browser/. The binary itself never enters Git.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import yauzl from 'yauzl';

const root = fileURLToPath(new URL('../', import.meta.url));
const pin = JSON.parse(readFileSync(join(root,'desktop','browser','version.json'),'utf8'));
const target = join(root,'browser',pin.version);
const executable = join(target,...pin.executable.split('/'));

if (process.platform !== 'win32') throw new Error('The browser kernel is only pinned for the Windows workstation.');
if (existsSync(executable)) {
  console.log('Browser ' + pin.version + ' is already installed.');
  process.exit(0);
}

mkdirSync(join(root,'browser'),{recursive:true});
const archive = join(root,'browser',pin.version + '.zip.part');
const staging = target + '.part';
rmSync(archive,{force:true});
rmSync(staging,{recursive:true,force:true});
try {
  console.log('Downloading ' + pin.url);
  const proxy = systemProxy();
  // The certificate is always verified. An unreachable revocation list, common behind a proxy, is tolerated;
  // the pinned checksum below is what decides whether the file is used.
  const curl = spawnSync(join(process.env.SystemRoot,'System32','curl.exe'),['--fail','--location','--silent','--show-error',
    '--proto','=https','--ssl-revoke-best-effort','--connect-timeout','20','--retry','2','--speed-limit','1000','--speed-time','60',
    ...(proxy ? ['--proxy',proxy] : []),'--output',archive,pin.url],{stdio:['ignore','inherit','inherit'],windowsHide:true});
  if (curl.status !== 0) throw new Error('Download failed. Check the network or set HTTPS_PROXY, then try again.');
  if (statSync(archive).size !== pin.size) throw new Error('Unexpected download size.');
  const hash = createHash('sha256');
  await pipeline(createReadStream(archive),hash);
  const sha256 = hash.digest('hex');
  console.log('sha256 ' + sha256);
  if (sha256 !== pin.sha256) throw new Error('Checksum mismatch, the download was discarded.');
  await unpack(archive,staging);
  if (!existsSync(join(staging,...pin.executable.split('/')))) throw new Error('The archive does not contain ' + pin.executable);
  renameSync(staging,target);
  console.log('Browser ' + pin.version + ' installed.');
} finally {
  rmSync(archive,{force:true});
  rmSync(staging,{recursive:true,force:true});
}

// curl reads HTTPS_PROXY itself. Otherwise follow the proxy selected in Windows settings.
function systemProxy() {
  if (process.env.HTTPS_PROXY || process.env.https_proxy || process.env.ALL_PROXY) return;
  const key = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
  const value = name => spawnSync('reg.exe',['query',key,'/v',name],{encoding:'utf8',windowsHide:true}).stdout
    ?.match(/REG_(?:SZ|DWORD)\s+(\S+)/)?.[1];
  if (Number(value('ProxyEnable')) !== 1) return;
  const server = value('ProxyServer') || '';
  return server.includes('=') ? /(?:^|;)https=([^;]+)/.exec(server)?.[1] : server || undefined;
}

function unpack(file,folder) {
  const base = resolve(folder);
  return new Promise((done,fail)=>yauzl.open(file,{lazyEntries:true},(error,zip)=>{
    if (error) return fail(error);
    zip.on('error',fail);
    zip.on('end',done);
    zip.on('entry',entry=>{
      const path = resolve(base,entry.fileName);
      if (path !== base && !path.startsWith(base+sep)) return fail(new Error('Unsafe path in archive.'));
      if (entry.fileName.endsWith('/')) {
        mkdirSync(path,{recursive:true});
        return zip.readEntry();
      }
      zip.openReadStream(entry,(problem,stream)=>{
        if (problem) return fail(problem);
        mkdirSync(dirname(path),{recursive:true});
        pipeline(stream,createWriteStream(path)).then(()=>zip.readEntry(),fail);
      });
    });
    zip.readEntry();
  }));
}
