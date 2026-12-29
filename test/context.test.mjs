import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,appendFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {agyUsage,claudeUsage,codexHistoryUsage,codexUsage,windowUsage} from '../desktop/clients/context.mjs';

test('Codex uses the latest context, even when cumulative usage is much larger',async t=>{
  assert.deepEqual(codexUsage({last:{totalTokens:81},total:{totalTokens:900},modelContextWindow:100}),{used:81,limit:100});
  const root=mkdtempSync(join(tmpdir(),'relay-context-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const thread={path:join(root,'rollout-date-test.jsonl'),id:'test'};
  const row=total_tokens=>JSON.stringify({type:'event_msg',payload:{type:'token_count',info:{
    last_token_usage:{total_tokens},model_context_window:100,total_token_usage:{total_tokens:900}}}})+'\n';
  writeFileSync(thread.path,'x'.repeat(1200000)+'\n'+row(93)+'{"type":"compacted"}\n'+row(12)+'{"type":"token_count"');
  assert.deepEqual(await codexHistoryUsage(thread),{used:12,limit:100});
  assert.equal(await codexHistoryUsage({...thread,id:'another'}),undefined);
  appendFileSync(thread.path,'\n{"type":"compacted"}\n');
  assert.equal(await codexHistoryUsage(thread),undefined);
});

test('per-message estimates include cached input, exclude nested billing totals and keep unknown limits unknown',()=>{
  assert.deepEqual(claudeUsage({input_tokens:20,cache_read_input_tokens:100,cache_creation_input_tokens:30,
    output_tokens:10,cache_creation:{ephemeral_5m_input_tokens:30}},200),{used:160,limit:200,estimated:true});
  assert.deepEqual(agyUsage({input_tokens:12,cache_read_tokens:40,output_tokens:8,thinking_tokens:3}),
    {used:60,estimated:true});
  assert.deepEqual(windowUsage(0,100),{used:0,limit:100});
  assert.deepEqual(windowUsage(1,null),{used:1});
  assert.equal(claudeUsage({input_tokens:-1}),undefined);
  assert.equal(agyUsage({total_tokens:100}),undefined);
  assert.equal(codexUsage({total:{totalTokens:10}}),undefined);
});
