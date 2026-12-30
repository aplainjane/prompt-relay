'use strict';

const byId = id => document.getElementById(id);
const useLan = location.protocol === 'http:' && location.hostname !== '127.0.0.1';
byId('lan-note').hidden = !useLan;
const clients = {
  codex: { name: 'Codex', icon: 'square-terminal' },
  claude: { name: 'Claude Cage', icon: 'asterisk' },
  antigravity: { name: 'Antigravity', icon: 'orbit' },
};
const chat = byId('scroll');
const input = byId('prompt');
const dialog = byId('transfer');
const accessDialog = byId('access-dialog');
const secureAccess = window.isSecureContext && (location.protocol === 'https:' || location.hostname === '127.0.0.1');
const project = byId('project');
const projectFilter = byId('project-filter');
const projectChoices = new Map();
const projectFilters = new Map();
const drafts = new Map();
const draftPrefix='relay.draft.v1.';
const cursors=new Map();
let composerKey=null;
let draftTimer;
let editRevision=0;
const groupStates = new Map();
const modelChoices = new Map();
const effortChoices = new Map();
let availableModels = [];
const fileDrafts = new Map();
let setupMode;
let attachments = [];
let forwardedFiles = [];
let loadingFiles = false;
const pageSize = 40;
const maxLength = 32000;
let app = 'codex';
let id = null;
let authenticated = false;
let online = false;
let reading = false;
let loadingProjects = false;
let stream = null; // Only the job attached to the visible conversation.
let generation = 0;
let restoringModel = false;
const jobs = new Map();
const tabState = new Map();
const histories = new Map();
const cache = new Map();
const pending = new Map();
let preferenceVersion=-1;
let preferenceQueue=[];
function applyPreferences(values) {
  if (!values || !Number.isSafeInteger(values.version) || values.version<=preferenceVersion || preferenceQueue.length) return;
  preferenceVersion=values.version;
  for (const [key,value] of Object.entries(values.models)) modelChoices.set(key,value);
  for (const [key,value] of Object.entries(values.efforts)) effortChoices.set(key,value);
  savePreferences();
  if (!stream && byId('model').dataset.app===app) renderModels(availableModels);
}
async function syncPreferences(client,seed=false) {
  if (preferenceVersion<0) return;
  const model=modelChoices.get(client) || 'default';
  const effort=effortChoices.get(client+':'+model) || 'default';
  const queue=preferenceQueue;
  queue.push({app:client,model,effort,seed});
  if (queue.length>1) return;
  while (queue.length && queue===preferenceQueue) {
    let result;
    try { result=await request('preferences',queue[0],AbortSignal.timeout?.(10000)); }
    catch {
      if (queue===preferenceQueue) toast('模型选择已保存在本机，暂未同步到其他设备');
    }
    queue.shift();
    if (queue===preferenceQueue) applyPreferences(result);
  }
}
function restorePreferences() {
  try {
    const values=JSON.parse(localStorage.getItem('relay.preferences.v1') || '{}');
    for (const [key,value] of Object.entries(values.models || {})) if (Object.hasOwn(clients,key) && typeof value==='string') modelChoices.set(key,value);
    for (const [key,value] of Object.entries(values.efforts || {})) if (typeof value==='string') effortChoices.set(key,value);
  } catch {}
}
function savePreferences() {
  try { localStorage.setItem('relay.preferences.v1',JSON.stringify({
    models:Object.fromEntries(modelChoices), efforts:Object.fromEntries(effortChoices)
  })); } catch {}
}
function cached(path, ttl=0) {
  const entry=cache.get(path);
  if (entry && Date.now()-entry.at<ttl) return Promise.resolve(entry.data);
  if (pending.has(path)) return pending.get(path);
  const token=generation;
  const promise=request(path).then(data=>{
    if (generation===token) {
      if (path.startsWith('models?') && !data.models?.length && entry?.data.models?.length) return entry.data;
      cache.set(path,{data,at:Date.now()});
    }
    return data;
  }).finally(()=>{ if (pending.get(path)===promise) pending.delete(path); });
  pending.set(path,promise);
  return promise;
}
function rememberRows(key,rows,cursor=historyCursor) {
  histories.delete(key);
  histories.set(key,{rows,cursor,context:currentContext,at:Date.now()});
  let total=0;
  for (const [k,entry] of [...histories].reverse()) {
    total+=entry.rows.reduce((n,r)=>n+r.text.length+(r.files || []).reduce((s,f)=>s+f.data.length,0),0);
    if (total>32000000) histories.delete(k);
  }
  while (histories.size>8) histories.delete(histories.keys().next().value);
}
let readEpoch = 0;
let listEpoch = 0;
let statusEpoch = 0;
let sessions = [];
let projects = [];
let activeSession = null;
let historyRows = [];
let currentContext;
const contextMeter=byId('context');
function showContext(value) {
  const known=Number.isSafeInteger(value?.used) && value.used>=0;
  currentContext=known ? value : undefined;
  const hasLimit=known && Number.isSafeInteger(value.limit) && value.limit>0;
  const percent=hasLimit ? Math.min(100,value.used/value.limit*100) : 0;
  const ratio=percent>0 && percent<1 ? '<1%' : Math.floor(percent)+'%';
  const format=n=>n.toLocaleString('en-US');
  const compact=n=>n>=1000000 ? +(n/1000000).toFixed(1)+'M' : n>=1000 ? +(n/1000).toFixed(1)+'k' : String(n);
  const approx=known && value.estimated ? '约' : '';
  contextMeter.dataset.level=!hasLimit?'unknown':percent>=95?'critical':percent>=80?'high':'normal';
  contextMeter.style.setProperty('--fill',percent+'%');
  byId('context-label').textContent=known ? (approx?'≈':'')+(hasLimit?ratio:compact(value.used)) : '—';
  let counts=known ? '已用'+approx+' '+format(value.used) : '';
  if (hasLimit) counts+=' / '+format(value.limit)+' tokens（'+ratio+'）\n剩余'+approx+' '+format(Math.max(0,value.limit-value.used))+' tokens';
  else if (known) counts+=' tokens · 上限未知';
  const note=known ? (approx?'按最近一次模型调用估算，含缓存。':'按客户端最近一次上报的用量计算。') :
    (!id && !stream ? '发送消息后显示客户端上报的用量。' : '客户端暂未提供这条会话的用量。');
  byId('context-counts').textContent=counts;
  byId('context-note').textContent=note;
  const summary=contextMeter.querySelector('summary');
  summary.title='会话上下文 · '+(counts || note);
  summary.setAttribute('aria-label',summary.title);
}
document.addEventListener('click',event=>{
  if (!contextMeter.contains(event.target)) contextMeter.open=false;
});
document.addEventListener('keydown',event=>{
  if (event.key==='Escape') contextMeter.open=false;
});
let firstRow = 0;
let historyCursor=null, pageRequest=null;
let destination = '';
let targetRows = [];
let forwarded = '';
let toastTimer;
let httpsPort = 18443;
let fullAccess = false;
let unlocking = false;
let restoringAccess = false;
let restoreAgain = false;

function node(tag, className, label) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (label) el.textContent = label;
  return el;
}

// Prepare the icons once; loading a long history only needs small SVG clones.
const icons = new Map();
const iconBox = node('div');
iconBox.hidden = true;
for (const name of ['square-terminal', 'asterisk', 'orbit', 'copy', 'forward', 'eye', 'eye-off', 'square-pen',
  'folder', 'chevron-right', 'file-text', 'x', 'plus', 'chevrons-down-up', 'chevrons-up-down', 'zoom-in', 'zoom-out']) {
  const el = node('i');
  el.dataset.lucide = name;
  iconBox.append(el);
}
document.body.append(iconBox);
lucide.createIcons();
for (const el of iconBox.children) icons.set(el.dataset.lucide, el);
iconBox.remove();

function icon(name) {
  return icons.get(name).cloneNode(true);
}

function setMessage(key, text) {
  const box = byId(key);
  box.textContent = text;
  box.hidden = !text;
}

function toast(text) {
  clearTimeout(toastTimer);
  setMessage('toast', text);
  toastTimer = setTimeout(() => setMessage('toast', ''), 2600);
}

function drawer(open) {
  byId('workspace').classList.toggle('open', open);
  byId('menu').setAttribute('aria-expanded', String(open));
  byId('chat').inert = open;
}

function setAccess(full) {
  fullAccess = full;
  byId('access-read').setAttribute('aria-pressed', String(!full));
  byId('access-full').setAttribute('aria-pressed', String(full));
}

function syncAccess() {
  setAccess(secureAccess && authenticated && typeof relayAccess !== 'undefined' && relayAccess.enabled(app));
  updateControls();
}
async function restoreAccess() {
  if (!secureAccess || !authenticated || !online || restoringAccess || typeof relayAccess==='undefined') return;
  const token=generation;
  restoringAccess=true;
  updateControls();
  try {
    await relayAccess.restore();
    // Signing in is enough. Clients left in full access return to it by themselves.
    await Promise.all(Object.keys(clients).filter(client=>relayAccess.preferred(client) && !relayAccess.enabled(client))
      .map(client=>relayAccess.unlock(client).catch(()=>{})));
  } finally {
    if (token===generation) {
      restoringAccess=false;
      syncAccess();
      if (restoreAgain) {
        restoreAgain=false;
        restoreAccess();
      }
    }
  }
}
byId('access-read').onclick = async () => {
  if (!secureAccess || typeof relayAccess==='undefined' || stream) return;
  const client=app;
  const save=relayAccess.readOnly(client);
  setAccess(false);
  updateControls();
  try { await save; }
  catch { toast('当前页面已切为只读，工作站未确认保存，请重试。'); }
};
async function openAccess() {
  if (fullAccess || (stream && stream.access!=='full') || unlocking) return;
  if (!secureAccess) {
    byId('access-https').href='https://'+location.hostname+':'+httpsPort+'/';
    return accessDialog.showModal();
  }
  unlocking=true;
  const client=app, token=generation;
  try {
    if (typeof relayAccess==='undefined') throw new Error('授权组件未加载，请刷新页面。');
    await relayAccess.unlock(client);
    if (token===generation) toast(clients[client].name+' 已开启完全访问');
  } catch (error) {
    if (token===generation) toast(error.message);
  } finally {
    unlocking=false;
    if (token===generation) syncAccess();
  }
}
byId('access-full').onclick = openAccess;
byId('access-cancel').onclick = () => accessDialog.close();
window.addEventListener('pageshow', event => {
  if (event.persisted && authenticated) status().then(restoreAccess);
});
window.addEventListener('storage', event=>{
  if (!authenticated || !secureAccess || typeof relayAccess==='undefined' || !relayAccess.changed(event.key)) return;
  syncAccess();
  if (restoringAccess) restoreAgain=true;
  else restoreAccess();
});

function updateControls() {
  byId('send').hidden = Boolean(stream);
  byId('compose').classList.toggle('running',!!stream);
  const queue=app==='antigravity' && stream?.access!=='full';
  const steer=byId('steer');
  steer.hidden=!stream;
  steer.textContent=stream?.delivering?'发送中':queue?'排队':'补发';
  steer.title=queue?'在本轮结束后自动发送':'立即转达，会中断正在进行的一步';
  input.placeholder=!stream ? '给 '+clients[app].name+' 发送消息，键入 / 查看指令' :
    stream.access==='full' && !fullAccess ? '请先开启完全访问' :
    queue?'本轮结束后发送…':'补充或调整当前指令…';
  checkSize();
  byId('forward-chat').disabled = Boolean(stream) || reading || !historyRows.length;
  byId('model').disabled = Boolean(stream) || loadingProjects || restoringModel;
  byId('effort').disabled = Boolean(stream) || loadingProjects;
  byId('attach').disabled = Boolean(stream) || loadingFiles || !!activeSession?.readOnly;
  byId('access-read').disabled = Boolean(stream);
  byId('access-full').disabled = (stream && stream.access!=='full') || loadingProjects || reading || restoringAccess;
  project.disabled = id !== null || Boolean(stream) || loadingProjects;
  projectFilter.disabled = false;
  byId('stop').hidden = !stream;
  byId('refresh').disabled = Boolean(stream);
  input.readOnly = Boolean(stream?.delivering);
  byId('stop').disabled = Boolean(stream?.stopping);
}

function resize() {
  input.style.height = 'auto';
  input.style.height = input.scrollHeight + 'px';
  checkSize();
}

function checkSize() {
  const excess = input.value.length - maxLength;
  setMessage('size-warning', excess > 0 ? '消息上限为 32,000 字，请删减 ' + excess + ' 字。' : '');
  byId('send').disabled = restoringAccess || restoringModel || excess > 0 || (!input.value.trim() && !attachments.length) || loadingFiles || reading || !online || activeSession?.readOnly ||
    (id === null && (loadingProjects || !project.value));
  byId('fork').disabled = byId('send').disabled || Boolean(stream);
  byId('steer').disabled = !stream?.steerable || stream.delivering || stream.stopping || !online ||
    (stream.access==='full' && !fullAccess) || excess>0 || !input.value.trim() || attachments.length>0;
}

function setOnline(value) {
  online = value;
  byId('connection').classList.toggle('online', value);
  byId('connection').textContent = value ? '已连接' : '工作站离线';
  updateControls();
}

function lock(reason = '') {
  closeCommands();
  authenticated = false;
  quotaEpoch++;
  byId('quota-dialog').close();
  showQuota(null);
  if (typeof relayAccess !== 'undefined') relayAccess.lock();
  if (typeof relayBrowser !== 'undefined') relayBrowser.lock();
  try { sessionStorage.removeItem('relay.client'); } catch {}
  restoringAccess=false;
  restoreAgain=false;
  setAccess(false);
  accessDialog.close();
  statusEpoch++;
  readEpoch++;
  listEpoch++;
  generation++;
  for (const map of [jobs,tabState,histories,cache,pending]) map.clear();
  showRecent=false;
  byId('recent').setAttribute('aria-expanded','false');
  renderTasks();
  stream = null;
  reading = false;
  loadingProjects = false;
  byId('fork').hidden = true;
  app = 'codex';
  id = null;
  sessions = [];
  projects = [];
  activeSession = null;
  projectChoices.clear();
  projectFilters.clear();
  renderProjects();
  historyRows = [];
  contextMeter.open=false;
  showContext();
  historyCursor=null;
  pageRequest=null;
  targetRows = [];
  forwarded = '';
  clearDrafts();
  groupStates.clear();
  modelChoices.clear();
  effortChoices.clear();
  preferenceVersion=-1;
  preferenceQueue=[];
  attachments = [];
  forwardedFiles = [];
  byId('preview').close();
  byId('rename-dialog').close();
  byId('chat').classList.remove('dragging');
  renderFiles();
  drawer(false);
  dialog.close();
  for (const key of ['messages', 'sessions', 'targets', 'notice', 'warning', 'title']) byId(key).replaceChildren();
  input.value = byId('password').value = byId('search').value = byId('filter').value = '';
  renderModels([]);
  byId('workspace').hidden = true;
  byId('gate').hidden = false;
  byId('enter').disabled = false;
  setPasswordVisibility(false);
  setMessage('login-error', reason);
  byId('username').focus();
}

async function request(path, body, signal) {
  const options = { signal, cache: 'no-store', mode: 'same-origin', redirect: 'error' };
  if (body !== undefined) {
    options.method = 'POST';
    options.headers = { 'Content-Type': 'application/json' };
    options.body = JSON.stringify(body);
  }
  let response;
  try {
    response = useLan ? await lanFetch('/api/' + path, options) : await fetch('/api/' + path, options);
  } catch (error) {
    if (error.name === 'AbortError' || error.name === 'RelayError') throw error;
    setOnline(false);
    throw new Error('网络连接中断，请检查网络后重试。');
  }
  const data = await response.json().catch(() => null);
  if (response.status === 401 && authenticated && path !== 'login') lock('登录已过期，请重新登录。');
  if (response.status === 401 && path === 'login' && data && 'setup' in data) showLogin(data.setup);
  if (response.status === 503) setOnline(false);
  if (!response.ok || !data) throw Object.assign(requestError(data),{status:response.status});
  return data;
}

function requestError(data) {
  const error = new Error(data?.error || '请求未完成，请稍后重试。');
  error.code = data?.code;
  return error;
}

function showLogin(mode) {
  if (setupMode === mode) return;
  setupMode = mode;
  const setup = !!mode;
  byId('setup-section').hidden = byId('confirm-section').hidden = !setup;
  byId('confirm-password').required = byId('setup-key').required = setup;
  byId('setup-key').value = byId('confirm-password').value = '';
  byId('login-title').textContent = setup ? '创建工作台账号' : '登录工作台';
  byId('login-action').textContent = setup ? '创建并登录' : '登录';
  byId('setup-label').textContent = mode === 'upgrade' ? '原访问密码' : '初始化码';
  byId('setup-help').textContent = mode === 'upgrade' ? '验证原密码后，设置以后登录使用的用户名和密码。' :
    '初始化码位于服务器的 private/setup-code.txt。';
  byId('password-label').textContent = setup ? '新密码' : '密码';
  byId('password').autocomplete = setup ? 'new-password' : 'current-password';
  byId('password').minLength = setup ? 8 : 1;
  byId('password').placeholder = setup ? '至少 8 个字符' : '输入密码';
}

async function status() {
  const epoch = ++statusEpoch;
  try {
    const info = await request('status', undefined, AbortSignal.timeout?.(10000));
    if (epoch !== statusEpoch) return;
    showLogin(info.setup ?? null);
    if (Number.isInteger(info.httpsPort) && info.httpsPort > 0 && info.httpsPort <= 65535) httpsPort = info.httpsPort;
    if (!info.authenticated) {
      if (authenticated) lock('登录已过期，请重新登录。');
      else {
        clearDrafts();
        if (typeof relayAccess !== 'undefined') relayAccess.lock();
      }
      return;
    }
    const reconnect = !online && info.online;
    setOnline(info.online);
    if (!authenticated) {
      authenticated = true;
      byId('gate').hidden = true;
      byId('workspace').hidden = false;
      restorePreferences();
      applyPreferences(info.preferences);
      if (info.preferences) for (const key of Object.keys(clients)) {
        if (!info.preferences.models[key] && (modelChoices.has(key) || effortChoices.has(key+':default'))) syncPreferences(key,true);
      }
      restoreDrafts();
      try {
        const last=sessionStorage.getItem('relay.client');
        if (Object.hasOwn(clients,last)) app=last;
      } catch {}
      let resumeThread;
      try {
        const key=sessionStorage.getItem('relay.composer');
        sessionStorage.removeItem('relay.composer');
        if (drafts.has(key)) {
          const [client,thread,dir]=JSON.parse(key);
          if (client===app && thread===null && dir) projectChoices.set(client,dir);
          if (client===app && thread && !dir) resumeThread=thread;
        }
      } catch {}
      restoreAccess();
      selectChat(app);
      const initial=readEpoch, edits=editRevision;
      loadSessions().then(()=>{
        if (!resumeThread || initial!==readEpoch || stream || !authenticated) return;
        const row=sessions.find(item=>item.id===resumeThread);
        if (row && edits===editRevision && !attachments.length) selectChat(app,row);
      });
      syncTasks(true);
      for (const other of Object.keys(clients)) if (other!==app) {
        cached('list?app='+other).then(data=>loadCommands(other,data)).catch(()=>{});
        cached('models?app='+other).catch(()=>{});
      }
    } else if (reconnect) {
      applyPreferences(info.preferences);
      restoreAccess();
      syncTasks();
      if (stream) { stream.painted=-1; pollJob(stream); }
      loadSessions();
    }
  } catch (error) {
    if (epoch !== statusEpoch) return;
    setOnline(false);
    if (!authenticated) setMessage('login-error', error.message);
  } finally {
    if (epoch === statusEpoch) byId('enter').disabled = false;
  }
}

function setPasswordVisibility(show) {
  byId('password').type = show ? 'text' : 'password';
  byId('reveal').replaceChildren(icon(show ? 'eye-off' : 'eye'));
  byId('reveal').title = show ? '隐藏密码' : '显示密码';
  byId('reveal').setAttribute('aria-label', byId('reveal').title);
}
byId('reveal').onclick = () => setPasswordVisibility(byId('password').type === 'password');
byId('login').onsubmit = async event => {
  event.preventDefault();
  statusEpoch++;
  byId('enter').disabled = true;
  setMessage('login-error', '');
  try {
    const username = byId('username').value.trim();
    const password = byId('password').value;
    if (!username) throw new Error('请输入用户名。');
    if (setupMode && password !== byId('confirm-password').value) throw new Error('两次输入的密码不一致。');
    await request('login', { username, password, setupKey: setupMode ? byId('setup-key').value : undefined });
    byId('password').value = '';
    showLogin(null);
    await status();
  } catch (error) {
    setMessage('login-error', error.message);
    byId('password').select();
  } finally {
    byId('enter').disabled = false;
  }
};
byId('logout').onclick = async () => {
  lock();
  try {
    await request('logout', {});
  } catch {
    setMessage('login-error', '服务端退出未确认，请恢复网络后重试。');
  }
};

function clientButtons(container, active, choose) {
  container.replaceChildren();
  for (const [key, client] of Object.entries(clients)) {
    const button = node('button');
    button.dataset.app = key;
    button.setAttribute('aria-pressed', String(active === key));
    button.append(icon(client.icon), client.name);
    button.onclick = () => choose(key);
    container.append(button);
  }
}

function setClient(key) {
  app = key;
  try { sessionStorage.setItem('relay.client',key); } catch {}
  syncAccess();
  if (byId('model').dataset.app !== app) renderModels([]);
  byId('access').setAttribute('aria-label', clients[app].name + ' 权限');
  byId('access-full').title = '允许 '+clients[app].name+' 使用全部工具：执行命令、联网和读写文件';
  byId('workspace').dataset.app = app;
  const client = clients[app];
  byId('client').replaceChildren(icon(client.icon), client.name);
  document.querySelector('#empty .avatar').replaceChildren(icon(client.icon));
  document.querySelector('#empty h2').textContent = '与 ' + client.name + ' 开始对话';
  input.placeholder = '给 ' + client.name + ' 发送消息，键入 / 查看指令';
  for (const el of document.querySelectorAll('#workspace .clients')) {
    clientButtons(el, app, next => {
      if (next !== app) {
        const last=tabState.get(next);
        const job=jobs.get(last?.job);
        if (job) openJob(job);
        else selectChat(next,last?.row);
      }
    });
  }
}

let quotaEpoch = 0;
const quotaDate = seconds => new Date(seconds * 1000).toLocaleString('zh-CN',
  {month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false});
function showQuota(data) {
  const rows = data?.rows || [];
  const button = byId('quota');
  const box = byId('quota-rows');
  const now = Date.now()/1000;
  const live = data?.stale ? [] : rows.filter(r => !r.reset || r.reset > now);
  const percent = live.filter(r => r.unit === '%');
  button.classList.toggle('low', percent.some(r => r.remaining <= 10));
  button.textContent = live.length && !percent.length ? '余额' : '额度';
  if (percent.length) {
    const brief = r => r.label.replace(' 小时','h').replace(' 天','d') + ' ' + r.remaining + '%';
    button.textContent = percent[0].label.length <= 6 ? brief(percent[0]) : '额度';
    if (percent.length > 1 && percent[1].label.length <= 6) button.append(node('span','extra',brief(percent[1])));
  }
  byId('quota-title').textContent = clients[app].name + ' 剩余额度';
  byId('quota-note').textContent = data?.note || '';
  const timestamp = data?.observed || (!data?.stale && data?.checked);
  byId('quota-time').textContent = timestamp ? (data.observed ? '上报于 ' : '查询于 ') + quotaDate(timestamp) : '';
  box.replaceChildren();
  if (!rows.length) box.textContent = data ? '暂无额度数据' : '正在查询…';
  for (const row of rows) {
    const item = node('div','quota-item');
    const head = node('div','quota-head');
    const expired = row.reset && row.reset <= now;
    const value = row.unit === '%' ? row.remaining+'%' :
      row.remaining.toLocaleString('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:4})+' USD';
    head.append(node('span','',row.label),node('strong','',expired ? '等待更新' : (data.stale?'上次 ':'')+value));
    item.append(head);
    if (row.unit === '%' && !expired) {
      const bar = node('progress');
      bar.max = 100;
      bar.value = row.remaining;
      bar.setAttribute('aria-label',row.label+'剩余');
      item.append(bar);
    }
    if (row.reset) item.append(node('small','',quotaDate(row.reset) + (expired ? ' 已过重置时间' : ' 重置')));
    box.append(item);
  }
}
async function loadQuota(clear = false, force = false) {
  const epoch = ++quotaEpoch;
  if (clear) showQuota(null);
  byId('quota-refresh').disabled = true;
  try {
    const path='quota?app='+app;
    const data = force ? await request(path+'&refresh=1') : await cached(path,clear?15000:0);
    if (epoch===quotaEpoch && force) cache.set(path,{data,at:Date.now()});
    if (epoch === quotaEpoch) showQuota(data);
  } catch (err) {
    if (epoch === quotaEpoch) showQuota({note:err.message});
  } finally {
    if (epoch === quotaEpoch) byId('quota-refresh').disabled = false;
  }
}
byId('quota').onclick = () => {
  byId('quota-dialog').showModal();
  if (!byId('quota-refresh').disabled) loadQuota();
};
byId('quota-close').onclick = () => byId('quota-dialog').close();
byId('quota-refresh').onclick = () => loadQuota(false,true);

function renderModels(models) {
  availableModels = models;
  const select = byId('model');
  select.dataset.app = app;
  select.replaceChildren(new Option('默认模型', 'default'));
  for (const model of models) if (model.id !== 'default') select.add(new Option(model.label, model.id));
  const wanted=stream?.model || modelChoices.get(app) || 'default';
  if ((!models.length || stream) && wanted!=='default' && !models.some(row=>row.id===wanted)) {
    select.add(new Option(wanted,wanted));
  }
  select.value = wanted;
  if (select.selectedIndex < 0) select.value = 'default';
  select.title = select.selectedOptions[0].text;
  renderEfforts();
}
const effortNames = { none:'关闭', minimal:'最低', low:'低', medium:'中', high:'高',
  xhigh:'超高', max:'最大', ultra:'Ultra', persistent:'持续' };
function renderEfforts() {
  const select = byId('effort');
  const id = byId('model').value;
  const current = availableModels.find(row => row.id === id);
  const levels = [...(current?.efforts || [])];
  const wanted=stream?.effort || effortChoices.get(app + ':' + id) || 'default';
  if ((!availableModels.length || stream) && wanted!=='default' && !levels.includes(wanted)) levels.push(wanted);
  const preset = levels.find(level => current?.variants?.[level] === id);
  select.replaceChildren(new Option(preset ? '默认 · ' + effortNames[preset] : '默认', 'default'));
  for (const level of levels) select.add(new Option(effortNames[level] || level, level));
  select.value = wanted;
  if (select.selectedIndex < 0) select.value = 'default';
  byId('effort-control').hidden = !levels.length;
}
byId('effort').onchange = event => {
  effortChoices.set(app + ':' + byId('model').value, event.target.value);
  savePreferences();
  syncPreferences(app);
};
byId('model').onchange = event => {
  modelChoices.set(app, event.target.value);
  savePreferences();
  event.target.title = event.target.selectedOptions[0].text;
  renderEfforts();
  syncPreferences(app);
};

function projectOptions(select, entries, first, selected, fallback = '') {
  select.replaceChildren();
  if (first) select.add(new Option(first, ''));
  for (const item of entries) {
    const option = new Option(item.label || item.path || item.id, item.id);
    option.title = item.path || option.text;
    select.add(option);
  }
  select.value = selected || fallback;
  if (select.selectedIndex < 0) select.value = fallback;
  select.title = select.selectedOptions[0].title || first;
}

function showProjectPath() {
  const path = projects.find(item => item.id === project.value)?.path || activeSession?.projectPath || '';
  project.title = path || project.selectedOptions[0].text;
  setMessage('project-path', path);
}

function renderProjects() {
  const all = new Map(projects.map(item => [item.id, item]));
  for (const row of sessions) {
    if (row.projectId && !all.has(row.projectId)) {
      all.set(row.projectId, { id: row.projectId, label: row.projectLabel, path: row.projectPath });
    }
  }
  projectOptions(projectFilter, all.values(), '全部项目', projectFilters.get(app));
  const current = activeSession?.projectId;
  if (id !== null) {
    const details = all.get(current) || { id: current, label: activeSession?.projectLabel };
    projectOptions(project, current ? [details] : [], current ? '' : activeSession?.projectLabel || '客户端默认', current);
  } else {
    const defaultId = projects.find(item => item.default)?.id;
    const placeholder = loadingProjects ? '正在读取项目…' : '客户端默认';
    projectOptions(project, projects, defaultId ? '' : placeholder, projectChoices.get(app), defaultId);
  }
  byId('project-lock').hidden = id === null;
  project.disabled = id !== null || Boolean(stream) || loadingProjects;
  showProjectPath();
  if (authenticated && online && project.value) loadCommands(app);
}

function updateFoldAll() {
  const expanded = byId('sessions').querySelector('.group-toggle[aria-expanded=true]');
  const button = byId('fold-all');
  button.title = expanded ? '全部折叠' : '全部展开';
  button.setAttribute('aria-label', button.title);
  button.replaceChildren(icon(expanded ? 'chevrons-down-up' : 'chevrons-up-down'), '项目');
}
byId('fold-all').onclick = () => {
  const open = !byId('sessions').querySelector('.group-toggle[aria-expanded=true]');
  for (const el of byId('sessions').querySelectorAll('.group-toggle')) {
    if ((el.getAttribute('aria-expanded') === 'true') !== open) el.click();
  }
};

function directoryGroup(box, row, first, searching) {
  const key = app + ':' + (row.projectId || 'unknown');
  const label = row.projectLabel || '目录未知';
  const heading = node('div', 'group-head');
  const toggle = node('button', 'group-toggle');
  toggle.title = row.projectPath || label;
  const count = node('small');
  toggle.append(icon('chevron-right'), icon('folder'), node('span', '', label), count);
  const body = node('div', 'group-rows');
  function expand(open) {
    toggle.setAttribute('aria-expanded', String(open));
    body.hidden = !open;
  }
  expand(searching || (groupStates.get(key) ?? (first || activeSession?.projectId === row.projectId)));
  toggle.onclick = () => {
    expand(body.hidden);
    if (!searching) groupStates.set(key, !body.hidden);
    if (box === byId('sessions')) updateFoldAll();
  };
  heading.append(toggle);
  if (box === byId('sessions') && projects.some(p => p.id === row.projectId)) {
    const add = node('button', 'group-new');
    add.title = '在 ' + label + ' 中新建会话';
    add.setAttribute('aria-label', add.title);
    add.append(icon('plus'));
    add.onclick = () => {
      projectChoices.set(app, row.projectId);
      groupStates.set(key, true);
      if (projectFilter.value) projectFilters.set(app, row.projectId);
      selectChat(app);
      input.focus();
    };
    heading.append(add);
  }
  box.append(heading, body);
  return { body, count };
}

let renameTarget;
const renameDialog=byId('rename-dialog');
const renameTitle=byId('rename-title');
function openRename(row) {
  renameTarget={client:app,id:row.id};
  const title=row.title || '';
  renameTitle.value=app==='claude' ? title.replace(/^(Desktop|CLI) · /,'') :
    app==='antigravity' && row.id.startsWith('desktop:') ? title.replace(/^桌面 · /,'') : title;
  byId('rename-note').textContent='将在工作站上更新 '+clients[app].name+' 的会话标题。';
  setMessage('rename-error','');
  renameDialog.showModal();
  renameTitle.select();
}
byId('rename-cancel').onclick=()=>renameDialog.close();
renameDialog.onclose=()=>{ renameTarget=null; renameTitle.value=''; };
byId('rename-form').onsubmit=async event=>{
  event.preventDefault();
  const target=renameTarget, token=generation;
  const title=renameTitle.value.trim();
  if (!title) return setMessage('rename-error','请输入会话名。');
  if (!target || byId('rename-save').disabled) return;
  const {client,id:thread}=target;
  byId('rename-save').disabled=true;
  setMessage('rename-error','');
  try {
    const saved=await request('rename',{app:client,id:thread,title});
    if (token!==generation) return;
    if (saved.id!==thread || !saved.title) throw new Error('工作站未确认新标题。');
    const path='list?app='+client;
    for (const row of [tabState.get(client)?.row,...(cache.get(path)?.data.sessions || []),
      ...(app===client ? [activeSession,...sessions] : [])]) {
      if (row?.id===thread) row.title=saved.title;
    }
    for (const j of jobs.values()) if (j.app===client && j.row?.id===thread) j.row.title=saved.title;
    if (renameTarget===target) renameDialog.close();
    if (app===client) {
      if (id===thread) byId('title').textContent=saved.title;
      renderList();
      loadSessions(true);
    } else cache.delete(path);
    toast('会话名已保存到工作站');
  } catch (error) {
    if (renameTarget===target) setMessage('rename-error',error.message);
  } finally { byId('rename-save').disabled=false; }
};

function renderList(target = false) {
  const box = byId(target ? 'targets' : 'sessions');
  const query = byId(target ? 'filter' : 'search').value.trim().toLowerCase();
  const rows = target ? targetRows : sessions;
  const groups = new Map();
  box.replaceChildren();
  for (const row of rows) {
    if (!target && projectFilter.value && projectFilter.value !== row.projectId) continue;
    const title = row.title || '未命名会话';
    if (![title, row.projectLabel, row.projectPath].some(v => v?.toLowerCase().includes(query))) continue;
    if (!groups.has(row.projectId)) {
      groups.set(row.projectId, directoryGroup(box, row, groups.size === 0, !!query || target));
    }
    const group = groups.get(row.projectId);
    const button = node('button', 'entry');
    button.setAttribute('aria-current', String(!target && row.id === id));
    button.append(node('span', '', title));
    button.title = row.projectLabel ? row.projectLabel + ' · ' + title : title;
    const task=!target && runningFor(app,row.id);
    const slot=threadKey(app,row.id);
    if (!target && (drafts.has(slot) || fileDrafts.has(slot) || (task && drafts.has(jobKey(task))))) {
      button.append(node('small','draft','草稿'));
    } else if (row.updatedAt) {
      const date = new Date(row.updatedAt);
      const fmt = date.toDateString() === new Date().toDateString()
        ? { hour: '2-digit', minute: '2-digit' } : { month: 'numeric', day: 'numeric' };
      button.append(node('small', '', date.toLocaleString('zh-CN', fmt)));
    }
    if (task) button.classList.add('busy');
    button.onclick = () => target ? forwardTo(row) : selectChat(app, row);
    if (target) group.body.append(button);
    else {
      const line=node('div','session-row');
      const edit=node('button','rename');
      edit.title=task?'任务完成后可改名':'重命名会话';
      edit.setAttribute('aria-label','重命名 '+title);
      edit.disabled=Boolean(task);
      edit.append(icon('square-pen'));
      edit.onclick=()=>openRename(row);
      line.append(button,edit);
      group.body.append(line);
    }
    group.count.textContent = group.body.childElementCount;
  }
  if (!target) updateFoldAll();
  if (!box.childElementCount) box.append(node('div', 'hint', query ? '没有匹配的会话' : '暂无历史会话'));
}

function applyList(data) {
  sessions = data.sessions || [];
  projects = (data.projects || []).filter(item => item.id);
  loadingProjects = false;
  setMessage('notice', data.notice || '');
  const current = sessions.find(row => row.id === id);
  if (current) {
    activeSession = current;
    if (current.title) byId('title').textContent = current.title;
    if (current.note && byId('warning').hidden && !stream) setMessage('warning',current.note);
  }
  renderProjects();
  if (composerKey && !id && !stream) switchProjectDraft();
  renderList();
  updateControls();
}

async function loadSessions(force=false) {
  const key=app, epoch=++listEpoch;
  const path='list?app='+key, catalog='models?app='+key;
  const stored=cache.get(path)?.data;
  const changed=byId('quota').dataset.app!==key;
  if (changed || force) loadQuota(changed);
  byId('quota').dataset.app=key;
  if (stored && (changed || !sessions.length)) applyList(stored);
  loadingProjects=!stored && !projects.length;
  if (loadingProjects) {
    renderProjects();
    byId('sessions').replaceChildren(node('div','hint','正在读取项目…'));
    updateControls();
  }
  const list=cache.get(catalog)?.data.models;
  const choices=list?.length ? list : null;
  if (choices && changed) renderModels(choices);
  const choice=modelChoices.get(key) || 'default';
  restoringModel=!choices && (choice!=='default' || (effortChoices.get(key+':'+choice) || 'default')!=='default');
  if (restoringModel) renderModels(availableModels);
  updateControls();
  cached(catalog,force?0:240000).then(data=>{
    if (epoch!==listEpoch) return;
    if (data.models?.length || restoringModel) renderModels(data.models || []);
    if (!slashMenu.hidden) showCommands();
    if (!stream && restoringModel && choice!==byId('model').value) toast('上次使用的模型暂不可用，已选择默认模型');
  }).catch(()=>{
    if (epoch===listEpoch && restoringModel) { renderModels([]); toast('模型列表暂不可用，已保留你的选择'); }
  }).finally(()=>{
    if (epoch===listEpoch) { restoringModel=false; updateControls(); }
  });
  try {
    const data=await cached(path,force?0:12000);
    if (epoch===listEpoch && (data!==stored || !sessions.length)) applyList(data);
  } catch(error) {
    if (epoch!==listEpoch) return;
    loadingProjects=false;
    if (!stored) renderList();
    setMessage('notice', (stored?'正在显示缓存。':'')+error.message);
    updateControls();
  }
}

async function copy(text) {
  try {
    if (window.isSecureContext && navigator.clipboard?.writeText) await navigator.clipboard.writeText(text);
    else {
      const copyBox = node('textarea');
      copyBox.value = text;
      document.body.append(copyBox);
      copyBox.select();
      try {
        if (!document.execCommand('copy')) throw new Error();
      } finally {
        copyBox.remove();
      }
    }
    toast('已复制');
  } catch {
    toast('复制失败，请手动选择文字');
  }
}

function renderFiles() {
  const box = byId('attachments');
  box.hidden = !attachments.length;
  box.replaceChildren(...attachments.map((file, i) => fileChip(file, () => {
    attachments.splice(i, 1);
    renderFiles();
    saveDraft();
  })));
  checkSize();
}

async function addFiles(files) {
  if (!files.length || byId('attach').disabled || !authenticated) return;
  const key=composerKey, token=generation;
  const existing=attachments;
  loadingFiles = true;
  byId('file-progress').hidden = false;
  updateControls();
  try {
    if (files.length + attachments.length > 5) throw new Error('每次最多发送 5 个附件。');
    const added = [];
    for (const file of files) {
      added.push(await encodeFile(file));
      if (token !== generation) return;
      validateFiles([...existing, ...added]);
    }
    if (key!==composerKey) {
      const target=[...(fileDrafts.get(key)||[]),...added];
      validateFiles(target);
      fileDrafts.set(key,target);
      renderList();
      return;
    }
    validateFiles([...attachments,...added]);
    attachments.push(...added);
    renderFiles();
    saveDraft();
    byId('attachments').scrollLeft = byId('attachments').scrollWidth;
    if (matchMedia('(pointer: fine)').matches) input.focus();
  } catch (error) {
    if (token === generation) toast(error.message);
  } finally {
    loadingFiles = false;
    byId('file-progress').hidden = true;
    updateControls();
  }
}
byId('attach').onclick = () => byId('files').click();
byId('files').onchange = event => {
  addFiles([...event.target.files]);
  event.target.value = '';
};
document.onpaste = event => {
  if (!event.clipboardData?.files.length || !authenticated || document.querySelector('dialog[open]')) return;
  event.preventDefault();
  addFiles([...event.clipboardData.files]);
};
byId('chat').ondragover = event => {
  event.preventDefault();
  if (event.dataTransfer.types.includes('Files') && !byId('attach').disabled) byId('chat').classList.add('dragging');
};
byId('chat').ondragleave = event => {
  if (!byId('chat').contains(event.relatedTarget)) byId('chat').classList.remove('dragging');
};
byId('chat').ondrop = event => {
  event.preventDefault();
  byId('chat').classList.remove('dragging');
  addFiles([...event.dataTransfer.files]);
};

const markdown = window.markdownit?.({ html:false, breaks:true, linkify:true });
if (markdown) {
  // Render image references as links. Only received attachments may load automatically.
  markdown.renderer.rules.image = (tokens, i) => {
    const image = tokens[i];
    const escape = markdown.utils.escapeHtml;
    return '<a href="' + escape(image.attrGet('src') || '') + '">' + escape(image.content || '图片') + '</a>';
  };
}

function renderReply(content, text, files = []) {
  if (!markdown) {
    content.textContent = text;
    return;
  }
  try {
    const template = node('template');
    template.innerHTML = markdown.render(text);
    const fragment = template.content;
    for (const link of fragment.querySelectorAll('a')) {
      const href = link.getAttribute('href') || '';
      if (/^https?:\/\//i.test(href)) {
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        continue;
      }
      let path = href;
      try { path = decodeURIComponent(href); } catch {}
      const name = path.split(/[?#]/)[0].split(/[\\/]/).pop();
      const matches = files.filter(f => f.name === name);
      if (matches.length === 1) {
        const button = node('button','attachment-link', link.textContent || name);
        button.type = 'button';
        button.onclick = () => previewFile(matches[0]);
        link.replaceWith(button);
      } else {
        const label = node('span','local-ref',link.textContent);
        if (path && path.length < 1024 && !/^data:/i.test(path)) {
          label.title = path;
          if (path !== label.textContent) label.append(' ',node('code','',path));
        }
        link.replaceWith(label);
      }
    }
    for (const pre of fragment.querySelectorAll('pre')) {
      const code = pre.querySelector('code');
      if (!code) continue;
      const bar = node('div','code-bar');
      const button = node('button','','复制代码');
      button.type = 'button';
      button.onclick = () => copy(code.textContent);
      bar.append(node('span','',code.className.replace(/^language-/, '') || '代码'),button);
      pre.before(bar);
    }
    for (const table of fragment.querySelectorAll('table')) {
      const scroll = node('div','table-scroll');
      table.replaceWith(scroll);
      scroll.append(table);
    }
    content.classList.add('markdown');
    content.replaceChildren(fragment);
  } catch {
    content.classList.remove('markdown');
    content.textContent = text;
  }
}

function message(role, text, files = [], steps) {
  const user = role === 'user';
  const article = node('article', user ? 'user' : 'assistant');
  if (!user) {
    const label = node('div', 'byline');
    const avatar = node('span', 'avatar');
    avatar.append(icon(clients[app].icon));
    label.append(avatar, clients[app].name);
    article.append(label);
  }
  const content = node('div', 'text', text);
  if (!user && text) renderReply(content,text,files);
  const actions = node('div', 'actions');
  for (const [name, label, handler] of [['copy', '复制', copy], ['forward', '转发', transfer]]) {
    const button = node('button', name);
    button.append(icon(name));
    button.title = label;
    button.setAttribute('aria-label', label);
    button.onclick = () => handler(text, files);
    if (!text && name === 'copy') button.hidden = true;
    actions.append(button);
  }
  if (steps?.length && !user) showSteps(article,steps);
  if (!user) article.append(content);
  if (files.length) {
    const list = node('div', 'sent-files');
    list.append(...files.map(file => fileChip(file)));
    article.append(list);
  }
  if (user) article.append(content);
  article.append(actions);
  return article;
}

const olderButton=byId('history-older');
function olderMessages() {
  const box = byId('messages');
  const prevHeight = chat.scrollHeight;
  const end = firstRow;
  firstRow = Math.max(0, end - pageSize);
  const fragment = document.createDocumentFragment();
  for (const row of historyRows.slice(firstRow, end)) {
    const el=message(row.role,row.text,row.files,row.steps);
    if (row.supplement) markSupplement(el);
    fragment.append(el);
  }
  box.prepend(fragment);
  olderButton.hidden=!(firstRow || historyCursor);
  if (end < historyRows.length) chat.scrollTop += chat.scrollHeight - prevHeight;
}
async function earlierPage() {
  if (pageRequest || !historyCursor || !id) return;
  const epoch=readEpoch, cursor=historyCursor, key=draftKey();
  const requestId=pageRequest={};
  let loaded=false;
  olderButton.disabled=true;
  olderButton.textContent='正在加载…';
  try {
    const data=await request('read?'+new URLSearchParams({app,id,cursor}));
    if (pageRequest!==requestId || epoch!==readEpoch || key!==draftKey() || cursor!==historyCursor) return;
    historyCursor=data.nextCursor && data.nextCursor!==cursor ? data.nextCursor : null;
    historyRows=[...data.messages,...historyRows];
    firstRow+=data.messages.length;
    if (stream) { stream.base=historyRows; stream.cursor=historyCursor; }
    else rememberRows(key,historyRows);
    olderMessages();
    loaded=true;
  } catch (error) {
    if (epoch===readEpoch) toast(error.message);
  } finally {
    if (requestId===pageRequest) {
      pageRequest=null;
      olderButton.disabled=false;
      olderButton.textContent='加载更早的消息';
      if (loaded) fillHistory();
    }
  }
}
olderButton.onclick=()=>firstRow ? olderMessages() : earlierPage();
// A page that is too short to scroll could never reach the older messages.
function fillHistory() {
  if (!olderButton.hidden && !pageRequest && chat.clientHeight && chat.scrollHeight<=chat.clientHeight+80) olderButton.onclick();
}
// Reads the latest page, and older ones while they still start in the middle of the current turn.
async function readTurn(key,thread,supplements=[]) {
  const page=await request('read?'+new URLSearchParams({app:key,id:thread}));
  for (let n=0;n<5 && page.nextCursor;n++) {
    const first=page.messages[0];
    if (first?.role==='user' && !supplements.includes(first.text)) break;
    const older=await request('read?'+new URLSearchParams({app:key,id:thread,cursor:page.nextCursor}));
    page.messages=[...older.messages,...page.messages];
    page.nextCursor=older.nextCursor;
  }
  return page;
}

function nearBottom() {
  return chat.scrollHeight - chat.scrollTop - chat.clientHeight < 75;
}
function latest() {
  chat.scrollTop = chat.scrollHeight;
  byId('jump').hidden = true;
}
function followImages(box) {
  const epoch = readEpoch;
  const images = [...box.querySelectorAll('img')].filter(img => !img.complete);
  if (!images.length) return;
  const position = chat.scrollTop;
  Promise.allSettled(images.map(img => img.decode())).then(() => {
    if (epoch === readEpoch && chat.scrollTop >= position) latest();
  });
}
chat.onscroll = () => {
  if (chat.scrollTop < 80 && !reading && !olderButton.hidden && !pageRequest) olderButton.onclick();
  byId('jump').hidden = nearBottom();
};

function draftKey() {
  return JSON.stringify([app, id]);
}

// Conversation history is indexed by thread. Unsent inputs also need distinct
// slots before a thread exists and while a background job accepts instructions.
const threadKey=(client,thread)=>JSON.stringify([client,thread]);
const newKey=(client,dir)=>JSON.stringify([client,null,dir || '']);
const jobKey=j=>JSON.stringify([j.app,'job',j.job]);
function currentKey() {
  return stream ? jobKey(stream) : id ? draftKey() : newKey(app,project.value || projectChoices.get(app));
}
function clearDrafts() {
  clearTimeout(draftTimer);
  composerKey=null;
  drafts.clear();
  cursors.clear();
  fileDrafts.clear();
  try {
    sessionStorage.removeItem('relay.composer');
    sessionStorage.removeItem('relay.lastJob');
    for (const key of Object.keys(sessionStorage)) if (key.startsWith(draftPrefix)) sessionStorage.removeItem(key);
  } catch {}
}
function restoreDrafts() {
  try {
    for (const key of Object.keys(sessionStorage)) {
      if (!key.startsWith(draftPrefix)) continue;
      const text=sessionStorage.getItem(key);
      if (text) drafts.set(key.slice(draftPrefix.length),text);
    }
  } catch {}
}
function storeText(key,text) {
  if (!key || drafts.get(key)===text) return;
  if (text) drafts.set(key,text);
  else { drafts.delete(key); cursors.delete(key); }
  try {
    if (text) sessionStorage.setItem(draftPrefix+key,text);
    else sessionStorage.removeItem(draftPrefix+key);
  } catch {
    try { sessionStorage.removeItem(draftPrefix+key); } catch {}
  }
}
function saveDraft() {
  clearTimeout(draftTimer);
  if (!composerKey || !authenticated) return;
  storeText(composerKey,input.value);
  if (input.value) cursors.set(composerKey,[input.selectionStart,input.selectionEnd,input.selectionDirection]);
  if (attachments.length) fileDrafts.set(composerKey,attachments);
  else fileDrafts.delete(composerKey);
}
function bindDraft(key) {
  closeCommands();
  composerKey=key;
  input.value=drafts.get(key) || '';
  attachments=fileDrafts.get(key) || [];
  const cursor=cursors.get(key);
  if (cursor) input.setSelectionRange(...cursor);
  renderFiles();
  resize();
}
function moveDraft(from,to) {
  if (from===to) return;
  const text=drafts.get(from);
  if (text) {
    storeText(to,[text,drafts.get(to)].filter(Boolean).join('\n\n'));
    if (cursors.has(from)) cursors.set(to,cursors.get(from));
    storeText(from,'');
  }
  if (fileDrafts.has(from)) {
    fileDrafts.set(to,[...(fileDrafts.get(to)||[]),...fileDrafts.get(from)]);
    fileDrafts.delete(from);
  }
}
function switchProjectDraft() {
  if (id || stream || !composerKey || currentKey()===composerKey) return;
  saveDraft();
  if (composerKey===newKey(app,'')) moveDraft(composerKey,currentKey());
  bindDraft(currentKey());
}
function savePageDraft() {
  saveDraft();
  if (!authenticated) return;
  try {
    if (composerKey && !stream && input.value) sessionStorage.setItem('relay.composer',composerKey);
    else sessionStorage.removeItem('relay.composer');
    if (stream) sessionStorage.setItem('relay.lastJob',stream.job);
  } catch {}
}
window.addEventListener('pagehide',savePageDraft);

function paintHistory(rows,cursor=null) {
  historyCursor=cursor;
  pageRequest=null;
  olderButton.disabled=false;
  olderButton.textContent='加载更早的消息';
  historyRows=rows;
  firstRow=rows.length;
  const box=byId('messages');
  box.replaceChildren();
  olderMessages();
  if (!rows.length && !stream && id) box.append(node('div','hint','这段会话还没有消息'));
  latest();
  followImages(box);
}

async function selectChat(key, row = null, extra = '', files = [], task = null) {
  const changed=app!==key;
  if (!task && !runningFor(key,row?.id)) {
    try { if (stream) sessionStorage.removeItem('relay.lastJob'); } catch {}
  }
  const epoch=++readEpoch;
  drawer(false);
  tabState.set(app,{row:activeSession,job:stream?.job});
  saveDraft();
  composerKey=null;
  stream=task || runningFor(key,row?.id) || null;
  setClient(key);
  renderModels(availableModels);
  id=row?.id ?? null;
  activeSession=row;
  if (row) groupStates.set(app+':'+(row.projectId || 'unknown'),true);
  if (changed) {
    byId('search').value='';
    setMessage('notice','');
    sessions=[];
    projects=[];
    loadSessions();
  }
  renderProjects();
  renderList();
  renderTasks();
  byId('title').textContent=row?.title || stream?.title || (id?'未命名会话':'新会话');
  byId('fork').hidden=true;
  setMessage('warning',stream?'':row?.note || '');
  byId('jump').hidden=true;
  const draft=draftKey();
  const targetKey=stream && files.length ? threadKey(app,row?.id || stream.thread) : currentKey();
  if (extra || files.length) {
    storeText(targetKey,[drafts.get(targetKey),extra].filter(Boolean).join('\n\n'));
    cursors.delete(targetKey);
    if (files.length) fileDrafts.set(targetKey,[...(fileDrafts.get(targetKey)||[]),...files]);
    toast(stream && files.length?'已保存到会话草稿，任务结束后可发送':'已放入输入框，确认后发送');
  }
  bindDraft(currentKey());
  const stored=histories.get(draft);
  contextMeter.open=false;
  showContext(stream?.context ?? stream?.previousContext ?? stored?.context);
  // A finished job may already be the last turn in the local history.
  // Do not append its replay to the same messages while fetching the transcript.
  const base=stream?.base || (stream?.state==='done' ? [] : stored?.rows);
  reading=!!id && !base && !stream;
  byId('empty').hidden=!!id || !!stream;
  paintHistory(base || [],stream?.base ? stream.cursor : stream?.state==='done' ? null : stored?.cursor);
  resize();
  updateControls();
  if (stream) {
    mountJob(stream);
    if (stream.state==='running' && stream.input && !stream.base) hydrateJob(stream);
    if (stream.local) failJob(stream,stream);
    else pollJob(stream);
    return;
  }
  if (!id || (stored && Date.now()-stored.at<12000)) return;
  const box=byId('messages');
  if (!stored) box.replaceChildren(node('div','hint','正在读取消息…'));
  try {
    const data=await request('read?'+new URLSearchParams({app,id}));
    if (epoch!==readEpoch || stream) return;
    showContext(data.context);
    rememberRows(draft,data.messages,data.nextCursor || null);
    if (!stored || nearBottom()) paintHistory(data.messages,data.nextCursor);
    for (const j of jobs.values()) if (j.app===app && j.state!=='running' && (j.thread || j.id)===id) j.seen=true;
    renderTasks();
  } catch(error) {
    if (epoch!==readEpoch || stream) return;
    if (!stored) box.replaceChildren(node('div','hint','读取失败，请刷新会话'));
    setMessage('warning',error.message);
  } finally {
    if (epoch===readEpoch) { reading=false; updateControls(); fillHistory(); }
  }
}

function transcript(limit) {
  const parts = [];
  const files = [];
  let remaining = limit;
  // Keep the most recent complete turns, including history outside the rendered page.
  for (let i = historyRows.length - 1; i >= 0; i--) {
    const row = historyRows[i];
    const prefix = '[' + (row.role === 'user' ? '用户' : clients[app].name) + ']\n';
    const cost = prefix.length + row.text.length + (parts.length ? 2 : 0);
    if (cost > remaining) {
      if (!parts.length) {
        const marker = prefix + '…';
        const start = row.text.length - (remaining - marker.length);
        const tail = row.text.slice(start).replace(/^[\uDC00-\uDFFF]/, '');
        return { text: marker + tail, files: row.files || [], range: '已截断，仅保留最后一条消息的末尾 ' + tail.length + ' 字。' };
      }
      break;
    }
    parts.push(prefix + row.text);
    if (row.files) files.unshift(...row.files);
    remaining -= cost;
  }
  const range = parts.length < historyRows.length
    ? '已截断，' + historyRows.length + ' 条消息中仅保留最近 ' + parts.length + ' 条。' : '';
  return { text: parts.reverse().join('\n\n'), range, files };
}

// Only the latest messages are loaded at first. Forwarding needs as many as fit.
let gathering = null;
async function gather() {
  const epoch = readEpoch;
  setMessage('transfer-range', '正在读取更早的消息…');
  while (dialog.open && epoch === readEpoch && historyCursor && !pageRequest &&
      historyRows.reduce((n, row) => n + row.text.length, 0) < maxLength) {
    const cursor = historyCursor;
    await earlierPage();
    if (cursor === historyCursor) break;
  }
  if (dialog.open && epoch === readEpoch) setMessage('transfer-range', transcript(maxLength).range);
}
function transfer(text, files = []) {
  forwardedFiles = files;
  forwarded = text;
  const wholeChat = text === null;
  byId('transfer-title').textContent = wholeChat ? '转发当前会话到' : '转发到';
  setMessage('transfer-range', '');
  dialog.showModal();
  gathering = wholeChat ? gather() : null;
  chooseDestination(app);
}
async function chooseDestination(key) {
  destination = key;
  dialog.dataset.app = key;
  byId('filter').value = '';
  clientButtons(dialog.querySelector('.clients'), key, chooseDestination);
  targetRows = [];
  byId('targets').replaceChildren(node('div', 'hint', '正在读取会话…'));
  try {
    const data = await cached('list?app=' + key,15000);
    if (!dialog.open || key !== destination) return;
    targetRows = data.sessions.filter(row => !row.readOnly && (key !== app || row.id !== id));
    renderList(true);
  } catch (error) {
    if (dialog.open && key === destination) byId('targets').replaceChildren(node('div', 'hint', error.message));
  }
}

async function forwardTo(row) {
  if (gathering) {
    await gathering;
    if (!dialog.open) return;
  }
  const dir=projectChoices.get(destination) || cache.get('list?app='+destination)?.data.projects?.find(p=>p.default)?.id;
  const key = row ? threadKey(destination,row.id) : newKey(destination,dir);
  let payload = { text: forwarded, files: forwardedFiles };
  if (forwarded === null) {
    const draft = key === composerKey ? input.value : drafts.get(key);
    const limit = maxLength - (draft ? draft.length + 2 : 0);
    if (limit < 32) {
      setMessage('transfer-range', '目标会话的草稿太长，请先整理草稿或选择其他会话。');
      return;
    }
    payload = transcript(limit);
  }
  const existing = key === composerKey ? attachments : fileDrafts.get(key) || [];
  try {
    validateFiles([...existing, ...payload.files]);
  } catch (error) {
    return setMessage('transfer-range', error.message);
  }
  dialog.close();
  selectChat(destination, row, payload.text, payload.files);
  if (payload.range) setMessage('warning', payload.range);
  forwarded = '';
  forwardedFiles = [];
}

const states={running:'进行中',done:'已完成',failed:'失败',stopped:'已停止'};
function runningFor(key,thread) {
  if (!thread) return;
  return [...jobs.values()].find(j=>j.app===key && j.state==='running' && (j.id===thread || j.thread===thread));
}

let showRecent=false;
byId('recent').onclick=()=>{
  showRecent=!showRecent;
  byId('recent').setAttribute('aria-expanded',String(showRecent));
  renderTasks();
};
function renderTasks() {
  const bar=byId('tasks');
  byId('recent').hidden=!jobs.size;
  const threads=new Set();
  let finished=0;
  // One entry per conversation, and only the latest finished ones.
  const visible=[...jobs.values()].filter(j=>j.state==='running' || showRecent || !j.seen)
    .sort((a,b)=>Number(b.state==='running')-Number(a.state==='running') || b.started-a.started)
    .filter(j=>{
      const key=j.app+':'+(j.thread || j.id || j.job);
      if (j.state==='running') return threads.add(key);
      return !threads.has(key) && threads.add(key) && ++finished<=8;
    });
  const signature=JSON.stringify([showRecent,visible.map(j=>[j.job,j.state,j.seen,j===stream])]);
  if (signature===bar.dataset.signature) return;
  bar.dataset.signature=signature;
  bar.hidden=!visible.length || (!showRecent && visible.length===1 && visible[0]===stream);
  bar.replaceChildren();
  for (const j of visible) {
    const button=node('button','task '+j.state);
    button.title=j.title;
    button.setAttribute('aria-current',String(j===stream));
    button.append(node('b','',clients[j.app].name),node('span','',j.title),node('small','',states[j.state]));
    button.onclick=()=>openJob(j);
    bar.append(button);
  }
  if (visible.some(j=>j.state!=='running' && !j.seen && j!==stream)) {
    const clear=node('button','task-clear','全部清除');
    clear.onclick=clearTasks;
    bar.append(clear);
  }
}
async function clearTasks() {
  const done=[...jobs.values()].filter(j=>j.state!=='running' && !j.seen && j!==stream);
  for (const j of done) j.seen=true;
  showRecent=false;
  byId('recent').setAttribute('aria-expanded','false');
  renderTasks();
  // Asking with the current version marks the task as seen without fetching its result.
  for (const j of done) if (!j.local) await request('job?job='+j.job+'&v='+j.version).catch(()=>{});
}

// Progress stays with its turn. Only the newest steps are visible while streaming.
function showSteps(reply, steps, state='done') {
  if (!reply || !steps?.length) return;
  let box=reply.querySelector('.activity');
  if (!box) {
    box=node('div','activity');
    const toggle=node('button','activity-toggle');
    toggle.type='button';
    toggle.setAttribute('aria-expanded','false');
    toggle.onclick=()=>{
      const open=toggle.getAttribute('aria-expanded')==='true';
      toggle.setAttribute('aria-expanded',String(!open));
    };
    const list=node('ol');
    list.setAttribute('aria-label','执行进度');
    box.append(toggle,list);
    reply.querySelector('.byline').after(box);
  }
  const running=state==='running';
  const rows=[];
  for (const step of steps) {
    // Replace an in-progress entry with its outcome instead of showing the same command twice.
    if (/ · (完成|失败)$/.test(step) && rows.at(-1)===step.replace(/ · (完成|失败)$/,' · 进行中')) rows.pop();
    rows.push(step);
  }
  const toggle=box.querySelector('button');
  const list=box.querySelector('ol');
  toggle.hidden=running && rows.length<=3;
  toggle.textContent=(running?'执行中':states[state])+' · '+rows.length+' 条进度';
  const signature=JSON.stringify(rows);
  if (list.dataset.signature===signature) return;
  list.dataset.signature=signature;
  list.replaceChildren(...rows.map(s=>node('li','',s)));
}

function connectionStep(text) {
  const follow=nearBottom();
  showSteps(byId('messages').querySelector('.streaming'),[...(stream?.steps || []),text],'running');
  if (follow) latest();
}

function openJob(j) {
  if (stream===j) { latest(); return; }
  if (j.state==='done' && j.thread && runningFor(j.app,j.thread)) {
    return openJob(runningFor(j.app,j.thread));
  }
  try { sessionStorage.setItem('relay.lastJob',j.job); } catch {}
  const thread=j.thread || j.id;
  const row=thread ? (cache.get('list?app='+j.app)?.data.sessions.find(r=>r.id===thread) ||
    {...j.row,id:thread,title:j.row?.title || j.title,projectId:j.projectId || j.row?.projectId}) : null;
  selectChat(j.app,row,'',[],j);
}

function markSupplement(entry) {
  entry.classList.add('supplement');
  entry.prepend(node('small','','补充指令'));
}
function showSupplements(j,reply) {
  const lines=j.supplements || [];
  for (let i=Number(reply.dataset.count || 0);i<lines.length;i++) {
    const entry=message('user',lines[i]);
    markSupplement(entry);
    reply.before(entry);
  }
  reply.dataset.count=String(lines.length);
}

function mountJob(j) {
  const box=byId('messages');
  box.querySelector('.hint')?.remove();
  const reply=message('assistant','');
  reply.classList.add('streaming');
  showSteps(reply,j.steps || [j.stage || (j.sending?'正在提交任务…':'正在连接客户端')],'running');
  reply.querySelector('.actions').hidden=true;
  renderReply(reply.querySelector('.text'),j.partial || '');
  box.append(message('user',j.input?.text || j.title,j.input?.files),reply);
  showSupplements(j,reply);
  latest();
}

let syncing=false;
async function syncTasks(restore=false) {
  if (!authenticated || syncing || !online) return;
  syncing=true;
  const token=generation, epoch=readEpoch, edits=editRevision;
  try {
    const data=await request('jobs',undefined,AbortSignal.timeout?.(10000));
    if (token!==generation) return;
    applyPreferences(data.preferences);
    if (typeof relayBrowser!=='undefined') relayBrowser.follow(data.browser);
    const found=new Set();
    let refresh=false, changedList=false;
    for (const info of data.jobs) {
      found.add(info.job);
      let j=jobs.get(info.job);
      if (!j) {
        j={...info};
        jobs.set(j.job,j);
        refresh=true;
        if (!restore && j.app===app) changedList=true;
        if (info.state==='done' && info.thread) histories.delete(threadKey(info.app,info.thread));
      } else if (!j.seen && info.version >= (j.version || 0)) {
        if (j.state!==info.state) {
          refresh=true;
          if (j!==stream) toast(clients[j.app].name+' · '+states[info.state]);
          cache.delete('list?app='+j.app);
          if (j.id) histories.delete(JSON.stringify([j.app,j.id]));
          if (info.thread) histories.delete(threadKey(info.app,info.thread));
          if (j!==stream && j.app===app) changedList=true;
        }
        if (info.thread && !j.thread && info.app===app) changedList=true;
        const changed=j.steerable!==info.steerable;
        if (info.seen) refresh=true;
        // The open task is only done with once this page has painted its result.
        Object.assign(j,info,j===stream && {seen:false});
        if (j===stream && changed) updateControls();
      }
      if (j!==stream && j.state!=='running' && (j.thread || j.id)) {
        const key=threadKey(j.app,j.thread || j.id);
        if (composerKey!==key) moveDraft(jobKey(j),key);
      }
    }
    for (const [key,j] of jobs) {
      if (found.has(key) || j.sending || (j.local && !j.seen) || j.started>Date.now()-10000) continue;
      if (j===stream) failJob(j,new Error('任务记录不可用，请刷新会话查看结果。'));
      jobs.delete(key);
      refresh=true;
    }
    if (refresh) { renderTasks(); renderList(); }
    if (changedList) loadSessions(true);
    if (epoch===readEpoch && !stream && (!input.value || (restore && edits===editRevision)) && !attachments.length) {
      const current=runningFor(app,id);
      if (current) openJob(current);
      else if (restore && !id) {
        let last;
        try { last=sessionStorage.getItem('relay.lastJob'); } catch {}
        const prior=jobs.get(last);
        if (prior) openJob(prior);
      }
    }
  } catch { /* status() checks login and reconnects without resending prompts. */ }
  finally { syncing=false; }
}

// A second device has no in-memory conversation at the start of the job.
// Attach the persisted prefix without waiting for the worker to finish.
async function hydrateJob(j) {
  const thread=j.thread || j.id;
  if (!thread || j.base || j.hydrating || !j.input || j!==stream) return;
  j.historyChecked=Date.now();
  const epoch=readEpoch;
  j.hydrating=true;
  try {
    const page=await readTurn(j.app,thread,j.supplements);
    if (epoch!==readEpoch || stream!==j || j.base) return;
    const rows=page.messages;
    const index=rows.findLastIndex(r=>r.role==='user' && r.text.trim()===j.input.text.trim());
    // The CLI may already have written the current user input or some tool output.
    const pending=index>=0 && !rows.slice(index+1).some(r=>r.role==='user' &&
      !j.supplements?.includes(r.text));
    j.base=pending ? rows.slice(0,index) : rows;
    j.cursor=page.nextCursor;
    j.previousContext=page.context;
    showContext(j.context ?? j.previousContext);
    const follow=nearBottom(), position=chat.scrollTop, height=chat.scrollHeight;
    paintHistory(j.base,j.cursor);
    mountJob(j);
    if (!follow) chat.scrollTop=position+chat.scrollHeight-height;
    fillHistory();
  } catch {
    if (epoch===readEpoch && j===stream) setMessage('warning','暂时无法读取之前的消息，任务仍在运行。');
  } finally { j.hydrating=false; }
}

async function pollJob(j) {
  if (!j || stream!==j || j.local || j.sending || j.polling || !authenticated || !online) return;
  const token=generation;
  j.polling=true;
  try {
    const path='job?job='+j.job+'&v='+(j.painted ?? -1)+(j.input?'':'&input=1');
    const data=await request(path,undefined,AbortSignal.timeout?.(j.patience || 30000));
    if (generation!==token || stream!==j || (j.delivering && data.state!=='running')) return;
    if (typeof relayBrowser!=='undefined') relayBrowser.follow(data.browser);
    if (data.unchanged) {
      if (!j.base && Date.now()-(j.historyChecked || 0)>15000) hydrateJob(j);
      return;
    }
    if (data.job!==j.job) throw new Error('任务编号不一致。');
    const first=!j.input;
    Object.assign(j,data,{painted:data.version});
    if (j.context) showContext(j.context);
    const follow=nearBottom();
    const box=byId('messages');
    const reply=box.querySelector('.streaming');
    if (first && j.input) {
      reply.previousElementSibling?.replaceWith(message('user',j.input.text,j.input.files));
    }
    showSupplements(j,reply);
    if (data.state==='running') {
      if (!j.base && (first || Date.now()-(j.historyChecked || 0)>15000)) {
        j.historyChecked=j.thread || j.id ? Date.now() : 0;
        hydrateJob(j);
      }
      updateControls();
      showSteps(reply,j.steps,'running');
      renderReply(reply.querySelector('.text'),data.partial);
      if (follow) latest();
    } else if (data.state==='done') finishJob(j,reply,follow);
    else failJob(j,data);
  } catch(error) {
    if (token!==generation || j!==stream) return;
    // The reply started to arrive but was cut off, so a large file needs longer on this connection.
    if (error.status===200) j.patience=180000;
    if (error.status===502 && online && error.message.includes('任务记录')) failJob(j,error);
    else if (!online) connectionStep('连接中断，正在重连…');
  } finally { j.polling=false; }
}

function releaseJob(j) {
  stream=null;
  renderModels(availableModels);
  j.seen=true;
  j.base=j.input=j.result=j.partial=j.supplements=j.historyChecked=j.painted=undefined;
  cache.delete('list?app='+app);
  renderTasks();
  resize();
  updateControls();
  loadSessions(true);
  try { if (sessionStorage.getItem('relay.lastJob')===j.job) sessionStorage.removeItem('relay.lastJob'); } catch {}
}
function finishJob(j,reply,follow) {
  const final=j.result;
  const title=j.id && j.id!==final.id ? '分支 · '+byId('title').textContent : byId('title').textContent;
  id=final.id;
  activeSession={...activeSession,id,title,projectId:activeSession?.projectId || j.projectId};
  byId('title').textContent=title;
  if (activeSession.projectId) groupStates.set(app+':'+activeSession.projectId,true);
  const answer=message('assistant',final.text,final.files,j.steps);
  reply.replaceWith(answer);
  const turn=[{role:'user',...j.input},...(j.supplements || []).map(text=>({role:'user',text,supplement:true})),
    {role:'assistant',text:final.text,files:final.files,steps:j.steps}];
  historyRows=[...historyRows,...turn];
  rememberRows(draftKey(),historyRows);
  if (follow) { latest(); followImages(answer); }
  saveDraft();
  moveDraft(jobKey(j),draftKey());
  bindDraft(draftKey());
  const needsHistory=!j.base && !!id;
  const epoch=readEpoch;
  const shown=historyRows, supplements=j.supplements;
  releaseJob(j);
  if (needsHistory) {
    // Some CLIs flush their transcript after the final event. Preserve the actual reply.
    readTurn(app,id,supplements).then(({messages,nextCursor,context})=>{
      if (epoch!==readEpoch || stream || shown!==historyRows) return;
      const existing=messages.findLastIndex(m=>m.role==='assistant' && m.text.trim()===final.text.trim());
      let merged;
      if (existing>=0 && final.text) {
        messages[existing].steps=j.steps;
        if (final.files?.length) messages[existing].files=final.files;
        merged=messages;
      } else {
        const last=messages.findLastIndex(m=>m.role==='user' && m.text.trim()===turn[0].text.trim());
        const tail=messages.slice(last+1);
        if (last<0) merged=[...messages,...turn];
        else if (tail.every(m=>m.role==='user' && turn.some(t=>t.role==='user' && t.text===m.text))) {
          merged=[...messages.slice(0,last),...turn];
        } else {
          merged=[...messages];
          const next=messages.findIndex((m,i)=>i>last && m.role==='user' && !turn.some(t=>t.role==='user' && t.text===m.text));
          merged.splice(next<0?messages.length:next,0,turn.at(-1));
        }
      }
      // An unflushed transcript can still report the previous turn's usage.
      if (context && (!j.context || (existing>=0 && existing<messages.length-1))) showContext(context);
      rememberRows(draftKey(),merged,nextCursor || null);
      if (nearBottom()) paintHistory(merged,nextCursor);
    }).catch(()=>{});
  }
}

function failJob(j,error) {
  j.error=error.message || error.error || '任务中断';
  j.code=error.code;
  if (j.state!=='stopped') j.state='failed';
  if (j.code==='ACCESS_DENIED') {
    relayAccess.lock(j.app);
    syncAccess();
    restoreAccess();
  }
  if (stream!==j) { renderTasks(); return; }
  byId('fork').hidden=!(j.code==='CODEX_BUSY' && app==='codex' && id);
  const reply=byId('messages').querySelector('.streaming');
  if (j.partial) {
    const partial=message('assistant',j.partial);
    showSteps(partial,j.steps,j.state);
    reply?.replaceWith(partial);
  } else {
    if (!j.supplements?.length && reply?.previousElementSibling?.matches('.user')) reply.previousElementSibling.remove();
    reply?.remove();
  }
  byId('empty').hidden=!!id || !!j.partial;
  saveDraft();
  const key=id ? draftKey() : newKey(app,j.projectId || project.value);
  moveDraft(jobKey(j),key);
  if (!drafts.has(key)) storeText(key,j.input?.text || '');
  if (!fileDrafts.has(key) && j.input?.files?.length) fileDrafts.set(key,j.input.files);
  bindDraft(key);
  setMessage('warning',j.error);
  releaseJob(j);
}

async function stopJob() {
  const j=stream;
  if (!j) return;
  j.stopping=true;
  updateControls();
  if (j.sending) return;
  try {
    await request('stop',{job:j.job});
    pollJob(j);
  } catch (e) {
    j.stopping=false;
    if (stream===j) { updateControls(); toast(e.message); }
  }
}

async function sendMessage(fork) {
  if (stream || byId('send').disabled) return;
  if (fork && (app!=='codex' || !id)) return;
  const text=input.value.trim()?input.value:'请阅读并分析附件。';
  const files=attachments;
  const job=Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('');
  const payload={job,app,id,text,files,model:byId('model').value,effort:byId('effort').value};
  if (fork) payload.fork=true;
  if (!id) payload.projectId=project.value;
  const token=generation;
  const j={job,app,id,access:fullAccess?'full':'read',model:payload.model,effort:payload.effort,row:activeSession,projectId:activeSession?.projectId || payload.projectId,base:historyRows,cursor:historyCursor,
    previousContext:currentContext,title:text.trim().slice(0,56),input:{text,files},state:'running',started:Date.now(),sending:true};
  ++readEpoch;
  jobs.set(job,j);
  stream=j;
  if (!id) byId('title').textContent=j.title;
  byId('fork').hidden=true;
  byId('empty').hidden=true;
  setMessage('warning','');
  clearTimeout(draftTimer);
  storeText(composerKey,'');
  fileDrafts.delete(composerKey);
  bindDraft(jobKey(j));
  resize();
  updateControls();
  renderTasks();
  renderList();
  mountJob(j);
  let submitted=false;
  try {
    if (fullAccess) {
      if (!secureAccess || !relayAccess.enabled(app)) throw new Error('完全访问授权已过期。');
      payload.access='full';
      payload.proof=await relayAccess.sign(payload);
      if (token!==generation) return;
    }
    if (j.stopping) throw new Error('已取消发送。');
    submitted=true;
    const info=await request('start',payload);
    if (token!==generation) return;
    Object.assign(j,info,{sending:false});
    if (stream===j) try { sessionStorage.setItem('relay.lastJob',job); } catch {}
    if (j.stopping) {
      try { await request('stop',{job}); } catch { j.stopping=false; updateControls(); toast('未确认停止，请重试'); }
    }
    pollJob(j);
  } catch(error) {
    if (token!==generation) return;
    j.sending=false;
    if (submitted && (!error.status || [503,504].includes(error.status))) {
      if (stream===j) connectionStep('等待连接恢复，正在确认任务状态…');
      return;
    }
    j.local=true;
    failJob(j,error);
  }
}

async function steerJob() {
  const j=stream;
  if (!j || byId('steer').disabled) return;
  const token=generation;
  const payload={app:j.app,job:j.job,text:input.value,access:j.access};
  j.delivering=true;
  updateControls();
  try {
    if (payload.access==='full') payload.proof=await relayAccess.sign(payload,'steer');
    if (token!==generation || j.stopping) return;
    const result=await request('steer',payload,AbortSignal.timeout?.(40000));
    if (token!==generation || !result.ok) return;
    storeText(jobKey(j),'');
    if (stream===j) {
      input.value='';
      resize();
      pollJob(j);
    }
    toast(j.app==='antigravity' && j.access!=='full'?'已加入当前会话的队列':clients[j.app].name+' 已收到');
  } catch (error) {
    if (token!==generation) return;
    if (error.code==='ACCESS_DENIED') {
      relayAccess.lock(j.app);
      syncAccess();
      restoreAccess();
    }
    toast(error.message);
  } finally {
    j.delivering=false;
    if (stream===j) updateControls();
  }
}
byId('steer').onclick = () => { if (!submitCommand()) steerJob(); };
const slashMenu=byId('slash-menu'), slashList=byId('slash-list');
let selection=0, suggestions=[];
function commandPath(client,dir) {
  return 'commands?'+new URLSearchParams({app:client,projectId:dir});
}
function loadCommands(client,data=cache.get('list?app='+client)?.data,force=false) {
  if (!data?.commandCatalog || !authenticated || !online) return;
  const dir=client===app ? project.value : data.projects?.find(p=>p.default)?.id;
  if (!dir || !data.projects.some(p=>p.id===dir)) return;
  const path=commandPath(client,dir);
  if (pending.has(path) || (!force && Date.now()-(cache.get(path)?.at || 0)<120000)) return;
  const token=generation;
  cached(path,force?0:120000).catch(()=>{
    if (token===generation && client===app && dir===project.value && !slashMenu.hidden) toast('客户端指令暂时不可用，请刷新重试');
  }).finally(()=>{
    if (token===generation && client===app && dir===project.value && !slashMenu.hidden) showCommands();
  });
}
function closeCommands() {
  slashMenu.hidden=true;
  slashList.replaceChildren();
  input.removeAttribute('aria-activedescendant');
  suggestions=[];
  selection=0;
}
function replaceCommand(text='') {
  closeCommands();
  input.value=text;
  input.setSelectionRange(text.length,text.length);
  editRevision++;
  resize();
  saveDraft();
  input.focus({preventScroll:true});
}
function commandRows() {
  const rows=[];
  const add=(name,description,run)=>rows.push({name,description,run});
  const submenu=name=>()=>replaceAndOpen('/'+name+' ');
  if (!stream) {
    add('model','切换模型',submenu('model'));
    if (!byId('effort-control').hidden) add('effort','调整推理强度',submenu('effort'));
    add('permissions','选择访问权限',submenu('permissions'));
  }
  add(app==='codex'?'status':'usage','查看剩余额度和重置时间',()=>byId('quota').click());
  if (stream) add('stop','停止当前任务',stopJob);
  add(app==='codex'?'new':'clear','新建会话，保留原对话',()=>byId('new').click());
  add('resume','搜索项目和历史会话',()=>{
    if (innerWidth<=760) drawer(true);
    byId('search').focus();
  });
  if (id && !stream) {
    add('rename','修改受控机上的会话名',arg=>{
      openRename(activeSession);
      if (arg) renameTitle.value=arg.slice(0,100);
    });
    if (app==='codex') add('fork','在分支中发送新消息',()=>replaceCommand('/fork '));
  }
  if (historyRows.some(r=>r.role==='assistant' && r.text)) {
    add('copy','复制最近一条回复',()=>copy(historyRows.findLast(r=>r.role==='assistant' && r.text).text));
  }
  const names=new Set(rows.map(r=>r.name));
  if (!stream) {
    const remote=cache.get(commandPath(app,project.value))?.data.commands || [];
    if (remote.some(c=>c.skill)) add('skills','浏览当前项目可用的技能',submenu('skills'));
    for (const row of remote) {
      if (names.has(row.name) || ['help','skills','fork'].includes(row.name) || (!id && row.name==='compact')) continue;
      rows.push(row);
    }
  }
  add('help','浏览快捷指令',()=>replaceAndOpen('/'));
  return rows;
}
function replaceAndOpen(value) {
  replaceCommand(value);
  showCommands();
}
function subcommands(name) {
  if (name==='skills') return commandRows().filter(c=>c.skill);
  if (name==='permissions') {
    return ['read','full'].map(mode=>({name:mode,description:(mode==='read'?'只读':'完全访问')+
      (fullAccess===(mode==='full')?' · 当前':''),run:()=>byId('access-'+mode).click()}));
  }
  if (name!=='model' && name!=='effort') return [];
  const select=byId(name);
  return [...select.options].map(option=>({name:option.value,label:option.text,
    description:(option.selected?'当前 · ':'')+option.value,run:()=>{
      select.value=option.value;
      select.dispatchEvent(new Event('change'));
      toast('已选择 '+option.text);
    }}));
}
function matchCommand(name) {
  if (name==='usage' || name==='quota' || name==='status') return app==='codex'?'status':'usage';
  if (['clear','new','reset'].includes(name)) return app==='codex'?'new':'clear';
  return name;
}
function highlightCommand(index) {
  if (!suggestions.length) return;
  slashList.children[selection]?.setAttribute('aria-selected','false');
  selection=(index+suggestions.length)%suggestions.length;
  const el=slashList.children[selection];
  el.setAttribute('aria-selected','true');
  input.setAttribute('aria-activedescendant',el.id);
  el.scrollIntoView({block:'nearest'});
}
function chooseCommand(row,arg='') {
  if (!row) return;
  if (row.run) {
    replaceCommand();
    row.run(arg);
  } else {
    const prefix=row.skill && app==='codex'?'$':'/';
    replaceCommand(prefix+row.name+' '+arg);
    if (row.full && !fullAccess) toast('使用此技能需要先开启完全访问');
  }
}
function showCommands() {
  const match=/^\/(?:(model|effort|permissions|skills) +)?([^\s/]*)$/i.exec(input.value);
  if (!match || !composerKey || !authenticated || input.readOnly) return closeCommands();
  const group=match[1]?.toLowerCase();
  if (stream && group) return closeCommands();
  const q=match[2].toLowerCase(), prev=suggestions[selection]?.name;
  const rows=group ? subcommands(group) : commandRows();
  const rank=row=>row.name===q ? 0 : row.name.startsWith(q)?1 : row.name.includes(q)?2:3;
  suggestions=rows.filter(r=>!q || rank(r)<3 || ((r.label || '')+' '+(r.description || '')).toLowerCase().includes(q))
    .sort((a,b)=>rank(a)-rank(b));
  const path=commandPath(app,project.value);
  const loading=!stream && pending.has(path);
  if (!suggestions.length && !loading) return closeCommands();
  const header=clients[app].name+'  ·  '+(group ? '/'+group : '快捷指令');
  byId('slash-caption').textContent=header+(loading?'  ·  正在载入…':'  ·  '+suggestions.length);
  slashMenu.hidden=false;
  slashList.replaceChildren(...suggestions.map((row,i)=>{
    const btn=node('button');
    btn.type='button';
    btn.id='slash-'+i;
    btn.tabIndex=-1;
    btn.setAttribute('role','option');
    btn.title=row.description || '';
    btn.append(node('strong','',row.label || (group && group!=='skills'?'':'/')+row.name),
      node('span','',row.description || ''));
    if (row.skill) btn.append(node('small','',row.full?'完全访问':'Skill'));
    btn.onmousedown=e=>e.preventDefault();
    btn.onclick=()=>chooseCommand(row);
    return btn;
  }));
  positionCommands();
  highlightCommand(Math.max(0,suggestions.findIndex(r=>r.name===prev)));
}
function positionCommands() {
  if (slashMenu.hidden) return;
  const space=byId('compose').getBoundingClientRect().top-(window.visualViewport?.offsetTop || 0)-62;
  slashList.style.setProperty('--slash-height',Math.max(75,space)+'px');
}
window.visualViewport?.addEventListener('resize',positionCommands);
document.addEventListener('pointerdown',e=>{
  if (!slashMenu.hidden && e.target!==input && !slashMenu.contains(e.target)) closeCommands();
});
function submitCommand() {
  if (input.value.trim()==='/') { replaceAndOpen('/'); return true; }
  const match=/^\/([\w:-]+)(?:\s+([\s\S]*))?$/.exec(input.value);
  if (!match) return false;
  const name=matchCommand(match[1]), arg=match[2]?.trim() || '';
  const row=commandRows().find(c=>c.name===name);
  if (!row) {
    if (pending.has(commandPath(app,project.value))) { toast('正在加载快捷指令，请稍候'); return true; }
    return false;
  }
  if (name==='fork' && arg) {
    if (!byId('send').disabled) { replaceCommand(arg); sendMessage(true); }
    return true;
  }
  if (row.run && arg && name!=='rename') {
    const option=subcommands(name).find(c=>c.name===arg);
    if (option) chooseCommand(option);
    else toast('请从 /'+name+' 列表中选择');
    return true;
  }
  if (row.run) { chooseCommand(row,arg); return true; }
  if (row.full && !fullAccess) { openAccess(); return true; }
  if (row.skill && app==='codex') chooseCommand(row,arg);
  return false;
}
byId('compose').onsubmit = event => {
  event.preventDefault();
  if (submitCommand()) return;
  if (stream) steerJob();
  else sendMessage(false);
};
byId('fork').onclick = () => sendMessage(true);

input.oninput = () => {
  editRevision++;
  resize();
  if (input.value.startsWith('/')) loadCommands(app);
  closeCommands();
  showCommands();
  clearTimeout(draftTimer);
  draftTimer=setTimeout(saveDraft,150);
};
input.onkeydown = event => {
  if (event.isComposing || event.keyCode===229) return;
  if (!slashMenu.hidden && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
    if (event.key==='Escape') {event.preventDefault(); closeCommands(); return;}
    if (['ArrowDown','ArrowUp'].includes(event.key)) {
      event.preventDefault();
      highlightCommand(selection+(event.key==='ArrowDown'?1:-1));
      return;
    }
    if (event.key==='Tab' || (event.key==='Enter' && !matchMedia('(pointer: coarse)').matches)) {
      event.preventDefault();
      const row=suggestions[selection];
      if (!row) return;
      if (event.key==='Enter' && !row.run && input.value==='/'+row.name) byId('compose').requestSubmit();
      else chooseCommand(row);
      return;
    }
  }
  if (event.key !== 'Enter' || event.shiftKey) return;
  if (matchMedia('(pointer: coarse)').matches && !event.ctrlKey && !event.metaKey) return;
  event.preventDefault();
  byId('compose').requestSubmit();
};
byId('stop').onclick = stopJob;
byId('search').oninput = () => renderList();
project.onchange = () => {
  editRevision++;
  projectChoices.set(app, project.value);
  switchProjectDraft();
  loadCommands(app);
  showProjectPath();
  checkSize();
};
projectFilter.onchange = () => {
  editRevision++;
  projectFilters.set(app, projectFilter.value);
  if (projectFilter.value) groupStates.set(app + ':' + projectFilter.value, true);
  projectChoices.set(app, projectFilter.value);
  renderProjects();
  switchProjectDraft();
  renderList();
  checkSize();
};
byId('filter').oninput = () => renderList(true);
byId('cancel').onclick = () => dialog.close();
byId('forward-chat').onclick = () => transfer(null);
byId('target-new').onclick = () => forwardTo(null);
byId('new').onclick = byId('quick-new').onclick = () => {
  if (projectFilter.value) projectChoices.set(app, projectFilter.value);
  selectChat(app);
  input.focus();
};
byId('refresh').onclick = async () => {
  await status();
  if (!authenticated || stream || !online) return;
  histories.delete(draftKey());
  loadCommands(app,undefined,true);
  loadSessions(true);
  if (id) selectChat(app, { ...activeSession, id, title: byId('title').textContent });
};
byId('menu').onclick = () => drawer(true);
byId('shade').onclick = byId('close').onclick = () => drawer(false);
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !dialog.open) drawer(false);
});
window.addEventListener('resize', () => {
  if (innerWidth > 760) drawer(false);
});
byId('jump').onclick = latest;
window.addEventListener('online', () => { if (authenticated) status(); });
window.addEventListener('offline', () => setOnline(false));
document.addEventListener('visibilitychange', () => {
  if (document.hidden) savePageDraft();
  if (!document.hidden && authenticated) { status(); syncTasks(); pollJob(stream); }
});
setInterval(() => { if (authenticated && !document.hidden) {
  if (!online) status();
  else syncTasks();
} }, 3500);
setInterval(() => { if (authenticated && online && !document.hidden) loadSessions(); }, 30000);
setInterval(() => {
  if (authenticated && online && !document.hidden && app==='claude' && !byId('quota-refresh').disabled) loadQuota();
}, 60000);
setInterval(() => { if (authenticated && online && !document.hidden) pollJob(stream); }, 650);
status();
