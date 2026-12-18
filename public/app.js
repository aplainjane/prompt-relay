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
const accessCode = byId('access-code');
const secureAccess = window.isSecureContext && (location.protocol === 'https:' || location.hostname === '127.0.0.1');
const project = byId('project');
const projectFilter = byId('project-filter');
const projectChoices = new Map();
const projectFilters = new Map();
const drafts = new Map();
const pageSize = 40;
const maxLength = 32000;
let app = 'codex';
let id = null;
let authenticated = false;
let online = false;
let reading = false;
let loadingProjects = false;
let stream = null;
let readEpoch = 0;
let listEpoch = 0;
let statusEpoch = 0;
let sessions = [];
let projects = [];
let activeSession = null;
let historyRows = [];
let firstRow = 0;
let destination = '';
let targetRows = [];
let forwarded = '';
let toastTimer;
let httpsPort = 18443;
let fullAccess = false;
let unlocking = false;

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
for (const name of ['square-terminal', 'asterisk', 'orbit', 'copy', 'forward', 'eye', 'eye-off']) {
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
  if (!full) {
    if (typeof relayAccess !== 'undefined') relayAccess.lock();
    accessCode.value = '';
    accessDialog.close();
  }
  byId('access-read').setAttribute('aria-pressed', String(!full));
  byId('access-full').setAttribute('aria-pressed', String(full));
}

byId('access-read').onclick = () => setAccess(false);
byId('access-full').onclick = () => {
  if (app !== 'codex' || fullAccess || stream || unlocking) return;
  byId('access-insecure').hidden = secureAccess;
  byId('access-form').hidden = !secureAccess;
  byId('access-https').href = 'https://' + location.hostname + ':' + httpsPort + '/';
  setMessage('access-error', '');
  accessDialog.showModal();
  if (secureAccess) accessCode.focus();
};
byId('access-cancel').onclick = () => accessDialog.close();
accessDialog.onclose = () => { accessCode.value = ''; };
byId('access-form').onsubmit = async event => {
  event.preventDefault();
  if (!secureAccess || !accessDialog.open || app !== 'codex' || unlocking) return;
  unlocking = true;
  byId('access-confirm').disabled = true;
  setMessage('access-error', '');
  const selected = project.value;
  try {
    if (typeof relayAccess === 'undefined') throw new Error('授权组件未加载，请刷新页面。');
    const result = relayAccess.unlock(accessCode.value.replace(/[\s-]/g, ''));
    accessCode.value = '';
    await result;
    // Closing the dialog or changing projects invalidates a pending unlock.
    if (!accessDialog.open || selected !== project.value || !authenticated) return setAccess(false);
    setAccess(true);
    accessDialog.close();
  } catch (error) {
    accessCode.value = '';
    setMessage('access-error', error.message);
    accessCode.focus();
  } finally {
    unlocking = false;
    byId('access-confirm').disabled = false;
  }
};
window.addEventListener('pagehide', () => setAccess(false));

function updateControls() {
  byId('send').hidden = Boolean(stream);
  checkSize();
  byId('forward-chat').disabled = Boolean(stream) || reading || !historyRows.length;
  byId('model').disabled = Boolean(stream);
  byId('access-read').disabled = Boolean(stream);
  byId('access-full').disabled = Boolean(stream) || loadingProjects || reading;
  project.disabled = id !== null || Boolean(stream) || loadingProjects;
  projectFilter.disabled = Boolean(stream);
  byId('stop').hidden = !stream;
  byId('refresh').disabled = Boolean(stream);
  input.readOnly = Boolean(stream);
  for (const el of document.querySelectorAll('.clients button, .entry, #new, #quick-new, .forward')) {
    el.disabled = Boolean(stream);
  }
}

function resize() {
  input.style.height = 'auto';
  input.style.height = input.scrollHeight + 'px';
  checkSize();
}

function checkSize() {
  const excess = input.value.length - maxLength;
  setMessage('size-warning', excess > 0 ? '消息上限为 32,000 字，请删减 ' + excess + ' 字。' : '');
  byId('send').disabled = excess > 0 || !input.value.trim() || reading || !online || activeSession?.readOnly ||
    (id === null && (loadingProjects || !project.value));
  byId('fork').disabled = byId('send').disabled || Boolean(stream);
}

function setOnline(value) {
  online = value;
  byId('connection').classList.toggle('online', value);
  byId('connection').textContent = value ? '已连接' : '工作站离线';
  updateControls();
}

function lock(reason = '') {
  authenticated = false;
  setAccess(false);
  statusEpoch++;
  readEpoch++;
  listEpoch++;
  stream?.abort();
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
  targetRows = [];
  forwarded = '';
  drafts.clear();
  drawer(false);
  dialog.close();
  for (const key of ['messages', 'sessions', 'targets', 'notice', 'warning', 'title']) byId(key).replaceChildren();
  input.value = byId('password').value = byId('search').value = byId('filter').value = '';
  byId('model').value = 'default';
  byId('workspace').hidden = true;
  byId('gate').hidden = false;
  byId('enter').disabled = false;
  setPasswordVisibility(false);
  setMessage('login-error', reason);
  byId('password').focus();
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
  if (response.ok && path === 'send') return response;
  const data = await response.json().catch(() => null);
  if (response.status === 401 && authenticated && path !== 'login') lock('登录已过期，请重新登录。');
  if (response.status === 503) setOnline(false);
  if (!response.ok || !data) throw requestError(data);
  return data;
}

function requestError(data) {
  const error = new Error(data?.error || '请求未完成，请稍后重试。');
  error.code = data?.code;
  return error;
}

async function status() {
  const epoch = ++statusEpoch;
  try {
    const info = await request('status', undefined, AbortSignal.timeout?.(10000));
    if (epoch !== statusEpoch) return;
    if (Number.isInteger(info.httpsPort) && info.httpsPort > 0 && info.httpsPort <= 65535) httpsPort = info.httpsPort;
    if (!info.authenticated) {
      if (authenticated) lock('登录已过期，请重新登录。');
      return;
    }
    const reconnect = !online && info.online;
    setOnline(info.online);
    if (!authenticated) {
      authenticated = true;
      byId('gate').hidden = true;
      byId('workspace').hidden = false;
      selectChat(app);
      loadSessions();
    } else if (reconnect && !stream) {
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
    await request('login', { password: byId('password').value });
    byId('password').value = '';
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
  byId('model').hidden = app !== 'antigravity';
  byId('access').hidden = app !== 'codex';
  byId('workspace').dataset.app = app;
  const client = clients[app];
  byId('client').replaceChildren(icon(client.icon), client.name);
  document.querySelector('#empty .avatar').replaceChildren(icon(client.icon));
  document.querySelector('#empty h2').textContent = '与 ' + client.name + ' 开始对话';
  input.placeholder = '给 ' + client.name + ' 发送消息';
  for (const el of document.querySelectorAll('#workspace .clients')) {
    clientButtons(el, app, next => {
      if (next !== app) selectChat(next);
    });
  }
}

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
  const previous = project.value;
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
  if (fullAccess && previous !== project.value) setAccess(false);
  project.disabled = id !== null || Boolean(stream) || loadingProjects;
  showProjectPath();
}

function renderList(target = false) {
  const box = byId(target ? 'targets' : 'sessions');
  const query = byId(target ? 'filter' : 'search').value.trim().toLowerCase();
  const rows = target ? targetRows : sessions;
  box.replaceChildren();
  for (const row of rows) {
    if (!target && projectFilter.value && projectFilter.value !== row.projectId) continue;
    const title = row.title || '未命名会话';
    if (!title.toLowerCase().includes(query)) continue;
    const button = node('button', 'entry');
    button.setAttribute('aria-current', String(!target && row.id === id));
    button.append(node('span', '', title));
    button.title = row.projectLabel ? row.projectLabel + ' · ' + title : title;
    if (row.updatedAt) {
      const date = new Date(row.updatedAt);
      const fmt = date.toDateString() === new Date().toDateString()
        ? { hour: '2-digit', minute: '2-digit' } : { month: 'numeric', day: 'numeric' };
      button.append(node('small', '', date.toLocaleString('zh-CN', fmt)));
    }
    button.disabled = Boolean(stream);
    button.onclick = () => target ? forwardTo(row) : selectChat(app, row);
    box.append(button);
  }
  if (!box.childElementCount) box.append(node('div', 'hint', query ? '没有匹配的会话' : '暂无历史会话'));
}

async function loadSessions() {
  const epoch = ++listEpoch;
  loadingProjects = true;
  renderProjects();
  updateControls();
  if (!sessions.length) byId('sessions').replaceChildren(node('div', 'hint', '正在读取会话…'));
  try {
    const data = await request('list?app=' + app);
    if (epoch !== listEpoch) return;
    sessions = data.sessions || [];
    projects = (data.projects || []).filter(item => item.id);
    setMessage('notice', data.notice || '');
    const current = sessions.find(row => row.id === id);
    if (current?.title) byId('title').textContent = current.title;
    if (current) activeSession = current;
    if (activeSession?.note) setMessage('warning', activeSession.note);
  } catch (error) {
    if (epoch !== listEpoch) return;
    setMessage('notice', error.message);
  } finally {
    if (epoch === listEpoch) {
      loadingProjects = false;
      renderProjects();
      renderList();
      updateControls();
    }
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

function message(role, text) {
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
  const actions = node('div', 'actions');
  for (const [name, label, handler] of [['copy', '复制', copy], ['forward', '转发', transfer]]) {
    const button = node('button', name);
    button.append(icon(name));
    button.title = label;
    button.setAttribute('aria-label', label);
    button.onclick = () => handler(content.textContent);
    actions.append(button);
  }
  article.append(content, actions);
  return article;
}

function olderMessages() {
  const box = byId('messages');
  const prevHeight = chat.scrollHeight;
  const end = firstRow;
  firstRow = Math.max(0, end - pageSize);
  const fragment = document.createDocumentFragment();
  for (const row of historyRows.slice(firstRow, end)) fragment.append(message(row.role, row.text));
  box.prepend(fragment);
  if (end < historyRows.length) chat.scrollTop += chat.scrollHeight - prevHeight;
}

function nearBottom() {
  return chat.scrollHeight - chat.scrollTop - chat.clientHeight < 75;
}
function latest() {
  chat.scrollTop = chat.scrollHeight;
  byId('jump').hidden = true;
}
chat.onscroll = () => {
  if (chat.scrollTop < 80 && firstRow && !reading) olderMessages();
  byId('jump').hidden = nearBottom();
};

function draftKey() {
  return JSON.stringify([app, id]);
}

async function selectChat(key, row = null, extra = '') {
  if (stream) return;
  setAccess(false);
  const epoch = ++readEpoch;
  drawer(false);
  if (input.value) drafts.set(draftKey(), input.value);
  else drafts.delete(draftKey());
  const changed = app !== key;
  setClient(key);
  id = row?.id ?? null;
  activeSession = row;
  if (changed) {
    byId('search').value = '';
    setMessage('notice', '');
    sessions = [];
    projects = [];
    loadSessions();
  }
  renderProjects();
  if (!changed) renderList();
  byId('title').textContent = row?.title || (id ? '未命名会话' : '新会话');
  byId('fork').hidden = true;
  setMessage('warning', row?.note || '');
  byId('jump').hidden = true;
  input.value = [drafts.get(draftKey()), extra].filter(Boolean).join('\n\n');
  reading = id !== null;
  historyRows = [];
  firstRow = 0;
  byId('empty').hidden = reading;
  byId('messages').replaceChildren();
  resize();
  updateControls();
  if (extra) toast('已放入输入框，确认后发送');
  if (!reading) return;
  byId('messages').append(node('div', 'hint', '正在读取消息…'));
  try {
    const data = await request('read?' + new URLSearchParams({ app, id }));
    if (epoch !== readEpoch) return;
    byId('messages').replaceChildren();
    historyRows = data.messages;
    firstRow = historyRows.length;
    olderMessages();
    if (!historyRows.length) byId('messages').append(node('div', 'hint',
      activeSession?.readOnly ? '没有可读取的本地消息' : '这段会话还没有消息'));
    reading = false;
    latest();
  } catch (error) {
    if (epoch !== readEpoch) return;
    byId('messages').replaceChildren(node('div', 'hint', '读取失败，请刷新会话'));
    setMessage('warning', error.message);
  } finally {
    if (epoch === readEpoch) updateControls();
  }
}

function transcript(limit) {
  const parts = [];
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
        return { text: marker + tail, range: '已截断，仅保留最后一条消息的末尾 ' + tail.length + ' 字。' };
      }
      break;
    }
    parts.push(prefix + row.text);
    remaining -= cost;
  }
  const range = parts.length < historyRows.length
    ? '已截断，' + historyRows.length + ' 条消息中仅保留最近 ' + parts.length + ' 条。' : '';
  return { text: parts.reverse().join('\n\n'), range };
}

function transfer(text) {
  forwarded = text;
  const wholeChat = text === null;
  byId('transfer-title').textContent = wholeChat ? '转发当前会话到' : '转发到';
  setMessage('transfer-range', wholeChat ? transcript(maxLength).range : '');
  dialog.showModal();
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
    const data = await request('list?app=' + key);
    if (!dialog.open || key !== destination) return;
    targetRows = data.sessions.filter(row => !row.readOnly && (key !== app || row.id !== id));
    renderList(true);
  } catch (error) {
    if (dialog.open && key === destination) byId('targets').replaceChildren(node('div', 'hint', error.message));
  }
}

function forwardTo(row) {
  if (forwarded === null) {
    const key = JSON.stringify([destination, row?.id ?? null]);
    const draft = key === draftKey() ? input.value : drafts.get(key);
    const limit = maxLength - (draft ? draft.length + 2 : 0);
    if (limit < 32) {
      setMessage('transfer-range', '目标会话的草稿太长，请先整理草稿或选择其他会话。');
      return;
    }
    const { text, range } = transcript(limit);
    dialog.close();
    selectChat(destination, row, text);
    if (range) setMessage('warning', range);
    forwarded = '';
    return;
  }
  dialog.close();
  selectChat(destination, row, forwarded);
  forwarded = '';
}

async function readStream(response, onDelta) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { done, value } = await reader.read();
    buffer += decoder.decode(value, { stream: !done });
    const lines = buffer.split('\n');
    buffer = done ? '' : lines.pop();
    for (const line of lines) {
      if (!line.trim()) continue;
      const data = JSON.parse(line);
      if (data.error) throw requestError(data);
      if (typeof data.delta === 'string') onDelta(data.delta);
      if (typeof data.text === 'string') return data;
    }
    if (done) throw new Error('回复连接中断，请刷新会话确认发送结果。');
  }
}

async function sendMessage(fork) {
  const text = input.value;
  if (stream || byId('send').disabled) return;
  if (fork && (byId('fork').hidden || app !== 'codex' || !id)) return;
  byId('fork').hidden = true;
  const controller = new AbortController();
  stream = controller;
  const box = byId('messages');
  box.querySelector('.hint')?.remove();
  const reply = message('assistant', '');
  const content = reply.querySelector('.text');
  const actions = reply.querySelector('.actions');
  actions.hidden = true;
  reply.classList.add('streaming');
  const outgoing = message('user', text);
  box.append(outgoing, reply);
  byId('empty').hidden = true;
  setMessage('warning', '');
  drafts.delete(draftKey());
  input.value = '';
  resize();
  updateControls();
  latest();
  try {
    const payload = { app, id, text };
    if (fork) payload.fork = true;
    if (id === null) payload.projectId = project.value;
    if (app === 'antigravity') payload.model = byId('model').value;
    if (fullAccess) {
      if (app !== 'codex' || !secureAccess || !relayAccess.enabled()) {
        setAccess(false);
        throw new Error('完全访问授权已过期，消息未发送。');
      }
      payload.access = 'full';
      payload.proof = await relayAccess.sign(payload);
      if (controller !== stream || controller.signal.aborted) return;
      if (!fullAccess || !payload.proof) throw new Error('完全访问授权已失效，消息未发送。');
    }
    const response = await request('send', payload, controller.signal);
    const final = await readStream(response, delta => {
      const follow = nearBottom();
      content.append(delta);
      if (follow) latest();
    });
    if (controller !== stream) return;
    const follow = nearBottom();
    if (!id) {
      byId('title').textContent = text.trim().slice(0, 56);
      activeSession = { id: final.id, projectId: payload.projectId, projectLabel: project.selectedOptions[0].text };
    } else if (fork && final.id && final.id !== id) {
      const title = '分支 · ' + byId('title').textContent;
      byId('title').textContent = title;
      activeSession = { ...activeSession, id: final.id, title };
      toast('已切换到新分支');
    }
    id = final.id || id;
    renderProjects();
    content.textContent = final.text;
    historyRows.push({ role: 'user', text }, { role: 'assistant', text: final.text });
    if (follow) latest();
  } catch (error) {
    if (controller !== stream) return;
    const conflict = error.code === 'CODEX_BUSY' && app === 'codex' && id !== null;
    if (error.code === 'ACCESS_DENIED') setAccess(false);
    if (conflict || !content.textContent) {
      outgoing.remove();
      reply.remove();
      if (id === null) byId('empty').hidden = false;
    }
    byId('fork').hidden = !conflict;
    if (!controller.signal.aborted) input.value = text;
    setMessage('warning', controller.signal.aborted ? '已停止接收回复' : error.message);
  } finally {
    if (stream === controller) {
      stream = null;
      reply.classList.remove('streaming');
      actions.hidden = false;
      resize();
      updateControls();
      loadSessions();
    }
  }
}

byId('compose').onsubmit = event => {
  event.preventDefault();
  sendMessage(false);
};
byId('fork').onclick = () => sendMessage(true);

input.oninput = resize;
input.onkeydown = event => {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
  if (matchMedia('(pointer: coarse)').matches && !event.ctrlKey && !event.metaKey) return;
  event.preventDefault();
  byId('compose').requestSubmit();
};
byId('stop').onclick = () => stream?.abort();
byId('search').oninput = () => renderList();
project.onchange = () => {
  setAccess(false);
  projectChoices.set(app, project.value);
  showProjectPath();
  checkSize();
};
projectFilter.onchange = () => {
  projectFilters.set(app, projectFilter.value);
  projectChoices.set(app, projectFilter.value);
  renderProjects();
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
  loadSessions();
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
  if (!document.hidden && authenticated) status();
});
setInterval(() => { if (authenticated && !document.hidden) status(); }, 15000);
status();
