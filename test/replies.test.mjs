import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, linkSync, mkdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { codexOutputs, replyFiles } from '../desktop/clients/replies.mjs';
import { prepare } from '../desktop/files/attachments.mjs';

const png = createCanvas(2,2).toBuffer('image/png').toString('base64');
const data = Buffer.from('hello').toString('base64');

test('assistant content from Codex, Claude and ACP becomes forwardable files', async () => {
  const image = {type:'imageGeneration', result:png};
  const files = codexOutputs(null,'',[image]);
  assert.equal(files[0].type,'image/png');
  assert.deepEqual(codexOutputs(null,'',[image],2),[]);
  replyFiles([
    {type:'image',source:{type:'base64',data:png}},
    {type:'document',title:'sample.md',source:{type:'base64',data}},
    {type:'resource',resource:{uri:'file:///etc/passwd',blob:Buffer.from('other').toString('base64')}},
  ],files);
  assert.deepEqual(files.map(f=>f.name),['output-1.png','sample.md','output-3.bin']);
  const next = await prepare('look',files);
  assert.match(next.text,/hello/);
  assert.equal(next.images[0].data,png);
});

test('never load arbitrary resources, invalid images, tool arguments or malformed base64', () => {
  assert.deepEqual(replyFiles([
    {type:'resource_link',uri:'file:///etc/passwd'},
    {type:'image',url:'https://example.org/'},
    {type:'image',data},
    {type:'tool_result',data},
    {type:'file',data:'bad base64'},
    {type:'resource',resource:{uri:'https://example.org/'}},
  ]),[]);
  assert.equal(replyFiles([{type:'file',name:'../test',data}])[0].name,'output-1.bin');
});

test('Codex sends only explicit, new project outputs from a successful operation', {skip:process.platform !== 'win32'}, t => {
  const dir = mkdtempSync(join(process.cwd(),'relay-output-test-'));
  t.after(()=>rmSync(dir,{recursive:true}));
  const root = join(dir,'project');
  mkdirSync(root);
  const start = Date.now()-100;
  const path = join(root,'输出 1.md');
  writeFileSync(path,'hello');
  writeFileSync(join(root,'secret.md'),'private');
  writeFileSync(join(dir,'escape.md'),'private');
  symlinkSync(dir,join(root,'junction'),'junction');
  const item = {type:'commandExecution',startedAtMs:start,completedAtMs:Date.now()+100,exitCode:0,status:'completed'};
  const link = '[报告](/'+encodeURI(path.replaceAll('\\','/'))+')';
  assert.deepEqual(codexOutputs(root,link,[item]).map(f=>f.data),[data]);
  assert.deepEqual(codexOutputs(root,'[报告](输出%201.md)',[item]).map(f=>f.data),[data]);
  assert.deepEqual(codexOutputs(root,link,[{...item,type:'fileChange',changes:[{kind:{type:'add'},path}]}]).map(f=>f.data),[data]);
  for (const bad of [[],[{...item,exitCode:1}],[{...item,startedAtMs:start+150}],[{...item,status:'failed'}]]) {
    assert.deepEqual(codexOutputs(root,link,bad),[]);
  }
  assert.deepEqual(codexOutputs(root,link,[item],2),[]);
  assert.deepEqual(codexOutputs(root,'[a](../escape.md) [b](junction/escape.md) [c](secret.md) ['+
    'e](https://example.org/out.md) '+String.fromCharCode(96)+link+String.fromCharCode(96),[item]),[]);
  linkSync(path,join(root,'second.md'));
  assert.deepEqual(codexOutputs(root,link,[item]),[]);
});
