import fs from 'node:fs/promises';
import path from 'node:path';
import { kerfHome, claudeHome, projectSlug } from './paths.js';
import { writeFileAtomic } from './fsutil.js';
import { commandName } from './habits.js';

// スキャン結果とエージェントの診断から「直す候補」を作る。
// 各項目は i18n のキーと値だけを持ち、文言は画面側で組み立てる。
//   id     … 無視リストに使う安定したキー
//   level  … cut（削れる）/ fix（直す）/ tune（調整）/ warn（確認）
//   tokens … 起動時コンテキストから減らせる量（分からないものは null。size のときはファイルの大きさ）
//   target … Enter で移動する先のタブと行（null なら移動先なし）
//   action … その場で実行できるキーと操作（op: そのまま確認へ／item: 編集／write: 下書きを編集してから確認）
export const LARGE_MEMORY = 1500;

export function buildTodos({ scan, diagnoses = [] }) {
  const large = scan.thresholds?.large_memory ?? LARGE_MEMORY;
  const todos = [];
  const byId = Object.fromEntries(scan.items.map((i) => [i.id, i]));
  const idle = new Set(scan.unused);

  // 大きい CLAUDE.md・インポート・ルール
  for (const it of scan.items) {
    if (it.group !== 'memory' || it.load !== 'startup') continue;
    if (it.note?.startsWith('truncated:')) {
      todos.push({ id: `truncated:${it.path}`, kind: 'truncated', level: 'warn', tokens: null, vars: { name: it.display, n: it.note.split(':')[1] }, target: { tab: 'memory', key: it.id }, action: editAction(it) });
    }
    if (it.tokens >= large && !it.readOnly) {
      // tokens はファイルの大きさ。どれだけ削れるかは中身次第なので size を立てて区別する
      todos.push({ id: `large:${it.path}`, kind: 'large', level: 'tune', tokens: it.tokens, size: true, vars: { name: it.display, tokens: it.tokens }, target: { tab: 'memory', key: it.id }, action: editAction(it) });
    }
  }

  // 重複行はまとめて1件
  if (scan.duplicates.length) {
    const wasted = scan.duplicates.reduce((a, g) => a + g.wasted, 0);
    todos.push({ id: 'duplicates', kind: 'duplicates', level: 'cut', tokens: wasted, vars: { groups: scan.duplicates.length }, target: { tab: 'duplicates', key: null }, action: null });
  }

  // 未使用スキル。プラグインと claude.ai の同期分は個別に消せないので、まとめて1件にする
  const plugins = new Map();
  const synced = [];
  for (const it of scan.items) {
    if (it.group !== 'skills' || it.load !== 'startup' || it.kind === 'agent') continue;
    if (it.plugin) {
      if (!plugins.has(it.plugin)) plugins.set(it.plugin, { all: [], idle: [] });
      plugins.get(it.plugin).all.push(it);
      if (idle.has(it.id)) plugins.get(it.plugin).idle.push(it);
    } else if (idle.has(it.id)) {
      if (it.scope === 'claude.ai') synced.push(it);
      else
        todos.push({ id: `idle:${it.path}`, kind: 'idleSkill', level: 'cut', tokens: it.tokens, vars: { name: it.name, days: scan.usageInfo.days }, target: { tab: 'skills', key: it.id }, action: { key: 'd', op: { type: 'trash', id: it.id } } });
    }
  }
  for (const [plugin, p] of plugins) {
    if (!p.idle.length) continue;
    const tokens = p.idle.reduce((a, i) => a + i.tokens, 0);
    const whole = p.idle.length === p.all.length;
    todos.push({
      id: `plugin:${plugin}`,
      kind: whole ? 'idlePlugin' : 'idlePluginPart',
      level: whole ? 'cut' : 'tune',
      tokens: whole ? p.all.reduce((a, i) => a + i.tokens, 0) : tokens,
      vars: { name: plugin.split('@')[0], n: p.idle.length, total: p.all.length, days: scan.usageInfo.days },
      target: { tab: 'skills', key: p.idle[0].id },
      action: whole ? { key: 'p', op: { type: 'togglePlugin', plugin, enabled: false } } : null,
    });
  }
  if (synced.length) {
    todos.push({ id: 'synced', kind: 'idleSynced', level: 'warn', tokens: synced.reduce((a, i) => a + i.tokens, 0), vars: { n: synced.length, days: scan.usageInfo.days }, target: { tab: 'skills', key: synced[0].id }, action: null });
  }

  // 同じスキルが2か所から読み込まれている。片方を残した分だけ削れる
  if (scan.conflicts.length) {
    let tokens = 0;
    for (const c of scan.conflicts) tokens += c.tokens - Math.max(...c.itemIds.map((id) => byId[id].tokens));
    const first = scan.conflicts[0].itemIds.map((id) => byId[id]);
    const target = first.find((i) => !i.readOnly) || first[0];
    todos.push({ id: 'conflicts', kind: 'conflicts', level: 'cut', tokens, vars: { n: scan.conflicts.length, names: scan.conflicts.map((c) => c.name).join(', ') }, target: { tab: 'skills', key: target.id }, action: null });
  }

  // 古くなった記述（存在しないパスやスクリプト）。ファイルごとに1件
  const staleBy = new Map();
  for (const x of scan.stale || []) (staleBy.get(x.itemId) || staleBy.set(x.itemId, []).get(x.itemId)).push(x);
  for (const [itemId, refs] of staleBy) {
    const it = byId[itemId];
    todos.push({ id: `stale:${it.path}`, kind: 'stale', level: 'fix', tokens: null, vars: { name: it.display, n: refs.length }, refs, target: { tab: 'memory', key: itemId }, action: editAction(it) });
  }

  // 繰り返している指示と作業
  const skillsByName = new Map(scan.items.filter((i) => i.group === 'skills').map((i) => [i.shortName, i]));
  for (const h of scan.habits || []) {
    const vars = { text: h.text, n: h.sessions, others: h.otherProjects || 0 };
    if (h.kind === 'rule') {
      if (h.alreadyWritten) {
        // 書いてあるのに毎回言っているなら、書き方か置き場所が伝わっていない
        todos.push({ id: `habit:${h.key}`, kind: 'habitWritten', level: 'fix', tokens: null, vars, examples: h.examples, target: { tab: 'memory', key: null }, action: null });
        continue;
      }
      const user = h.otherProjects > 0;
      const file = user ? path.join(claudeHome(), 'CLAUDE.md') : path.join(scan.project.dir, 'CLAUDE.md');
      todos.push({
        id: `habit:${h.key}`,
        kind: user ? 'habitRuleUser' : 'habitRule',
        level: 'tune',
        tokens: null,
        vars,
        examples: h.examples,
        target: null,
        action: { key: 'a', write: { path: file, append: `- ${h.text}` } },
      });
    } else {
      const name = commandName(h.text);
      const same = skillsByName.get(name);
      if (same) {
        // 同じ名前のスキルやコマンドがあるのに使われていないなら、説明文が頼み方と合っていない
        // 説明文を直した直後（期間内に作り直した）なら、まだ判断しない
        const fresh = same.created && Date.now() - Date.parse(same.created) < (scan.usageInfo?.days ?? 30) * 86400_000;
        if (!fresh && (same.usage?.count || 0) < h.sessions / 3)
          todos.push({ id: `habit:${h.key}`, kind: 'habitSkillIdle', level: 'fix', tokens: null, vars: { ...vars, name: same.name }, examples: h.examples, target: { tab: 'skills', key: same.id }, action: editAction(same) });
        continue;
      }
      const file = path.join(scan.project.dir, '.claude', 'commands', `${name}.md`);
      todos.push({
        id: `habit:${h.key}`,
        kind: 'habitTask',
        level: 'tune',
        tokens: null,
        vars: { ...vars, name },
        examples: h.examples,
        target: null,
        action: { key: 'c', write: { path: file, create: true, content: `---\ndescription: ${h.text}\n---\n\n${h.text}\n` } },
      });
    }
  }

  // コンテキストが溢れて自動要約された回数
  const autoCompactions = (scan.activity?.compactions || []).filter((c) => c.trigger !== 'manual');
  if (autoCompactions.length >= 3) {
    const pre = autoCompactions.map((c) => c.preTokens).filter(Boolean);
    todos.push({
      id: 'compactions',
      kind: 'compactions',
      level: 'warn',
      tokens: null,
      vars: { n: autoCompactions.length, days: scan.usageInfo.days, pre: pre.length ? Math.round(pre.reduce((a, b) => a + b, 0) / pre.length).toLocaleString('en-US') : '—' },
      target: { tab: 'usage', key: null },
      action: null,
    });
  }

  // サブエージェントの診断
  for (const d of diagnoses) {
    if (!['cut', 'fix', 'tune'].includes(d.level)) continue;
    const main = d.reasons[0];
    const def = d.def;
    // 組み込みエージェントは定義を変えられないので、使い方の見直しだけを促す
    const action = def && !def.readOnly ? (main.code === 'unused' ? { key: 'd', op: { type: 'trash', id: def.id } } : editAction(def)) : null;
    todos.push({
      id: `agent:${d.agentType}:${main.code}`,
      kind: `agent.${main.code}`,
      level: d.level,
      tokens: main.code === 'unused' ? def.tokens : null,
      vars: { name: d.agentType, value: main.value, runs: d.stats?.runs ?? 0 },
      reasons: d.reasons,
      target: { tab: 'agents', key: d.agentType },
      action,
    });
  }

  return todos;
}

// 診断の値を表示用に整える（割合は %、文字数やトークンは k 表記）
const pct = (r) => (r == null ? '—' : `${Math.round(r * 100)}%`);
const short = (n) => (n == null ? '—' : Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(n).toLowerCase());
export const reasonValue = (code, v) => (['rework', 'failing', 'toolErrors'].includes(code) ? pct(v) : ['longReport', 'heavy'].includes(code) ? short(v) : v);
export const todoVars = (td) => ({
  ...td.vars,
  value: td.reasons ? reasonValue(td.reasons[0].code, td.vars.value) : td.vars.value,
  tokens: td.vars.tokens?.toLocaleString('en-US'),
});

const editAction = (it) => (it.readOnly ? null : { key: 'e', item: it.id });

const LEVELS = { cut: 0, fix: 1, tune: 2, warn: 3 };
// 減らせる量の大きい順。量が出ないものは重要度順に後ろへ。無視したものは最後
export function sortTodos(todos, ignored = new Set()) {
  return [...todos].sort(
    (a, b) =>
      Number(ignored.has(a.id)) - Number(ignored.has(b.id)) ||
      (b.tokens ?? -1) - (a.tokens ?? -1) ||
      LEVELS[a.level] - LEVELS[b.level],
  );
}

// ---- 無視リスト（~/.kerf/ignore.json にプロジェクトごと） ----

const ignorePath = () => path.join(kerfHome(), 'ignore.json');

async function readIgnoreFile() {
  try {
    return JSON.parse(await fs.readFile(ignorePath(), 'utf8'));
  } catch {
    return {};
  }
}

export async function readIgnored(projectDir) {
  return new Set((await readIgnoreFile())[projectSlug(projectDir)] || []);
}

export async function toggleIgnored(projectDir, id) {
  const all = await readIgnoreFile();
  const slug = projectSlug(projectDir);
  const set = new Set(all[slug] || []);
  if (set.has(id)) set.delete(id);
  else set.add(id);
  all[slug] = [...set];
  await fs.mkdir(kerfHome(), { recursive: true });
  await writeFileAtomic(ignorePath(), JSON.stringify(all, null, 2));
  return set;
}
