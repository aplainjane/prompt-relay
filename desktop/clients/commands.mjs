import {open,readdir,realpath} from 'node:fs/promises';
import {join,resolve,relative} from 'node:path';

// Display headless operations separately from shortcuts handled by the browser.
const claudeNames=new Map([
  ['context','查看当前上下文占用'],['compact','压缩上下文，可指定保留重点'],
  ['code-review','审查代码变更'],['simplify','检查并简化近期改动'],
  ['security-review','检查待提交变更的安全问题'],['verify','验证当前改动'],
  ['debug','排查问题'],['recap','回顾最近的工作'],['claude-api','使用 Claude API 开发'],
  ['dataviz','制作数据可视化'],['init','分析项目并准备 CLAUDE.md'],
]);
export function slash(text) {
  const match=/^\/([\w:-]+)(?=\s|$)/.exec(text);
  return match ? {name:match[1],args:text.slice(match[0].length).trimStart()} : {};
}
export function claudeCommands(rows,custom=[]) {
  const names=new Set((rows || []).filter(c=>c.builtin===true).map(c=>c.name));
  const result=Array.from(claudeNames,([name,description])=>({name,description})).filter(c=>names.has(c.name));
  for (const {name,description,builtin} of custom) {
    if (!builtin && typeof name==='string' && /^[a-zA-Z0-9][\w:-]{0,99}$/.test(name) && !names.has(name)) {
      result.push({name,description,skill:true,full:true});
      names.add(name);
    }
  }
  return result;
}
export function codexCommands(skills) {
  const commands=[
    {name:'plan',description:'进入计划模式，先制定方案'},
    {name:'review',description:'审查未提交改动，或指定审查要求'},
    {name:'compact',description:'压缩当前会话的上下文'},
  ];
  const names=new Set(commands.map(c=>c.name));
  for (const skill of skills) {
    const {name}=skill;
    if (!skill.enabled || typeof name!=='string' || !/^[\w-]{1,100}$/.test(name) || names.has(name)) continue;
    commands.push({name,skill:true,description:skill.interface?.shortDescription || skill.description || 'Codex Skill'});
    names.add(name);
  }
  return commands;
}

// The print CLI has no command-list RPC. Inspect only metadata in its documented
// skill roots. Never resolve a project symlink or transfer the skill body.
export async function agySkills(cwd,home) {
  const roots=['.agents','.agent','_agents','_agent'].map(dir=>join(cwd,dir,'skills'));
  roots.push(join(home,'.gemini','config','skills'));
  const builtin=join(home,'.gemini','antigravity-cli','builtin','skills');
  const rows=[];
  const used=new Set(['plan','config','credentials','permissions','logout','exit','quit','schedule','swarm',
    'settings','hooks','remote-control','rewind','undo','clear','new','model','mcp','plugin','plugins','rename']);
  for (const root of [...roots,builtin]) {
    const canonical=await realpath(root).catch(()=>null);
    if (!canonical || relative(resolve(root),canonical)) continue;
    for (const entry of await readdir(root,{withFileTypes:true}).catch(()=>[])) {
      if (!entry.isDirectory() || rows.length>=400) continue;
      const path=join(root,entry.name,'SKILL.md');
      let fd;
      try {
        if (relative(path,await realpath(path))) continue;
        fd=await open(path,'r');
        const info=await fd.stat();
        if (!info.isFile() || info.nlink!==1) continue;
        const {buffer,bytesRead}=await fd.read(Buffer.alloc(8192),0,8192,0);
        const header=/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(buffer.toString('utf8',0,bytesRead))?.[1];
        if (!header || /^user-invocable:[ \t]*false/im.test(header)) continue;
        const name=/^name:[ \t]*["']?([\w-]{1,100})["']?[ \t]*\r?$/m.exec(header)?.[1];
        if (!name || used.has(name)) continue;
        // Internal bundled helpers are not necessarily mounted as slash commands.
        if (root===builtin && !['antigravity-guide','agy-customizations','grill-me'].includes(name)) continue;
        const description=/^description:[ \t]*(?:[|>][-+]?\r?\n[ \t]+)?([^\r\n]+)/m.exec(header)?.[1];
        rows.push({name,description:description || 'Antigravity Skill',skill:true,full:root!==builtin});
        used.add(name);
      } catch { /* Optional or concurrently updated skill. */ }
      finally { await fd?.close(); }
    }
  }
  return rows;
}
