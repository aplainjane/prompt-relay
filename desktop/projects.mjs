import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';

function projectKey(app, path) {
  const normalized = app === 'claude' ? posix.normalize(path) : win32.resolve(path).toLowerCase();
  return createHash('sha256').update(app + '\0' + normalized).digest('hex').slice(0, 24);
}

function localDirectory(path) {
  if (typeof path !== 'string' || !/^[a-z]:[\\/]/i.test(path)) return;
  const dir = win32.resolve(path);
  if (dir === win32.parse(dir).root || dir.toLowerCase() === homedir().toLowerCase() ||
      /^[a-z]:\\(?:windows|program files(?: \(x86\))?|programdata|users|system volume information)$/i.test(dir) ||
      /\\(?:\.ssh|\.aws|\.gnupg|appdata|windows|program files(?: \(x86\))?|programdata)(?:\\|$)/i.test(dir)) return;
  try {
    // Do not promote a junction to a new project when its target changes.
    if (realpathSync.native(dir).toLowerCase() === dir.toLowerCase() && statSync(dir).isDirectory()) return dir;
  } catch { /* Stale workspace. */ }
}

function savedRoots() {
  try {
    const home = process.env.CODEX_HOME || win32.join(homedir(), '.codex');
    const state = JSON.parse(readFileSync(win32.join(home, '.codex-global-state.json'), 'utf8'));
    const roots = Object.values(state['local-projects'] || {}).flatMap(p => p?.rootPaths || []);
    for (const [key, value] of Object.entries(state)) {
      if (/(^|:)electron-saved-workspace-roots(:|$)/.test(key) && Array.isArray(value)) roots.push(...value);
    }
    return roots;
  } catch {
    return [];
  }
}

function windowsProjects(rows) {
  const workspace = localDirectory(process.env.RELAY_WORKSPACE);
  const paths = new Set([workspace, ...(process.env.RELAY_PROJECTS || '').split(';').map(v => v.trim()),
    ...savedRoots(), ...rows.map(row => row.cwd)]);
  if (workspace) {
    const folder = localDirectory(win32.join(workspace, 'projects'));
    if (folder) {
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        if (entry.isDirectory() && !entry.name.startsWith('.')) paths.add(win32.join(folder, entry.name));
      }
    }
  }
  return [...paths].map(localDirectory).filter(Boolean).map(cwd => ({ cwd, default: cwd === workspace }));
}

export async function catalog(app, client, rows) {
  const paths = app === 'claude' ? await client.projects() : windowsProjects(rows);
  const basename = app === 'claude' ? posix.basename : win32.basename;
  const byId = new Map();
  for (const item of paths) {
    const id = projectKey(app, item.cwd);
    if (byId.has(id)) continue;
    byId.set(id, { id, label: item.label || basename(item.cwd), path: item.cwd, default: Boolean(item.default) });
  }
  const projects = [...byId.values()];
  const labels = new Set();
  const duplicate = new Set();
  for (const p of projects) {
    if (labels.has(p.label)) duplicate.add(p.label);
    labels.add(p.label);
  }
  for (const p of projects) if (duplicate.has(p.label)) p.label = p.path;
  projects.sort((a, b) => Number(b.default) - Number(a.default) || a.label.localeCompare(b.label, 'zh'));
  const sessions = rows.map(({ id, title, updatedAt, cwd, readOnly, note }) => {
    const summary = { id, title, updatedAt, readOnly, note };
    if (!cwd) return { ...summary, projectLabel: '目录未知' };
    const projectId = projectKey(app, cwd);
    const project = byId.get(projectId);
    return { ...summary, projectId, projectPath: cwd,
      projectLabel: project?.label || basename(cwd) + '（不可选）' };
  });
  return { sessions, projects };
}

export function selectDirectory(app, projects, projectId) {
  const item = projects.find(p => projectId ? p.id === projectId : p.default);
  if (!item || (app !== 'claude' && !localDirectory(item.path))) {
    throw new Error('工作目录已失效，请刷新并重新选择项目。');
  }
  return item.path;
}
