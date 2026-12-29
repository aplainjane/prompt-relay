import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// One browser on the workstation, used by the person at the workbench and by the assistants.
// Only one side operates at a time. Its login state lives outside the repository.
export const viewport = {width:1280,height:800};
const watchAge = 40000;
const leaseAge = 5*60000;
const keyName = /^(?:(?:Control|Shift|Alt|Meta)\+){0,4}(?:[^\s\x00-\x1f]|[A-Z][A-Za-z0-9]{1,20})$/u;

export function kernelPath() {
  const root = fileURLToPath(new URL('../../',import.meta.url));
  const pin = JSON.parse(readFileSync(join(root,'desktop','browser','version.json'),'utf8'));
  return join(root,'browser',pin.version,...pin.executable.split('/'));
}
export function dataFolder() {
  return join(process.env.LOCALAPPDATA || homedir(),'PromptRelay');
}
export function webAddress(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 4000) throw new Error('请输入网址。');
  let text = value.trim();
  if (!/^[a-z][a-z0-9+.-]*:/i.test(text) || /^[^/?#:]+:\d+(?:[/?#]|$)/.test(text)) {
    text = (/^(?:localhost|\d{1,3}(?:\.\d{1,3}){3})(?:[:/?#]|$)/i.test(text) ? 'http://' : 'https://') + text;
  }
  let url;
  try { url = new URL(text); } catch { throw new Error('网址无效。'); }
  if (!['http:','https:'].includes(url.protocol)) throw new Error('只能打开 http 或 https 网址。');
  return url;
}
export function hostAllowed(hosts, address) {
  if (!hosts.length) return true;
  let name;
  try { name = new URL(address).hostname.toLowerCase(); } catch { return false; }
  return hosts.some(host=>host.startsWith('*.') ? name.endsWith(host.slice(1)) : name === host);
}

export function browserService({
  profile = join(dataFolder(),'browser-profile'),
  downloads = join(dataFolder(),'browser-downloads'),
  executable = kernelPath(),
  hosts = (process.env.RELAY_BROWSER_HOSTS || '').split(',').map(host=>host.trim().toLowerCase()).filter(Boolean),
} = {}) {
  let context = null, opening = null, page = null;
  let cast = null, casting = Promise.resolve();
  let control = 'ai', request = '', lease = 0;
  let version = 0, image = null, imageVersion = 0;
  // The signed-in pages watching the panel, by login and page.
  const viewers = new Map();
  let viewed = 0;
  // A new number tells the workbench to open its panel. A pause of a minute starts a new use.
  let use = 0, usedAt = 0;
  let dialog = null, nextTab = 0;
  let saved = [];
  const tabs = new Map();
  const waiting = new Set();
  const dialogWaiters = new Set();

  function changed() {
    version++;
    for (const wake of [...waiting]) wake();
  }
  function wait(ms, signal) {
    return new Promise(done=>{
      const finish = ()=>{
        clearTimeout(timer);
        waiting.delete(finish);
        signal?.removeEventListener('abort',finish);
        done();
      };
      const timer = setTimeout(finish,ms);
      waiting.add(finish);
      signal?.addEventListener('abort',finish,{once:true});
    });
  }

  async function launch() {
    if (!existsSync(executable)) throw new Error('浏览器内核未安装，请在工作站的项目目录运行 npm run browser:install。');
    const {chromium} = await import('playwright-core');
    mkdirSync(profile,{recursive:true,mode:0o700});
    let next;
    try {
      // Playwright talks to the kernel over a private pipe, so no debugging port is opened.
      next = await chromium.launchPersistentContext(profile,{
        executablePath:executable,headless:true,chromiumSandbox:true,viewport,acceptDownloads:true,
        handleSIGINT:false,handleSIGTERM:false,handleSIGHUP:false,
      });
    } catch {
      throw new Error('浏览器未能启动，请确认没有另一个工作台正在使用同一份浏览器资料。');
    }
    next.setDefaultTimeout(15000);
    next.setDefaultNavigationTimeout(30000);
    if (hosts.length) await next.route('**/*',route=>{
      const asked = route.request();
      if (asked.isNavigationRequest() && !hostAllowed(hosts,asked.url())) return route.abort('blockedbyclient');
      return route.fallback();
    });
    next.on('page',adopt);
    next.on('close',()=>{
      if (context !== next) return;
      context = page = cast = dialog = image = null;
      tabs.clear();
      changed();
    });
    context = next;
    for (const item of next.pages()) adopt(item);
    if (!page) await next.newPage();
  }
  async function ensure() {
    if (context) {
      if (!page) await context.newPage();
      return;
    }
    opening ||= launch().finally(()=>{ opening = null; });
    await opening;
  }

  function adopt(item) {
    if ([...tabs.values()].includes(item)) return;
    const id = String(++nextTab);
    tabs.set(id,item);
    item.on('dialog',box=>{
      dialog = {box,page:item,type:box.type(),message:box.message().slice(0,500)};
      for (const wake of [...dialogWaiters]) wake();
      show(item);
    });
    item.on('download',async download=>{
      const name = download.suggestedFilename().replace(/[^\p{L}\p{N}._ ()-]/gu,'_').slice(-120) || 'download';
      const path = join(downloads,Date.now()+'-'+name);
      const entry = {name,path,status:'saving'};
      saved = [...saved,entry].slice(-5);
      changed();
      try { await download.saveAs(path); entry.status = 'saved'; }
      catch { entry.status = 'failed'; }
      changed();
    });
    item.on('framenavigated',frame=>{
      if (frame !== item.mainFrame()) return;
      // Routing does not see server redirects, so leave a page outside the list at once.
      if (/^https?:/.test(frame.url()) && !hostAllowed(hosts,frame.url())) item.goto('about:blank').catch(()=>{});
      changed();
    });
    item.on('load',changed);
    item.on('close',()=>{
      tabs.delete(id);
      if (dialog?.page === item) dialog = null;
      if (page === item) {
        page = null;
        image = null;
        const rest = [...tabs.values()];
        if (rest.length) show(rest.at(-1));
      }
      changed();
    });
    show(item);
  }
  function show(item) {
    if (page !== item) {
      page = item;
      image = null;
      item.bringToFront().catch(()=>{});
    }
    changed();
    syncCast();
  }

  // Frames are produced only while someone is watching.
  function syncCast() {
    casting = casting.then(async()=>{
      const target = context && watching() ? page : null;
      if (cast?.page === target) return;
      const old = cast;
      cast = null;
      if (old) await old.session.detach().catch(()=>{});
      if (!target) return;
      const session = await context.newCDPSession(target);
      const mine = cast = {page:target,session};
      session.on('Page.screencastFrame',event=>{
        if (cast === mine) {
          image = event.data;
          changed();
          imageVersion = version;
        }
        // Acknowledging late caps the rate at about eight frames per second.
        setTimeout(()=>session.send('Page.screencastFrameAck',{sessionId:event.sessionId}).catch(()=>{}),120).unref();
      });
      await session.send('Page.startScreencast',{format:'jpeg',quality:60,maxWidth:viewport.width,maxHeight:viewport.height});
    }).catch(()=>{ cast = null; });
    return casting;
  }
  function watching() {
    for (const [key,at] of viewers) if (Date.now()-at >= watchAge) viewers.delete(key);
    return viewers.size > 0;
  }
  const idle = setInterval(()=>{ if (cast && !watching()) syncCast(); },10000);
  idle.unref();

  // A native dialog freezes the page. Stop waiting for the action that opened it.
  async function act(work) {
    let wake;
    const opened = new Promise(done=>{ wake = done; dialogWaiters.add(done); });
    const running = Promise.resolve().then(work);
    running.catch(()=>{});
    try { return await Promise.race([running,opened]); }
    finally { dialogWaiters.delete(wake); }
  }
  async function answer(accept, text) {
    if (!dialog) throw new Error('页面没有等待处理的对话框。');
    const {box} = dialog;
    dialog = null;
    changed();
    if (accept) await box.accept(typeof text === 'string' ? text : undefined);
    else await box.dismiss();
  }
  const outside = () => new Error('该网站不在 RELAY_BROWSER_HOSTS 允许的范围内。');
  async function visit(address) {
    const url = webAddress(address);
    if (!hostAllowed(hosts,url.href)) throw outside();
    await ensure();
    let landed = null;
    try { landed = await act(()=>page.goto(url.href,{waitUntil:'domcontentloaded'})); }
    catch (error) {
      if (!hostAllowed(hosts,page?.url()) && page?.url() !== 'about:blank') throw outside();
      const code = /net::(ERR_[A-Z_]+)/.exec(error?.message || '')?.[1];
      if (code === 'ERR_ABORTED') return; // Downloads and superseded navigations.
      throw new Error('网页未能打开' + (code ? '（' + code + '）' : '，请稍后重试') + '。');
    }
    if (landed && !hostAllowed(hosts,landed.url())) throw outside();
  }
  async function history(action) {
    await ensure();
    const go = {back:()=>page.goBack({waitUntil:'commit'}),forward:()=>page.goForward({waitUntil:'commit'}),
      reload:()=>page.reload({waitUntil:'commit'})}[action];
    if (!go) throw new Error('浏览器操作无效。');
    await act(go);
  }
  async function tab(action, id) {
    await ensure();
    if (action === 'new') return void await context.newPage();
    const item = tabs.get(String(id));
    if (!item) throw new Error('标签页已关闭。');
    if (action === 'close') {
      await item.close();
      if (!tabs.size && context) await context.newPage();
    } else show(item);
  }

  function operator() {
    // A person who leaves without handing back does not block the assistants forever.
    if (control === 'human' && Date.now() > Math.max(lease,viewed+leaseAge)) setControl('ai');
    return control;
  }
  function setControl(value, reason = '', keep = 0) {
    control = value;
    request = value === 'human' ? reason : '';
    lease = value === 'human' ? Date.now()+keep : 0;
    changed();
  }

  async function state() {
    const rows = await Promise.all([...tabs].map(async([id,item])=>({
      id,url:item.url(),active:item === page,
      title:dialog ? '' : await Promise.race([item.title(),new Promise(done=>setTimeout(done,300,''))]).catch(()=>''),
    })));
    return {
      running:!!context,control:operator(),request,tabs:rows,url:page?.url() || '',...viewport,
      dialog:dialog && {type:dialog.type,message:dialog.message},
      downloads:saved.map(({name,status})=>({name,status})),
    };
  }

  async function perform(event) {
    if (!event || typeof event !== 'object') throw new Error('操作无效。');
    const {type} = event;
    if (type === 'control') {
      if (!['ai','human'].includes(event.value)) throw new Error('操作无效。');
      return setControl(event.value);
    }
    if (operator() !== 'human') throw new Error('目前由 AI 操作，请先切换到“我来操作”。');
    if (type === 'dialog') return answer(event.accept === true,event.text);
    if (type === 'goto') return visit(event.url);
    if (type === 'history') return history(event.action);
    if (type === 'tab') return tab(event.action,event.id);
    await ensure();
    if (dialog) throw new Error('请先处理网页弹出的对话框。');
    if (['move','down','up','wheel'].includes(type)) {
      const x = Number(event.x), y = Number(event.y);
      if (!(x >= 0 && x <= viewport.width && y >= 0 && y <= viewport.height)) throw new Error('操作位置无效。');
      const button = event.button === 'right' ? 'right' : 'left';
      const clickCount = Math.min(3,Math.max(1,Number(event.count) || 1));
      await act(async()=>{
        await page.mouse.move(x,y);
        if (type === 'down') await page.mouse.down({button,clickCount});
        if (type === 'up') await page.mouse.up({button,clickCount});
        if (type === 'wheel') await page.mouse.wheel(clamp(event.dx),clamp(event.dy));
      });
    } else if (type === 'key') {
      if (typeof event.key !== 'string' || !keyName.test(event.key)) throw new Error('按键无效。');
      await act(()=>page.keyboard.press(event.key)).catch(()=>{});
    } else if (type === 'text') {
      if (typeof event.text !== 'string' || event.text.length > 20000) throw new Error('文字过长。');
      await act(()=>event.text.length > 40 ? page.keyboard.insertText(event.text) : page.keyboard.type(event.text));
    } else throw new Error('操作无效。');
  }

  // The relay server has already checked the login. Signing in to the workbench is the only sign-in.
  async function panel({action,scope,body}, signal) {
    if (!/^[a-f0-9]{32}$/.test(scope || '')) throw new Error('浏览器仅限 HTTPS 登录后使用。');
    const key = scope + ':' + (/^[a-z0-9]{1,32}$/i.test(body?.view || '') ? body.view : '');
    if (action === 'browser-close') {
      viewers.delete(key);
      if (!watching() && control === 'human') setControl('ai');
      await syncCast();
      return {ok:true};
    }
    viewed = Date.now();
    if (action === 'browser-input') {
      if (!Array.isArray(body.events) || body.events.length > 100) throw new Error('操作无效。');
      for (const event of body.events) {
        signal?.throwIfAborted();
        await perform(event);
      }
      return {ok:true};
    }
    if (action !== 'browser-frame') throw new Error('操作无效。');
    if (!viewers.has(key) && viewers.size >= 8) throw new Error('打开浏览器面板的页面过多，请先关闭一些。');
    viewers.set(key,viewed);
    await ensure();
    if (!cast) syncCast();
    const after = Number.isSafeInteger(body.after) ? body.after : 0;
    if (version <= after) await wait(25000,signal);
    signal?.throwIfAborted();
    viewed = Date.now();
    if (viewers.has(key)) viewers.set(key,viewed);
    const reached = version;
    return {version:reached,state:await state(),image:image && imageVersion > after ? image : undefined};
  }
  function used(asking) {
    const now = Date.now();
    if (now-usedAt > 60000 || (asking && operator() !== 'human')) use++;
    usedAt = now;
  }
  function activity() {
    return {use,active:Date.now()-usedAt < 60000,asking:operator() === 'human' && !!request};
  }

  return {
    ensure,act,visit,history,tab,answer,state,panel,setControl,operator,wait,used,activity,
    page:()=>page,dialog:()=>dialog,saved:()=>saved,
    async close() {
      clearInterval(idle);
      const old = context;
      if (old) await old.close().catch(()=>{});
    },
  };
}
function clamp(value) { return Math.max(-5000,Math.min(5000,Number(value) || 0)); }

let shared;
export function sharedBrowser() { return shared ||= browserService(); }
// Without the kernel the assistants simply do not see the browser tools.
export function browserReady() { return process.env.RELAY_BROWSER !== '0' && existsSync(kernelPath()); }
