import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { win32 } from 'node:path';
import { claudeTools, isCliEntry, resolveTurn, sharedDirectory } from '../desktop/clients/claude.mjs';

const cwd = '/d/work/alpha';
const host = 'D:\\work\\alpha';
const cli = { id: randomUUID(), cwd, readOnly: false };
const state = { sessions: [cli], loggedIn: true, hosts: new Map([[cwd, host]]) };

test('unlinked history only accepts Claude CLI and print-mode sessions', () => {
  for (const value of ['cli', 'sdk-cli']) assert.equal(isCliEntry(value), true);
  for (const value of ['claude-desktop', 'ide', undefined, '']) assert.equal(isCliEntry(value), false);
  assert.throws(() => resolveTurn(state, 'local_' + randomUUID(), cwd));
  assert.throws(() => resolveTurn(state, randomUUID(), cwd));
});

test('Desktop sends use the resolved Claude UUID without a fork or a new session', () => {
  const id = randomUUID();
  const row = { id, title: 'Desktop', cwd, readOnly: false };
  const inventory = { ...state, sessions: [row] };
  assert.deepEqual(resolveTurn(inventory, id), { host, expected: id, options: ['--resume', id] });
  row.readOnly = true;
  row.note = 'busy';
  assert.throws(() => resolveTurn(inventory, id), /busy/);
  row.id = 'local_' + randomUUID();
  row.readOnly = false;
  assert.throws(() => resolveTurn(inventory, row.id));
});

test('CLI resume retains the original folder and ID, and requires a current mount', () => {
  const resume = resolveTurn(state, cli.id, '/d/other');
  assert.deepEqual(resume, { host, expected: cli.id, options: ['--resume', cli.id] });
  const fresh = resolveTurn(state, null, cwd);
  assert.deepEqual(fresh.options, ['--session-id', fresh.expected]);
  assert.throws(() => resolveTurn({ ...state, hosts: new Map() }, cli.id, cwd));
  assert.throws(() => resolveTurn({ ...state, loggedIn: false }, null, cwd));
  assert.throws(() => resolveTurn({ ...state, sessions: [{ ...cli, readOnly: true }] }, cli.id, cwd));
});

test('unregistered, ambiguous and escaping paths cannot be shared by a prompt', () => {
  for (const dir of ['/d/work/alpha/../beta', '/d/work/alpha2', '/d/work/alpha/.. ', '/d/work/alpha/\\beta',
    '/d/work/alpha/with:stream', '/home/guest', '//example/share']) {
    assert.equal(sharedDirectory(dir, [host]), undefined);
  }
  if (process.platform === 'win32') {
    const here = process.cwd();
    const guest = '/' + here[0].toLowerCase() + here.slice(2).replaceAll('\\', '/');
    assert.equal(sharedDirectory(guest, []), undefined);
    assert.equal(sharedDirectory(guest, [here + '-other']), undefined);
    assert.equal(win32.relative(here, sharedDirectory(guest, [here])), '');
  }
});

test('only full mode enables native Claude tools and the configured MCP servers',()=>{
  const full=claudeTools('full');
  assert.equal(full.includes('--allowedTools'),false);
  assert.equal(full[full.indexOf('--tools')+1],'default');
  assert.equal(full[full.indexOf('--permission-mode')+1],'bypassPermissions');
  assert.equal(full.includes('--disable-slash-commands'),false);
  const read=claudeTools('read',true);
  assert.equal(read[read.indexOf('--tools')+1],'');
  assert.equal(read.includes('bypassPermissions'),false);
  assert.equal(read.includes('--strict-mcp-config'),true);
  assert.equal(full.includes('--safe-mode'),false);
  assert.equal(full.includes('--strict-mcp-config'),false);
  assert.equal(claudeTools('read').includes('--strict-mcp-config'),true);
  assert.equal(claudeTools().includes('mcp__computer'),false);
});
