// Jobs live on the workstation, independent of HTTP, SSH and the selected tab.
export function jobStore() {
  const jobs = new Map();
  const summary = j => ({job:j.job,app:j.app,id:j.id,thread:j.thread,projectId:j.projectId,
    title:j.text.slice(0,60),started:j.started,state:j.state,version:j.version,stage:j.steps.at(-1)});
  function prune() {
    let size = 0, count = 0;
    for (const j of [...jobs.values()].reverse()) {
      if (j.state === 'running') continue;
      size += j.size;
      if (++count > 24 || size > 64*1024*1024 || Date.now()-j.finished > 3600000) jobs.delete(j.job);
    }
  }
  function start(msg, run) {
    const {job,app,id,projectId,text,files,owner} = msg;
    if (typeof job!=='string' || !/^[0-9a-f]{32}$/.test(job) || !owner) throw new Error('任务编号无效。');
    if (jobs.has(job)) throw new Error('任务已提交，请刷新进度。');
    const active = [...jobs.values()].filter(j=>j.state==='running');
    if (active.length >= 8) throw new Error('已有 8 个任务运行中，请稍后再试。');
    if (id && active.some(j=>j.app===app && (j.id===id || j.thread===id))) throw new Error('这条会话正在运行。');
    const ctrl = new AbortController();
    const j = {job,app,id,owner,projectId,text,files,ctrl,started:Date.now(),state:'running',version:0,
      partial:'',steps:['正在连接客户端']};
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
      j.version++;
      j.finished=Date.now();
      j.size=Buffer.byteLength(JSON.stringify([j.files,j.result,j.partial,j.text]));
      prune();
    });
    return summary(j);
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
    if (version===j.version && j.state==='running' && !includeInput) return {unchanged:true};
    return {...summary(j),partial:j.partial,steps:j.steps,result:j.result,error:j.error,code:j.code,
      ...(includeInput && {input:{text:j.text,files:j.files}})};
  }
  return {start,query,prune};
}
