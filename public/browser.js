'use strict';

// The shared workstation browser. Everything typed here goes straight to the page and never into a chat job.
const relayBrowser = (() => {
  const saved = 'relay.browser.v1';
  const blank = ' ';
  let token = null, open = false, epoch = 0, after = 0;
  let view = null, sending = false, queue = [], press = null, lastTap = null, movedAt = 0;
  let ui;

  function remember(value) {
    token = value;
    try {
      if (value) sessionStorage.setItem(saved,value);
      else sessionStorage.removeItem(saved);
    } catch {}
  }
  const human = () => view?.control === 'human';

  function show(value) {
    open = value;
    ui.panel.hidden = !value;
    ui.toggle.setAttribute('aria-expanded',String(value));
    epoch++;
    queue = [];
    press = null;
    if (!value) return;
    if (!token) try { token = sessionStorage.getItem(saved); } catch {}
    if (token) watch();
    else askPassword();
  }
  function askPassword(message = '') {
    remember(null);
    epoch++;
    ui.auth.hidden = false;
    ui.body.hidden = true;
    setMessage('browser-auth-error',message);
    ui.password.focus();
  }
  async function unlock(event) {
    event.preventDefault();
    const password = ui.password.value;
    ui.password.value = '';
    ui.confirm.disabled = true;
    setMessage('browser-auth-error','');
    const mine = ++epoch;
    try {
      const result = await request('browser/open',{password});
      if (mine !== epoch || !open) return;
      remember(result.token);
      render(result.state);
      watch();
    } catch (error) {
      if (mine === epoch) askPassword(error.message);
    } finally { ui.confirm.disabled = false; }
  }
  async function close() {
    const old = token;
    remember(null);
    show(false);
    clear();
    if (old) await request('browser/close',{token:old}).catch(()=>{});
  }
  function clear() {
    view = null;
    ui.image.removeAttribute('src');
    ui.image.hidden = true;
    ui.address.value = '';
    ui.tabs.replaceChildren();
  }

  async function watch() {
    const mine = ++epoch;
    after = 0;
    ui.auth.hidden = true;
    ui.body.hidden = false;
    while (open && token && mine === epoch) {
      if (document.hidden) {
        await new Promise(done=>document.addEventListener('visibilitychange',done,{once:true}));
        continue;
      }
      try {
        const frame = await request('browser/frame',{token,after},AbortSignal.timeout?.(45000));
        if (mine !== epoch) return;
        after = frame.version;
        if (frame.image) {
          ui.image.src = 'data:image/jpeg;base64,' + frame.image;
          ui.image.hidden = false;
        }
        render(frame.state);
      } catch (error) {
        if (mine !== epoch) return;
        if (error.code === 'ACCESS_DENIED') return askPassword(error.message);
        if (!authenticated) return;
        ui.status.textContent = '画面暂时中断，正在重试…';
        await new Promise(done=>setTimeout(done,2500));
      }
    }
  }
  function render(state) {
    view = state;
    const mine = human();
    ui.ai.setAttribute('aria-pressed',String(!mine));
    ui.human.setAttribute('aria-pressed',String(mine));
    ui.stage.classList.toggle('human',mine);
    for (const control of [ui.address,ui.back,ui.forward,ui.reload,ui.add,ui.drop,ui.tabs,ui.keyboard]) control.disabled = !mine;
    if (document.activeElement !== ui.address) ui.address.value = state.url === 'about:blank' ? '' : state.url;
    ui.tabs.replaceChildren(...state.tabs.map(row=>{
      const option = node('option','',row.title || row.url || '新标签页');
      option.value = row.id;
      option.selected = row.active;
      return option;
    }));
    const file = state.downloads.at(-1);
    ui.status.textContent = file ? ({saving:'正在下载 ',saved:'已保存到工作站 ',failed:'下载失败 '})[file.status] + file.name :
      mine ? '由你操作，AI 已暂停。' : 'AI 可以操作，你可以随时接手。';
    setMessage('browser-request',mine && state.request ? 'AI 请你处理：' + state.request : '');
    ui.dialog.hidden = !state.dialog;
    if (state.dialog) {
      ui.dialogText.textContent = state.dialog.message || '网页请求确认';
      ui.dialogInput.hidden = state.dialog.type !== 'prompt';
      ui.accept.disabled = ui.dismiss.disabled = !mine;
    }
  }

  function send(event) {
    if (!token) return;
    const last = queue.at(-1);
    if (event.type === 'move' && last?.type === 'move') queue[queue.length-1] = event;
    else if (event.type === 'wheel' && last?.type === 'wheel') {
      last.dx += event.dx;
      last.dy += event.dy;
    } else if (event.type === 'text' && last?.type === 'text') last.text += event.text;
    else queue.push(event);
    pump();
  }
  async function pump() {
    if (sending) return;
    sending = true;
    try {
      while (queue.length && token) {
        const events = queue.splice(0,100);
        const mine = epoch;
        try { await request('browser/input',{token,events}); }
        catch (error) {
          queue = [];
          if (mine !== epoch) continue;
          if (error.code === 'ACCESS_DENIED') askPassword(error.message);
          else toast(error.message);
        }
      }
    } finally { sending = false; }
  }
  function allowed() {
    if (human()) return true;
    toast('目前由 AI 操作，请先点“我来操作”。');
    return false;
  }

  function point(event) {
    const box = ui.image.getBoundingClientRect();
    if (!box.width) return;
    const limit = (value,max)=>Math.max(0,Math.min(max,Math.round(value)));
    return {x:limit((event.clientX-box.left)/box.width*view.width,view.width),
      y:limit((event.clientY-box.top)/box.height*view.height,view.height)};
  }
  function clicks(at) {
    const again = lastTap && Date.now()-lastTap.at < 450 && Math.hypot(at.x-lastTap.x,at.y-lastTap.y) < 12;
    lastTap = {...at,at:Date.now(),count:again ? lastTap.count%3+1 : 1};
    return lastTap.count;
  }
  function down(event) {
    if (press || !allowed()) return;
    const at = point(event);
    if (!at) return;
    event.preventDefault();
    ui.stage.setPointerCapture(event.pointerId);
    const touch = event.pointerType === 'touch';
    press = {id:event.pointerId,touch,at,lastX:event.clientX,lastY:event.clientY,scrolling:false,
      button:event.button === 2 ? 'right' : 'left',count:touch ? 1 : clicks(at)};
    // A finger scrolls, so its click is only sent when it lifts without moving.
    if (touch) return;
    send({type:'down',...at,button:press.button,count:press.count});
    ui.keys.focus({preventScroll:true});
  }
  function move(event) {
    if (!human()) return;
    const at = point(event);
    if (!at) return;
    if (press?.id === event.pointerId && press.touch) {
      const dx = event.clientX-press.lastX, dy = event.clientY-press.lastY;
      if (!press.scrolling && Math.hypot(dx,dy) < 8) return;
      press.scrolling = true;
      press.lastX = event.clientX;
      press.lastY = event.clientY;
      const scale = view.width/ui.image.getBoundingClientRect().width;
      return send({type:'wheel',...press.at,dx:-dx*scale,dy:-dy*scale});
    }
    if (event.pointerType === 'touch' || (!press && Date.now()-movedAt < 80)) return;
    movedAt = Date.now();
    send({type:'move',...at});
  }
  function up(event) {
    if (press?.id !== event.pointerId) return;
    const {touch,scrolling,at:start,button,count} = press;
    press = null;
    const at = point(event) || start;
    if (!touch) return send({type:'up',...at,button,count});
    if (scrolling || event.type === 'pointercancel') return;
    const taps = clicks(start);
    send({type:'down',...start,button:'left',count:taps});
    send({type:'up',...start,button:'left',count:taps});
  }
  function wheel(event) {
    if (!human()) return;
    event.preventDefault();
    const at = point(event);
    const unit = event.deltaMode === 1 ? 32 : event.deltaMode === 2 ? view.height : 1;
    if (at) send({type:'wheel',...at,dx:event.deltaX*unit,dy:event.deltaY*unit});
  }

  // A transparent text area receives the keyboard, so input methods and phone keyboards work.
  function resetKeys() {
    ui.keys.value = blank;
    ui.keys.setSelectionRange(1,1);
  }
  function key(event) {
    if (event.isComposing || !human()) return;
    const {key:name} = event;
    if (['Process','Unidentified','Dead','Control','Shift','Alt','Meta','AltGraph','CapsLock'].includes(name)) return;
    if (['F5','F11','F12'].includes(name)) return;
    const command = (event.ctrlKey || event.metaKey) && !event.altKey;
    if (command && name.toLowerCase() === 'v') return;
    if (name.length === 1 && !command) return;
    event.preventDefault();
    const parts = [];
    if (command) parts.push('Control');
    else if (event.altKey) parts.push('Alt');
    if (event.shiftKey) parts.push('Shift');
    send({type:'key',key:[...parts,name.length === 1 ? name.toUpperCase() : name].join('+')});
  }
  function typed(event) {
    if (event.isComposing) return;
    const {value} = ui.keys;
    if (!value) send({type:'key',key:'Backspace'});
    else {
      const text = value.startsWith(blank) ? value.slice(1) : value;
      for (const [index,part] of text.split('\n').entries()) {
        if (index) send({type:'key',key:'Enter'});
        if (part) send({type:'text',text:part});
      }
    }
    resetKeys();
  }

  document.addEventListener('DOMContentLoaded',()=>{
    const get = name => byId('browser-' + name);
    ui = {panel:byId('browser'),toggle:byId('browser-toggle'),auth:get('auth'),password:get('password'),confirm:get('confirm'),
      body:get('body'),ai:get('ai'),human:get('human'),tabs:get('tabs'),add:get('add'),drop:get('drop'),
      back:get('back'),forward:get('forward'),reload:get('reload'),address:get('address'),stage:get('stage'),image:get('image'),
      keys:get('keys'),keyboard:get('keyboard'),status:get('status'),dialog:get('dialog'),dialogText:get('dialog-text'),
      dialogInput:get('dialog-input'),accept:get('accept'),dismiss:get('dismiss')};
    ui.toggle.hidden = !secureAccess;
    ui.toggle.onclick = ()=>open ? close() : show(true);
    get('close').onclick = close;
    get('expand').onclick = ()=>get('expand').setAttribute('aria-pressed',String(ui.panel.classList.toggle('wide')));
    ui.auth.onsubmit = unlock;
    ui.ai.onclick = ()=>send({type:'control',value:'ai'});
    ui.human.onclick = ()=>send({type:'control',value:'human'});
    get('nav').onsubmit = event=>{
      event.preventDefault();
      send({type:'goto',url:ui.address.value});
      ui.address.blur();
    };
    for (const action of ['back','forward','reload']) ui[action].onclick = ()=>send({type:'history',action});
    ui.add.onclick = ()=>send({type:'tab',action:'new'});
    ui.drop.onclick = ()=>send({type:'tab',action:'close',id:ui.tabs.value});
    ui.tabs.onchange = ()=>send({type:'tab',action:'select',id:ui.tabs.value});
    ui.accept.onclick = ()=>send({type:'dialog',accept:true,text:ui.dialogInput.hidden ? undefined : ui.dialogInput.value});
    ui.dismiss.onclick = ()=>send({type:'dialog',accept:false});
    ui.keyboard.onclick = ()=>ui.keys.focus({preventScroll:true});
    ui.stage.addEventListener('pointerdown',down);
    ui.stage.addEventListener('pointermove',move);
    ui.stage.addEventListener('pointerup',up);
    ui.stage.addEventListener('pointercancel',up);
    ui.stage.addEventListener('contextmenu',event=>event.preventDefault());
    ui.stage.addEventListener('wheel',wheel,{passive:false});
    ui.keys.addEventListener('keydown',key);
    ui.keys.addEventListener('input',typed);
    ui.keys.addEventListener('compositionend',()=>setTimeout(()=>typed({isComposing:false})));
    ui.keys.addEventListener('focus',resetKeys);
  });
  return {lock() { if (ui) { remember(null); show(false); clear(); } }};
})();
