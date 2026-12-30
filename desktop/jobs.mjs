import {mkdirSync,readdirSync,readFileSync,unlinkSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';

// Jobs live on the workstation. Only completed, display-ready text and steps
// survive a connector restart. Attachments stay in the native history cache.
export function jobStore(directory) {
  const jobs = new Map();
  const summary = j => ({job:j.job,app:j.app,id:j.id,thread:j.thread,projectId:j.projectId,
    model:j.model,effort:j.effort,context:j.context,
    access:j.access,steerable:Boolean(j.receive && !j.ctrl.signal.aborted && j.state==='running'),
    title:j.text.slice(0,60),seen:Boolean(j.seen),started:j.started,state:j.state,version:j.version,stage:j.steps.at(-1)});
  function prune() {
    let size = 0, count = 0;
    for (const j of [...jobs.values()].reverse()) {
      if (j.state === 'running') continue;
      size += j.size;
      if (++count > 24 || size > 64*1024*1024 || Date.now()-j.finished > 86400000) {
        jobs.delete(j.job);
        if (directory) try { unlinkSync(join(directory,j.job+'.json')); } catch {}
      }
    }
  }
  if (directory) {
    try {
      mkdirSync(directory,{recursive:true,mode:0o700});
      const restored=[];
      for (const file of readdirSync(directory)) {
        if (!/^[0-9a-f]{32}\.json$/.test(file)) continue;
        try {
          const bytes=readFileSync(join(directory,file));
          const data=JSON.parse(bytes);
          if (data.job+'.json'===file && data.state==='done' && data.owner && data.thread && data.result?.id===data.thread) {
            restored.push({...data,ctrl:new AbortController(),size:bytes.length});
          }
        } catch {}
      }
      for (const j of restored.sort((a,b)=>a.started-b.started)) jobs.set(j.job,j);
      prune();
    } catch { console.warn('最近任务缓存不可用。'); }
  }
  function save(j,flag='wx') {
    if (!directory || j.state!=='done') return;
    const data={...summary(j),owner:j.owner,finished:j.finished,text:j.text,steps:j.steps,supplements:j.supplements,
      result:{id:j.thread,text:j.result.text},partial:''};
    try { writeFileSync(join(directory,j.job+'.json'),JSON.stringify(data),{flag,mode:0o600}); }
    catch { console.warn('无法保存最近任务。'); }
  }
  function annotate({owner,app,id},messages) {
    let end=messages.length;
    for (const j of [...jobs.values()].reverse()) {
      if (j.owner!==owner || j.app!==app || j.state!=='done' || j.thread!==id || !j.result.text) continue;
      for (let i=end-1;i>=0;i--) {
        const row=messages[i];
        if (row.role==='assistant' && row.text.trim()===j.result.text.trim()) {
          if (!row.steps?.length || row.steps.length<j.steps.length) row.steps=j.steps;
          end=i;
          break;
        }
      }
    }
    return messages;
  }
  // Every page and device leaves out a finished task once one of them has shown its result.
  function see({owner,app,id}) {
    for (const j of jobs.values()) {
      if (j.owner!==owner || j.app!==app || j.state==='running' || j.seen || (j.thread || j.id)!==id) continue;
      j.seen=true;
      save(j,'w');
    }
  }
  function running(app,id) {
    return Boolean(id) && [...jobs.values()].some(j=>j.state==='running' && j.app===app && (j.id===id || j.thread===id));
  }
  function start(msg, run) {
    const {job,app,id,projectId,text,files,owner} = msg;
    if (typeof job!=='string' || !/^[0-9a-f]{32}$/.test(job) || !owner) throw new Error('任务编号无效。');
    if (jobs.has(job)) throw new Error('任务已提交，请刷新进度。');
    const active = [...jobs.values()].filter(j=>j.state==='running');
    if (active.length >= 8) throw new Error('已有 8 个任务运行中，请稍后再试。');
    if (running(app,id)) throw new Error('这条会话正在运行。');
    const ctrl = new AbortController();
    const j = {job,app,id,owner,projectId,text,files,ctrl,model:msg.model,effort:msg.effort,started:Date.now(),state:'running',version:0,
      access:msg.access ?? 'read',supplements:[],partial:'',steps:['正在连接客户端']};
    jobs.set(job,j);
    const update = {
      delta(value) { j.partial=(j.partial+value).slice(-250000); j.version++; },
      stage(label) {
        if (!label || label===j.steps.at(-1)) return;
        j.steps.push(label.slice(0,150));
        if (j.steps.length>40) j.steps.shift();
        j.version++;
      },
      thread(value) { j.thread=value; j.version++; },
      context(value) {
        if (!value) return;
        j.context=value;
        j.version++;
      },
      steer(receive) { j.receive=receive; j.version++; },
    };
    const timer=setTimeout(()=>ctrl.abort('timeout'), 2*3600000);
    Promise.resolve().then(()=>run(update,ctrl.signal)).then(result=>{
      j.result=result;
      j.thread=result.id;
      j.partial='';
      j.state='done';
    }).catch(e=>{
      j.state=ctrl.signal.aborted ? 'stopped':'failed';
      j.error=ctrl.signal.aborted ? (ctrl.signal.reason==='timeout'?'任务超时':'任务已停止') : e.message;
      j.code=e.code;
    }).finally(()=>{
      clearTimeout(timer);
      j.receive=null;
      j.version++;
      j.finished=Date.now();
      j.size=Buffer.byteLength(JSON.stringify([j.files,j.result,j.partial,j.text,j.supplements]));
      save(j);
      prune();
    });
    return summary(j);
  }
  async function steer({owner,job,app,access,text}, visibleText=text) {
    const j=jobs.get(job);
    if (!j || !owner || owner!==j.owner || app!==j.app || access!==j.access ||
        j.state!=='running' || j.ctrl.signal.aborted || !j.receive) {
      throw new Error('任务已结束或权限不匹配，未补发。');
    }
    if (typeof text!=='string' || !text.trim() || text.length>32000) throw new Error('补发内容无效。');
    if (j.delivering) throw new Error('正在确认上一条补充消息，请稍后再试。');
    if (j.supplements.reduce((n,s)=>n+s.length,0)+text.length>250000) throw new Error('本次任务补发内容过长。');
    j.delivering=true;
    try {
      await j.receive(text);
      j.supplements.push(visibleText);
      j.version++;
      return {ok:true};
    } finally { j.delivering=false; }
  }
  function query({action,owner,job,version,includeInput}) {
    prune();
    if (action==='jobs') return {jobs:[...jobs.values()].filter(j=>j.owner===owner).map(summary)};
    const j=jobs.get(job);
    if (!j || !owner || owner!==j.owner) throw new Error('任务记录已过期，请查看会话历史。');
    if (action==='stop') {
      if (j.state==='running') j.ctrl.abort();
      return {ok:true};
    }
    if (j.state!=='running' && !j.seen) {
      j.seen=true;
      save(j,'w');
      see({owner,app:j.app,id:j.thread || j.id});
    }
    if (version===j.version && !includeInput) return {unchanged:true};
    return {...summary(j),partial:j.partial,steps:j.steps,supplements:j.supplements,result:j.result,error:j.error,code:j.code,
      ...(includeInput && {input:{text:j.text,files:j.files}})};
  }
  return {start,query,steer,prune,running,annotate,see};
}
