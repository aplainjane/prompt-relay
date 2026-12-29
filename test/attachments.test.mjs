import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCanvas } from '@napi-rs/canvas';
import { prepare, restore, remember } from '../desktop/files/attachments.mjs';

const note = { name:'笔记.md', data:Buffer.from('line one\n中文').toString('base64') };
const image = { name:'photo.png', data:createCanvas(10,10).toBuffer('image/png').toString('base64') };

test('images and extracted text round trip and can be forwarded to another client', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-files-'));
  t.after(() => rmSync(dir, { recursive:true }));
  const first = await prepare('Please read', [image,note]);
  assert.deepEqual(first.images, [{ type:'image/png',data:image.data }]);
  assert.match(first.text, /中文/);
  remember('codex','session',first,dir);
  const history = () => [{ role:'user', text:first.text }];
  assert.equal(restore('claude','session',history(),dir)[0].files, undefined);
  assert.equal(restore('codex','different',history(),dir)[0].files, undefined);
  const [row] = restore('codex','session',history(),dir);
  assert.equal(row.text,'Please read');
  const next = await prepare(row.text,row.files);
  assert.deepEqual(next.images,first.images);
  assert.deepEqual(next.originals,first.originals);
  assert.notEqual(next.key,first.key);
});

test('reject malformed data, paths, binary text and excessive attachment counts', async () => {
  for (const data of [{ ...note, name:'../test' }, { ...note, data:'!' }, { ...note, data:'AA==' }]) {
    await assert.rejects(prepare('test', [data]));
  }
  await assert.rejects(prepare('test', Array(6).fill(note)));
  assert.deepEqual(await prepare('hello'), { text:'hello', images:[] });
});
