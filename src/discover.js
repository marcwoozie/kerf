import path from 'node:path';
import { claudeHome, homeDir, managedMemoryPath, projectSlug, tildify, expandTilde } from './paths.js';
import { readText, listDir, walk, realpath, shortId, exists } from './fsutil.js';
import { splitFrontmatter } from './frontmatter.js';

// Claude Code がセッション開始時にコンテキストへ入れるもの（と、必要時に読むもの）を列挙する。
//   load: 'startup'      … 起動時に読み込まれる
//         'conditional'  … paths 指定付きルールなど、条件が合ったときだけ
//         'lazy'         … サブディレクトリの CLAUDE.md など、触れたときだけ
//         'off'          … disable-model-invocation などで説明文が載らない

const AUTO_MEMORY_LINE_LIMIT = 200;
const IMPORT_MAX_DEPTH = 5;

export async function discover(projectDir, { includeLazy = true } = {}) {
  projectDir = await realpath(projectDir);
  const ctx = { projectDir, items: [], seen: new Set() };

  await discoverMemory(ctx);
  if (includeLazy) await discoverNestedMemory(ctx);
  await discoverAutoMemory(ctx);
  const plugins = await enabledPlugins(projectDir);
  await discoverSkills(ctx, plugins);

  return {
    project: { dir: projectDir, display: tildify(projectDir), slug: projectSlug(projectDir) },
    plugins,
    items: ctx.items,
  };
}

function addItem(ctx, item) {
  item.id = shortId(item.kind, item.path, item.name || '');
  item.display = tildify(item.path);
  item.chars = item.contextText.length;
  item.lines = item.text ? item.text.split('\n').length : 0;
  ctx.items.push(item);
  return item;
}

// ---- CLAUDE.md / rules / imports ----------------------------------------

async function addMemoryFile(ctx, p, props, depth = 0) {
  const real = await realpath(p);
  if (ctx.seen.has(real)) return null;
  const text = await readText(p);
  if (text === null) return null;
  ctx.seen.add(real);
  const item = addItem(ctx, { kind: 'memory', group: 'memory', path: real, text, contextText: text, ...props });
  if (depth < IMPORT_MAX_DEPTH) {
    for (const imp of findImports(text)) {
      const target = path.resolve(path.dirname(real), expandTilde(imp));
      if (!(await exists(target))) continue;
      await addMemoryFile(
        ctx,
        target,
        { kind: 'import', scope: props.scope, load: props.load, parentId: item.id, readOnly: props.readOnly },
        depth + 1,
      );
    }
  }
  return item;
}

// "@path/to/file" 形式のインポート。コードブロックとインラインコード内は無視する
export function findImports(text) {
  const out = [];
  let inFence = false;
  for (const line of text.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const stripped = line.replace(/`[^`]*`/g, '');
    for (const m of stripped.matchAll(/(?:^|\s)@((?:~\/|\.{1,2}\/|\/)?[A-Za-z0-9._\-/]+)/g)) {
      const p = m[1].replace(/[.,;:)]+$/, '');
      if (p.includes('/') || /\.[a-z]+$/i.test(p)) out.push(p);
    }
  }
  return out;
}

function ancestors(dir) {
  const out = [];
  let d = dir;
  for (;;) {
    out.unshift(d);
    const parent = path.dirname(d);
    if (parent === d) break;
    d = parent;
  }
  // ファイルシステムのルート自体は対象外
  return out.slice(1);
}

async function discoverMemory(ctx) {
  const home = homeDir();
  const ch = claudeHome();
  await addMemoryFile(ctx, managedMemoryPath(), { scope: 'managed', load: 'startup', readOnly: true });
  await addMemoryFile(ctx, path.join(ch, 'CLAUDE.md'), { scope: 'user', load: 'startup' });
  await addRules(ctx, path.join(ch, 'rules'), 'user');

  for (const dir of ancestors(ctx.projectDir)) {
    const scope = dir === ctx.projectDir ? 'project' : dir === home ? 'user' : 'parent';
    await addMemoryFile(ctx, path.join(dir, 'CLAUDE.md'), { scope, load: 'startup' });
    await addMemoryFile(ctx, path.join(dir, '.claude', 'CLAUDE.md'), { scope, load: 'startup' });
    await addMemoryFile(ctx, path.join(dir, 'CLAUDE.local.md'), { scope: 'local', load: 'startup' });
  }
  await addRules(ctx, path.join(ctx.projectDir, '.claude', 'rules'), 'project');
}

async function addRules(ctx, dir, scope) {
  const files = await walk(dir, { match: (n) => n.endsWith('.md'), skipHidden: true });
  for (const f of files.sort()) {
    const text = await readText(f);
    if (text === null) continue;
    const { data } = splitFrontmatter(text);
    const conditional = data.paths && (Array.isArray(data.paths) ? data.paths.length : String(data.paths).trim());
    const item = await addMemoryFile(ctx, f, { scope, load: conditional ? 'conditional' : 'startup' });
    if (item) {
      item.kind = 'rule';
      if (conditional) item.note = Array.isArray(data.paths) ? data.paths.join(', ') : String(data.paths);
    }
  }
}

// サブディレクトリの CLAUDE.md は、そのディレクトリのファイルに触れたときに読まれる
async function discoverNestedMemory(ctx) {
  const files = await walk(ctx.projectDir, {
    match: (n) => n === 'CLAUDE.md' || n === 'CLAUDE.local.md',
    maxDepth: 5,
  });
  for (const f of files.sort()) {
    const dir = path.dirname(f);
    if (dir === ctx.projectDir || dir === path.join(ctx.projectDir, '.claude')) continue;
    if (f.includes(`${path.sep}.claude${path.sep}`)) continue;
    await addMemoryFile(ctx, f, { scope: 'project', load: 'lazy' });
  }
}

async function discoverAutoMemory(ctx) {
  const dir = path.join(claudeHome(), 'projects', projectSlug(ctx.projectDir), 'memory');
  const index = path.join(dir, 'MEMORY.md');
  const text = await readText(index);
  if (text !== null) {
    const lines = text.split('\n');
    const contextText = lines.slice(0, AUTO_MEMORY_LINE_LIMIT).join('\n');
    const item = addItem(ctx, {
      kind: 'automemory',
      group: 'memory',
      scope: 'auto',
      load: 'startup',
      path: index,
      text,
      contextText,
    });
    if (lines.length > AUTO_MEMORY_LINE_LIMIT) item.note = `truncated:${AUTO_MEMORY_LINE_LIMIT}`;
    ctx.seen.add(index);
  }
  for (const ent of await listDir(dir)) {
    if (!ent.isFile() || !ent.name.endsWith('.md') || ent.name === 'MEMORY.md') continue;
    const p = path.join(dir, ent.name);
    const t = await readText(p);
    if (t === null) continue;
    const { data } = splitFrontmatter(t);
    addItem(ctx, {
      kind: 'automemory',
      group: 'memory',
      scope: 'auto',
      load: 'lazy',
      path: p,
      name: data.name,
      description: data.description,
      text: t,
      contextText: t,
    });
  }
}

// ---- skills / commands / agents ------------------------------------------

async function readJson(p) {
  const t = await readText(p);
  if (t === null) return null;
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
}

export async function enabledPlugins(projectDir) {
  const ch = claudeHome();
  const settingsFiles = [
    { path: path.join(ch, 'settings.json'), scope: 'user' },
    { path: path.join(projectDir, '.claude', 'settings.json'), scope: 'project' },
    { path: path.join(projectDir, '.claude', 'settings.local.json'), scope: 'local' },
  ];
  const enabled = new Map();
  for (const s of settingsFiles) {
    const j = await readJson(s.path);
    for (const [id, on] of Object.entries(j?.enabledPlugins || {})) enabled.set(id, { on: Boolean(on), settingsScope: s.scope, settingsPath: s.path });
  }
  const installed = (await readJson(path.join(ch, 'plugins', 'installed_plugins.json')))?.plugins || {};
  const out = [];
  for (const [id, entries] of Object.entries(installed)) {
    const list = Array.isArray(entries) ? entries : [entries];
    const entry =
      list.find((e) => e.projectPath && path.resolve(e.projectPath) === projectDir) ||
      list.find((e) => !e.projectPath || e.scope === 'user') ||
      null;
    if (!entry?.installPath) continue;
    const st = enabled.get(id);
    out.push({
      id,
      name: id.split('@')[0],
      installPath: entry.installPath,
      version: entry.version,
      enabled: st ? st.on : false,
      settingsScope: st?.settingsScope || 'user',
      settingsPath: st?.settingsPath || settingsFiles[0].path,
    });
  }
  return out;
}

function listingText(name, data) {
  const desc = [data.description, data.when_to_use].filter(Boolean).join(' ');
  return `- ${name}: ${desc}`;
}

async function addSkillDir(ctx, skillsDir, props) {
  for (const ent of await listDir(skillsDir)) {
    if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
    const file = path.join(skillsDir, ent.name, 'SKILL.md');
    const text = await readText(file);
    if (text === null) continue;
    const { data } = splitFrontmatter(text);
    const base = data.name || ent.name;
    const name = props.prefix ? `${props.prefix}:${base}` : base;
    const off = data['disable-model-invocation'] === true;
    addItem(ctx, {
      kind: 'skill',
      group: 'skills',
      scope: props.scope,
      plugin: props.plugin,
      path: file,
      dir: path.join(skillsDir, ent.name),
      name,
      shortName: base,
      description: data.description || '',
      text,
      contextText: off ? '' : listingText(name, data),
      fullText: text,
      load: off ? 'off' : 'startup',
      readOnly: props.readOnly,
    });
  }
}

async function addMdEntries(ctx, dir, kind, props) {
  const files = await walk(dir, { match: (n) => n.endsWith('.md'), maxDepth: 3 });
  for (const f of files.sort()) {
    const text = await readText(f);
    if (text === null) continue;
    const { data, body } = splitFrontmatter(text);
    const rel = path.relative(dir, f).replace(/\.md$/, '');
    const base = kind === 'agent' ? data.name || rel : rel.split(path.sep).join(':');
    const name = props.prefix ? `${props.prefix}:${base}` : base;
    const description = data.description || body.split('\n').find((l) => l.trim())?.trim() || '';
    const off = data['disable-model-invocation'] === true;
    addItem(ctx, {
      kind,
      group: 'skills',
      scope: props.scope,
      plugin: props.plugin,
      path: f,
      name,
      shortName: base,
      description,
      text,
      contextText: off ? '' : listingText(name, { description }),
      fullText: text,
      load: off ? 'off' : 'startup',
      readOnly: props.readOnly,
    });
  }
}

async function discoverSkills(ctx, plugins) {
  const ch = claudeHome();
  const pd = ctx.projectDir;

  await addSkillDir(ctx, path.join(ch, 'skills'), { scope: 'user' });
  await addSkillDir(ctx, path.join(pd, '.claude', 'skills'), { scope: 'project' });
  // claude.ai から同期されるスキル。ローカルで消しても再同期されるので読み取り専用扱い
  for (const ent of await listDir(path.join(ch, 'skills', 'synced'))) {
    if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
    await addSkillDir(ctx, path.join(ch, 'skills', 'synced', ent.name), {
      scope: 'claude.ai',
      prefix: 'anthropic-skills',
      readOnly: true,
    });
  }
  await addMdEntries(ctx, path.join(ch, 'commands'), 'command', { scope: 'user' });
  await addMdEntries(ctx, path.join(pd, '.claude', 'commands'), 'command', { scope: 'project' });
  await addMdEntries(ctx, path.join(ch, 'agents'), 'agent', { scope: 'user' });
  await addMdEntries(ctx, path.join(pd, '.claude', 'agents'), 'agent', { scope: 'project' });

  for (const p of plugins) {
    const manifest = (await readJson(path.join(p.installPath, '.claude-plugin', 'plugin.json'))) || {};
    const dirsFor = (key, def) => {
      const extra = manifest[key] ? (Array.isArray(manifest[key]) ? manifest[key] : [manifest[key]]) : [];
      return [...new Set([def, ...extra.filter((x) => typeof x === 'string')].map((d) => path.resolve(p.installPath, d)))];
    };
    const props = { scope: 'plugin', plugin: p.id, prefix: p.name, readOnly: true };
    const before = ctx.items.length;
    for (const d of dirsFor('skills', 'skills')) await addSkillDir(ctx, d, props);
    for (const d of dirsFor('commands', 'commands')) await addMdEntries(ctx, d, 'command', props);
    for (const d of dirsFor('agents', 'agents')) await addMdEntries(ctx, d, 'agent', props);
    // 無効なプラグインの中身は読み込まれない
    if (!p.enabled) for (const it of ctx.items.slice(before)) it.load = 'off';
  }

  // claude.ai から同期されるプラグイン（~/.claude/plugins/synced/<組織>/<プラグイン>/）。
  // installed_plugins.json には載らず、ローカルで変えても同期で戻るので読み取り専用扱い
  for (const bucket of await listDir(path.join(ch, 'plugins', 'synced'))) {
    if (!bucket.isDirectory() || bucket.name.startsWith('.')) continue;
    const bdir = path.join(ch, 'plugins', 'synced', bucket.name);
    for (const ent of await listDir(bdir)) {
      if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
      const root = path.join(bdir, ent.name);
      const manifest = await readJson(path.join(root, '.claude-plugin', 'plugin.json'));
      if (!manifest?.name) continue;
      const props = { scope: 'claude.ai', prefix: manifest.name, readOnly: true };
      await addSkillDir(ctx, path.join(root, 'skills'), props);
      await addMdEntries(ctx, path.join(root, 'commands'), 'command', props);
      await addMdEntries(ctx, path.join(root, 'agents'), 'agent', props);
    }
  }
}
