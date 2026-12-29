import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {slash,codexCommands,claudeCommands,agySkills} from '../desktop/clients/commands.mjs';
import {agyTools,permissionOutcome} from '../desktop/clients/antigravity.mjs';

test('slash commands preserve arguments and ignore paths and inline text',()=>{
  assert.deepEqual(slash('/plan 中文\nsecond'),{name:'plan',args:'中文\nsecond'});
  assert.equal(slash('/plugin:action').name,'plugin:action');
  for (const text of ['use /plan','/tmp/path','https://example.org/', ' //review']) assert.deepEqual(slash(text),{});
});

test('client catalogs omit disabled skills, duplicates, paths and unsupported builtins',()=>{
  const skill={name:'custom',enabled:true,description:'demo',path:'hidden'};
  const rows=codexCommands([skill,skill,{...skill,name:'disabled',enabled:false},{...skill,name:'review'}]);
  assert.deepEqual(rows.map(c=>c.name),['plan','review','compact','custom']);
  assert.equal(rows.at(-1).path,undefined);
  const builtins=[{name:'context',builtin:true},{name:'config',builtin:true}];
  const result=claudeCommands(builtins,[...builtins,{name:'project:verify',description:'check'},{name:'../bad'}]);
  assert.deepEqual(result.map(c=>c.name),['context','project:verify']);
  assert.equal(result[1].full,true);
});

test('Antigravity rescans per project and includes only skill metadata',async t=>{
  const dir=realpathSync.native(mkdtempSync(join(tmpdir(),'relay-catalog-')));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const cwd=join(dir,'project'),home=join(dir,'home');
  const add=(base,name,option='')=>{
    const folder=join(base,'skills',name);
    mkdirSync(folder,{recursive:true});
    writeFileSync(join(folder,'SKILL.md'),'---\nname: '+name+'\ndescription: >-\n  Example\n'+option+'---\nbody');
  };
  add(join(home,'.gemini','config'),'global');
  add(join(cwd,'.agents'),'private-helper','user-invocable: false\n');
  assert.deepEqual((await agySkills(cwd,home)).map(c=>c.name),['global']);
  add(join(cwd,'.agents'),'demo');
  assert.deepEqual((await agySkills(cwd,home))[0],{name:'demo',description:'Example',skill:true,full:true});
  assert.deepEqual((await agySkills(dir,home)).map(c=>c.name),['global']);
});

test('Antigravity full access follows the signed turn on both transports without permanent permissions',()=>{
  for (const acp of [false,true]) {
    const full=agyTools('full',acp);
    assert(full.includes('--dangerously-skip-permissions'));
    assert.equal(full.includes('acp'),acp);
    assert(!full.includes('--settings'));
    for (const mode of [undefined,'read','unknown']) {
      const safe=agyTools(mode,acp);
      assert(!safe.includes('--dangerously-skip-permissions'));
      assert(JSON.parse(safe[safe.indexOf('--settings')+1]).permissions.deny.includes('command(*)'));
    }
  }
  const choices=[{kind:'allow_always',optionId:'save'},{kind:'allow_once',optionId:'now'}];
  assert.deepEqual(permissionOutcome('full',choices),{outcome:'selected',optionId:'now'});
  assert.deepEqual(permissionOutcome('read',choices),{outcome:'cancelled'});
  assert.deepEqual(permissionOutcome('full',choices.slice(0,1)),{outcome:'cancelled'});
});
