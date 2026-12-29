import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { browserService, hostAllowed, kernelPath, webAddress } from '../desktop/browser/service.mjs';
import { callTool, handleMcp, listenMcp, mcpSession, tools } from '../desktop/browser/tools.mjs';

test('addresses are limited to the web and the optional host list',()=>{
  assert.equal(webAddress('example.com/a').href,'https://example.com/a');
  assert.equal(webAddress('192.0.2.4:8080/x').href,'http://192.0.2.4:8080/x');
  assert.equal(webAddress('localhost:3000').href,'http://localhost:3000/');
  for (const bad of ['file:///C:/secret.txt','javascript:alert(1)','chrome://settings','data:text/html,x','',null]) assert.throws(()=>webAddress(bad));
  assert.equal(hostAllowed([],'https://a.test'),true);
  assert.equal(hostAllowed(['a.test'],'https://b.a.test'),false);
  assert.equal(hostAllowed(['*.a.test'],'https://b.a.test/x'),true);
  assert.equal(hostAllowed(['*.a.test'],'https://evila.test/x'),false);
});

// The rest needs the pinned kernel (npm run browser:install).
const skip = process.platform !== 'win32' ? 'the kernel is pinned for Windows' : !existsSync(kernelPath()) && 'browser kernel not installed';
const folder = mkdtempSync(join(tmpdir(),'relay-browser-'));
const scope = randomBytes(16).toString('hex');
let site, origin, browser;
const page = `<!doctype html><title>Demo</title><body style="margin:0">
<button id=b style="position:absolute;left:100px;top:100px;width:200px;height:60px" onclick="this.textContent='clicked '+(event.clientX)+','+(event.clientY)">Press me</button>
<form style="position:absolute;top:200px" onsubmit="event.preventDefault();document.title='sent '+t.value"><input id=t aria-label=Name><input id=p type=password aria-label=Secret><button>Send</button></form>
<input id=f type=file aria-label=File style="position:absolute;top:300px" onchange="document.title=this.files[0].name">
<button style="position:absolute;top:350px" onclick="document.title='answer '+confirm('Delete it?')">Ask</button>
<a style="position:absolute;top:400px" href="/popup" target=_blank>Popup</a>
<a style="position:absolute;top:450px" href="/file" download="report.txt">Download</a></body>`;
before(async()=>{
  if (skip) return;
  site = createServer((req,res)=>{
    if (req.url === '/file') return res.writeHead(200,{'Content-Disposition':'attachment; filename="report.txt"'}).end('report');
    res.writeHead(200,{'Content-Type':'text/html'}).end(req.url === '/popup' ? '<title>Popup</title>hello popup' : page);
  }).listen(0,'127.0.0.1');
  await once(site,'listening');
  origin = 'http://127.0.0.1:' + site.address().port;
  browser = browserService({profile:join(folder,'profile'),downloads:join(folder,'downloads'),hosts:[]});
});
after(async()=>{
  await browser?.close();
  site?.close();
  site?.closeAllConnections();
  rmSync(folder,{recursive:true,force:true,maxRetries:10,retryDelay:200});
});
const say = async (name,args)=>(await callTool(browser,name,args)).content[0].text;
const find = async label => {
  const tree = await say('browser_snapshot');
  const row = tree.split('\n').find(item=>item.includes(label));
  return /\[ref=((?:f\d+)?e\d+)\]/.exec(row || '')?.[1] ?? assert.fail(label + ' not in ' + tree);
};
const title = async()=>(await browser.state()).tabs.find(row=>row.active).title;

test('assistant tools read, click, fill, upload and answer dialogs',{skip},async()=>{
  assert.match(await say('browser_open',{url:origin}),/Page: Demo/);
  await say('browser_click',{ref:await find('Press me')});
  assert.match(await say('browser_snapshot'),/clicked 200,130/);
  await say('browser_fill',{ref:await find('textbox "Name"'),text:'王 "x"',submit:true});
  assert.equal(await title(),'sent 王 "x"');
  writeFileSync(join(folder,'paper.zip'),'zip');
  await say('browser_upload',{ref:await find('"File"'),paths:[join(folder,'paper.zip')]});
  assert.equal(await title(),'paper.zip');
  await assert.rejects(say('browser_upload',{ref:await find('"File"'),paths:['relative.txt']}),/not found/);
  assert.match(await say('browser_click',{ref:await find('"Ask"')}),/confirm dialog: Delete it\?/);
  await assert.rejects(say('browser_snapshot'),/browser_dialog/);
  await say('browser_dialog',{accept:false});
  assert.equal(await title(),'answer false');
  const shot = (await callTool(browser,'browser_screenshot')).content[0];
  assert.equal(shot.mimeType,'image/jpeg');
  assert.equal(Buffer.from(shot.data,'base64').subarray(0,2).toString('hex'),'ffd8');
});

test('popups become the current tab and downloads are kept',{skip},async()=>{
  await say('browser_click',{ref:await find('link "Popup"')});
  for (let i=0;i<50 && await title() !== 'Popup';i++) await browser.wait(100);
  assert.match(await say('browser_snapshot'),/hello popup/);
  const {tabs} = await browser.state();
  await say('browser_tabs',{action:'close',id:tabs.find(row=>row.active).id});
  await say('browser_click',{ref:await find('link "Download"')});
  for (let i=0;i<50 && browser.saved()[0]?.status !== 'saved';i++) await browser.wait(100);
  assert.equal(readFileSync(browser.saved()[0].path,'utf8'),'report');
});

test('only one side operates, and passwords stay with the person',{skip},async()=>{
  await say('browser_open',{url:origin});
  const secret = await find('textbox "Secret"');
  await assert.rejects(say('browser_fill',{ref:secret,text:'x'}),/user only/);
  const send = (...events)=>browser.panel({action:'browser-input',scope,body:{view:'a',events}});
  await assert.rejects(send({type:'text',text:'x'}),/AI 操作/);
  await send({type:'control',value:'human'});
  await assert.rejects(say('browser_snapshot'),/user is operating/);
  await assert.rejects(say('browser_screenshot'),/user is operating/);
  const box = await browser.page().locator('#p').boundingBox();
  const at = {x:box.x+10,y:box.y+5};
  await send({type:'down',...at},{type:'up',...at},{type:'text',text:'marker-7Qz'});
  assert.equal(await browser.page().locator('#p').inputValue(),'marker-7Qz');
  await send({type:'control',value:'ai'});
  const tree = await say('browser_snapshot');
  assert.doesNotMatch(tree,/marker-7Qz/);
  await assert.rejects(say('browser_fill',{text:'y'}),/user only/);
  await assert.rejects(say('browser_press',{key:'y'}),/user only/);
});

test('asking the user waits until the browser is handed back',{skip},async()=>{
  const asking = say('browser_ask_user',{message:'Please sign in'});
  await browser.wait(200);
  for (let i=0;i<50 && browser.operator() !== 'human';i++) await new Promise(done=>setTimeout(done,20));
  assert.equal((await browser.state()).request,'Please sign in');
  browser.setControl('ai');
  assert.match(await asking,/handed the browser back/);
});

test('the panel needs a login, streams frames to several pages and hands back when the last one closes',{skip},async()=>{
  await assert.rejects(browser.panel({action:'browser-frame',body:{view:'a'}}),/HTTPS/);
  const other = randomBytes(16).toString('hex');
  const watch = async (login,view)=>{
    let after = 0, image;
    for (let i=0;i<20 && !image;i++) {
      const frame = await browser.panel({action:'browser-frame',scope:login,body:{view,after}});
      after = frame.version;
      image = frame.image;
    }
    assert.equal(Buffer.from(image,'base64').subarray(0,2).toString('hex'),'ffd8');
  };
  await watch(scope,'a');
  await watch(other,'b');
  await browser.panel({action:'browser-input',scope,body:{view:'a',events:[{type:'control',value:'human'}]}});
  await browser.panel({action:'browser-close',scope,body:{view:'a'}});
  assert.equal(browser.operator(),'human');
  await browser.panel({action:'browser-close',scope:other,body:{view:'b'}});
  assert.equal(browser.operator(),'ai');
});

test('the workbench learns when an assistant starts using the browser or needs the user',{skip},async t=>{
  const start = browser.activity().use;
  const now = Date.now();
  t.mock.method(Date,'now',()=>now+61000);
  assert.equal(browser.activity().active,false);
  await say('browser_tabs',{action:'list'});
  await say('browser_tabs',{action:'list'});
  assert.deepEqual(browser.activity(),{use:start+1,active:true,asking:false});
  // A cancelled request stops waiting and leaves no pending question.
  const control = new AbortController();
  const asking = callTool(browser,'browser_ask_user',{message:'Sign in'},control.signal);
  await new Promise(done=>setTimeout(done,300));
  assert.deepEqual(browser.activity(),{use:start+2,active:true,asking:true});
  control.abort();
  assert.match((await asking).content[0].text,/Still waiting/);
  browser.setControl('ai');
  assert.equal(browser.activity().asking,false);
});

test('the host list also stops redirects and clicked links',{skip},async()=>{
  const limited = browserService({profile:join(folder,'limited'),downloads:folder,hosts:['127.0.0.1']});
  const hop = createServer((req,res)=>res.writeHead(302,{Location:'http://localhost:' + site.address().port}).end()).listen(0,'127.0.0.1');
  await once(hop,'listening');
  try {
    await assert.rejects(limited.visit('https://example.com'),/RELAY_BROWSER_HOSTS/);
    await assert.rejects(limited.visit('http://127.0.0.1:' + hop.address().port),/RELAY_BROWSER_HOSTS/);
    for (let i=0;i<50 && limited.page().url() !== 'about:blank';i++) await limited.wait(100);
    assert.equal(limited.page().url(),'about:blank');
    await limited.visit(origin);
    assert.equal(limited.page().url(),origin + '/');
  } finally {
    await limited.close();
    hop.close();
    hop.closeAllConnections();
  }
});

test('the stdio entry reaches the bridge and refuses strangers',{skip},async()=>{
  const file = join(folder,'mcp.json');
  const server = listenMcp(file,browser);
  await once(server,'listening');
  const start = target => spawn(process.execPath,[new URL('../desktop/browser/mcp.mjs',import.meta.url).pathname.replace(/^\/([A-Z]:)/i,'$1'),target],{stdio:['pipe','pipe','ignore']});
  const child = start(file);
  const rows = createInterface({input:child.stdout})[Symbol.asyncIterator]();
  const call = async (id,method,params)=>{
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params}) + '\n');
    return JSON.parse((await rows.next()).value);
  };
  assert.equal((await call(1,'initialize',{protocolVersion:'2025-06-18'})).result.serverInfo.name,'relay_browser');
  assert.equal((await call(2,'tools/list')).result.tools.length,tools.length);
  assert.match((await call(3,'tools/call',{name:'browser_tabs',arguments:{action:'list'}})).result.content[0].text,/127\.0\.0\.1/);
  child.kill();
  const wrong = join(folder,'wrong.json');
  writeFileSync(wrong,JSON.stringify({...JSON.parse(readFileSync(file,'utf8')),token:'nope'}));
  const stranger = start(wrong);
  stranger.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'}) + '\n');
  let leaked = '';
  stranger.stdout.on('data',chunk=>{ leaked += chunk; });
  await once(stranger,'close');
  assert.equal(leaked,'');
  server.close();
});

test('tool errors do not repeat page text or typed text',async()=>{
  const stub = {operator:()=>'ai',ensure(){ throw new Error('Timeout\nCall log: fill("marker")'); }};
  const {result} = await handleMcp({id:1,method:'tools/call',params:{name:'browser_open',arguments:{url:'x'}}},stub);
  assert.equal(result.isError,true);
  assert.equal(result.content[0].text,'Timeout');
  assert.equal(await handleMcp({method:'notifications/initialized'},stub),undefined);
});

test('a cancelled call stops while others continue',async()=>{
  let control = 'ai';
  const stub = {operator:()=>control,async ensure(){},setControl(value){ control = value; },
    wait:(ms,signal)=>new Promise(done=>signal.addEventListener('abort',done,{once:true}))};
  const serve = mcpSession(stub);
  const waiting = serve({id:7,method:'tools/call',params:{name:'browser_ask_user',arguments:{message:'x'}}});
  await new Promise(done=>setTimeout(done,20));
  assert.equal(await serve({method:'notifications/cancelled',params:{requestId:7}}),undefined);
  assert.match((await waiting).result.content[0].text,/Still waiting/);
});
