import fs from 'node:fs/promises';
import path from 'node:path';
import { kerfHome, claudeHome, tildify } from './paths.js';
import { readText, sha256, writeFileAtomic, exists, shortId } from './fsutil.js';
import { setFrontmatterKey } from './frontmatter.js';
import { diffLines, hunks, diffStats } from './diff.js';
import { estimateTokens } from './tokens.js';

// 変更はすべて「プレビュー → 確認 → 適用」の2段階で行う。
// 適用時にはプレビュー時点のハッシュと照合し、元ファイルは ~/.kerf/backups に、
// 削除したものは ~/.kerf/trash に移すので、履歴から元に戻せる。

export class ActionError extends Error {
  constructor(code, detail) {
    super(code);
    this.code = code;
    this.detail = detail;
  }
}

const historyPath = () => path.join(kerfHome(), 'history.jsonl');
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

function findItem(scan, id) {
  const it = scan.items.find((i) => i.id === id);
  if (!it) throw new ActionError('E_NOT_FOUND', id);
  return it;
}

function writable(it) {
  if (it.readOnly) throw new ActionError('E_READ_ONLY', it.display);
  return it;
}

async function fileChange(p, after) {
  const before = (await readText(p)) ?? '';
  const ops = diffLines(before, after);
  return {
    path: p,
    display: tildify(p),
    baseHash: sha256(before),
    after,
    hunks: hunks(ops),
    stats: diffStats(ops),
    tokensBefore: estimateTokens(before),
    tokensAfter: estimateTokens(after),
  };
}

export function removeLines(text, lineNumbers) {
  const drop = new Set(lineNumbers);
  return text
    .split('\n')
    .filter((_, i) => !drop.has(i + 1))
    .join('\n');
}

// op からプレビュー（変更計画）を作る。read を渡すと、ディスクの代わりにそこから現在の内容を読む（まとめて適用するとき用）
export async function plan(scan, op, { read = readText } = {}) {
  switch (op.type) {
    case 'edit': {
      const it = writable(findItem(scan, op.id));
      return { op, changes: [await fileChange(it.path, String(op.content))], trash: [] };
    }
    case 'removeLines': {
      const it = writable(findItem(scan, op.id));
      const text = (await read(it.path)) ?? '';
      return { op, changes: [await fileChange(it.path, removeLines(text, op.lines.map(Number)))], trash: [] };
    }
    case 'removeDuplicates': {
      // { removals: [{id, line}] } 複数ファイルにまたがる行削除
      const byItem = new Map();
      for (const r of op.removals) {
        if (!byItem.has(r.id)) byItem.set(r.id, []);
        byItem.get(r.id).push(Number(r.line));
      }
      const changes = [];
      for (const [id, lines] of byItem) {
        const it = writable(findItem(scan, id));
        const text = (await read(it.path)) ?? '';
        changes.push(await fileChange(it.path, removeLines(text, lines)));
      }
      return { op, changes, trash: [] };
    }
    case 'toggleInvocation': {
      const it = writable(findItem(scan, op.id));
      if (it.group !== 'skills') throw new ActionError('E_BAD_OP', op.type);
      const text = (await read(it.path)) ?? '';
      const next = setFrontmatterKey(text, 'disable-model-invocation', op.disabled ? 'true' : null);
      return { op, changes: [await fileChange(it.path, next)], trash: [] };
    }
    case 'togglePlugin': {
      const p = scan.plugins.find((x) => x.id === op.plugin);
      if (!p) throw new ActionError('E_NOT_FOUND', op.plugin);
      const raw = (await read(p.settingsPath)) ?? '{}';
      let json;
      try {
        json = JSON.parse(raw);
      } catch {
        throw new ActionError('E_BAD_JSON', tildify(p.settingsPath));
      }
      json.enabledPlugins = { ...(json.enabledPlugins || {}), [p.id]: Boolean(op.enabled) };
      const indent = /^\{\n(\s+)/.exec(raw)?.[1] || '  ';
      return { op, changes: [await fileChange(p.settingsPath, JSON.stringify(json, null, indent) + '\n')], trash: [] };
    }
    case 'hook': {
      // kerf notify を ~/.claude/settings.json の SessionStart フックに足す／外す。
      // kerf が足したものは command に「kerf」と「notify」を含むので、それで見分ける
      const file = path.join(claudeHome(), 'settings.json');
      const raw = (await read(file)) ?? '{}';
      let json;
      try {
        json = JSON.parse(raw);
      } catch {
        throw new ActionError('E_BAD_JSON', tildify(file));
      }
      const ours = (h) => /kerf/.test(h.command || '') && /\bnotify\b/.test(h.command || '');
      const groups = (json.hooks?.SessionStart || []).map((g) => ({ ...g, hooks: (g.hooks || []).filter((h) => !ours(h)) })).filter((g) => g.hooks.length);
      if (op.enabled) groups.push({ matcher: 'startup', hooks: [{ type: 'command', command: op.command, timeout: 10 }] });
      const hooks = { ...(json.hooks || {}), SessionStart: groups };
      if (!groups.length) delete hooks.SessionStart;
      json.hooks = hooks;
      if (!Object.keys(hooks).length) delete json.hooks;
      const indent = /^\{\n(\s+)/.exec(raw)?.[1] || '  ';
      return { op, changes: [await fileChange(file, JSON.stringify(json, null, indent) + '\n')], trash: [] };
    }
    case 'trash': {
      const it = writable(findItem(scan, op.id));
      // スキルはディレクトリごと（scripts/ などの付属物を含む）
      const target = it.kind === 'skill' ? it.dir : it.path;
      return { op, changes: [], trash: [{ path: target, display: tildify(target), tokens: it.tokens }] };
    }
    case 'write': {
      // CLAUDE.md への追記やコマンドの新規作成、AI の修正案。
      // 書ける場所はリポジトリ内、~/.claude/CLAUDE.md、kerf が見つけた書き換え可能なファイル（ユーザーのエージェント定義など）に限る
      const p = path.resolve(op.path);
      const inProject = p.startsWith(scan.project.dir + path.sep);
      const userMemory = p === path.join(claudeHome(), 'CLAUDE.md');
      const known = scan.items.some((i) => i.path === p && !i.readOnly);
      if (!inProject && !userMemory && !known) throw new ActionError('E_READ_ONLY', tildify(p));
      if (op.create && (await exists(p))) throw new ActionError('E_EXISTS', tildify(p));
      // append は今の内容の末尾に1行足す（ファイルが無ければ作る）
      const current = (await read(p)) ?? '';
      const content = op.append != null ? `${current}${current && !current.endsWith('\n') ? '\n' : ''}${op.append}\n` : String(op.content);
      return { op, changes: [await fileChange(p, content)], trash: [] };
    }
    default:
      throw new ActionError('E_BAD_OP', op.type);
  }
}

// 複数の op を1つの計画にまとめる。同じファイルへの変更は順に重ねて、差分は元のファイルとの比較で出す
export async function planBatch(scan, ops) {
  const overlay = new Map();
  const trash = [];
  const read = async (f) => (overlay.has(f) ? overlay.get(f) : readText(f));
  for (const op of ops) {
    const p = await plan(scan, op, { read });
    for (const c of p.changes) overlay.set(c.path, c.after);
    for (const t of p.trash) if (!trash.some((x) => x.path === t.path)) trash.push(t);
  }
  const changes = [];
  for (const [f, after] of overlay) changes.push(await fileChange(f, after));
  return { op: { type: 'autofix', count: ops.length }, changes, trash };
}

async function appendHistory(entry) {
  await fs.mkdir(kerfHome(), { recursive: true });
  await fs.appendFile(historyPath(), JSON.stringify(entry) + '\n');
}

export async function readHistory() {
  const t = await readText(historyPath());
  if (!t) return [];
  return t
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .reverse();
}

async function moveAcrossDevices(from, to) {
  await fs.mkdir(path.dirname(to), { recursive: true });
  try {
    await fs.rename(from, to);
  } catch (e) {
    if (e.code !== 'EXDEV') throw e;
    await fs.cp(from, to, { recursive: true });
    await fs.rm(from, { recursive: true, force: true });
  }
}

// プレビューで得た計画を適用する。baseHash が一致しない（プレビュー後に誰かが書き換えた）場合は中止
export async function apply(planned, { project, label } = {}) {
  for (const c of planned.changes) {
    const cur = (await readText(c.path)) ?? '';
    if (sha256(cur) !== c.baseHash) throw new ActionError('E_CONFLICT', c.display);
  }
  const ts = stamp();
  const id = shortId(ts, Math.random().toString());
  const backupDir = path.join(kerfHome(), 'backups', `${ts}-${id}`);
  const files = [];
  for (const c of planned.changes) {
    let backup = null;
    if (await exists(c.path)) {
      backup = path.join(backupDir, c.path.replace(/^([A-Za-z]:)?[\\/]+/, '').replace(/[\\/:]/g, '__'));
      await fs.mkdir(backupDir, { recursive: true });
      await fs.copyFile(c.path, backup);
    }
    await fs.mkdir(path.dirname(c.path), { recursive: true });
    await writeFileAtomic(c.path, c.after);
    files.push({ path: c.path, backup });
  }
  const trashed = [];
  for (const t of planned.trash) {
    const to = path.join(kerfHome(), 'trash', `${ts}-${id}`, path.basename(t.path));
    await moveAcrossDevices(t.path, to);
    trashed.push({ from: t.path, to });
  }
  const entry = { id, ts: new Date().toISOString(), op: planned.op.type, label, project, files, trashed };
  await appendHistory(entry);
  return entry;
}

// 履歴の1件を元に戻す
export async function restore(historyId) {
  const entry = (await readHistory()).find((e) => e.id === historyId);
  if (!entry) throw new ActionError('E_NOT_FOUND', historyId);
  if (entry.restoredAt) throw new ActionError('E_ALREADY_RESTORED', historyId);
  // 現状も念のため退避してから戻す
  const changes = [];
  for (const f of entry.files) {
    const backupText = f.backup ? await readText(f.backup) : null;
    if (f.backup && backupText === null) throw new ActionError('E_BACKUP_MISSING', tildify(f.backup));
    if (backupText !== null) changes.push(await fileChange(f.path, backupText));
  }
  for (const t of entry.trashed) {
    if (await exists(t.from)) throw new ActionError('E_EXISTS', tildify(t.from));
  }
  const res = await apply({ op: { type: 'restore' }, changes, trash: [] }, { project: entry.project, label: entry.id });
  for (const f of entry.files) if (!f.backup) await fs.rm(f.path, { force: true });
  for (const t of entry.trashed) await moveAcrossDevices(t.to, t.from);
  // 元エントリに復元済みの印を付ける
  const all = (await readHistory()).reverse().map((e) => (e.id === historyId ? { ...e, restoredAt: res.ts } : e));
  await fs.writeFile(historyPath(), all.map((e) => JSON.stringify(e)).join('\n') + '\n');
  return res;
}
