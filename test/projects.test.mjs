import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { catalog, selectDirectory } from '../desktop/projects.mjs';

test('guest projects are case-sensitive; a missing mount remains history only', async () => {
  const guestProjects = [
    { cwd: '/f/work/A', default: true }, { cwd: '/f/work/a' }, { cwd: '/d/work/A' },
  ];
  const { projects, sessions } = catalog('claude', [
    { cwd: '/f/work/A', readOnly: true, note: 'Desktop' }, { cwd: '/f/unmounted' },
  ], guestProjects);
  assert.equal(projects.length, 3);
  assert.equal(new Set(projects.map(p => p.id)).size, 3);
  assert.equal(new Set(projects.map(p => p.label)).size, 3);
  assert.equal(selectDirectory('claude', projects), '/f/work/A');
  assert.equal(selectDirectory('claude', projects, sessions[0].projectId), '/f/work/A');
  assert.equal(sessions[0].readOnly, true);
  assert.equal(sessions[0].note, 'Desktop');
  assert.equal(sessions[1].projectPath, '/f/unmounted');
  assert.throws(() => selectDirectory('claude', projects, sessions[1].projectId));
  assert.throws(() => selectDirectory('claude', projects, '/f/work/A'));
});

test('Windows project IDs are scoped to each client and ignore path case',
  { skip: process.platform !== 'win32' }, t => {
    // A checkout under AppData is intentionally not an eligible project.
    const cwd = mkdtempSync(join(homedir(), 'RelayTest-'));
    t.after(() => rmdirSync(cwd));
    const rows = [{ cwd }, { cwd: cwd.toLowerCase() }];
    const codex = catalog('codex', rows);
    const agy = catalog('antigravity', rows);
    const id = codex.sessions[0].projectId;
    assert.equal(id, codex.sessions[1].projectId);
    assert.equal(selectDirectory('codex', codex.projects, id).toLowerCase(), cwd.toLowerCase());
    assert.throws(() => selectDirectory('antigravity', agy.projects, id));
  });
