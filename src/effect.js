import fs from 'node:fs';
import path from 'node:path';
import { splitFrontmatter } from './frontmatter.js';
import { projectSlug } from './paths.js';
import { NEGATIVE } from './agents.js';

// kerf で当てた変更の前後比較。変更の日時を境に会話記録を分け、
// 変更前 WINDOW 日と変更後（最大 WINDOW 日）を割合で比べる。期間の長さが違っても比べられるように回数は使わない。
//   - エージェント定義の変更 … そのエージェントの実行（手戻り、完了、報告の長さ、1回あたりのトークン）
//   - CLAUDE.md・ルール・メモリの変更 … そのリポジトリのセッション（訂正と自動要約の回数）
// 変更後のデータが MIN_AFTER 件に満たないうちは判断しない。その間の作業内容でも数字は動くので、あくまで目安。

const DAY = 86400_000;
export const WINDOW = 14;
export const MIN_AFTER = 3;

const isAgentFile = (p) => /\/\.claude\/agents\/[^/]+\.md$/.test(p);
const isMemoryFile = (p) => /(^|\/)CLAUDE(\.local)?\.md$/.test(p) || /\/\.claude\/rules\//.test(p) || /\/memory\/[^/]+\.md$/.test(p);

// 定義ファイルからエージェント名を取る。今のファイルが無ければ（ゴミ箱へ移した等）バックアップを見る
function agentName(file, fallback) {
  for (const p of [file, fallback]) {
    if (!p) continue;
    try {
      const name = splitFrontmatter(fs.readFileSync(p, 'utf8')).data.name;
      if (name) return String(name);
    } catch {}
  }
  return path.basename(file, '.md');
}

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

// 指標の値を表示用にする（割合は %、1セッションあたりは小数1桁、ほかは 12k のような短い形）
export function formatMetric(m, v) {
  if (v == null) return '—';
  if (m.pct) return `${Math.round(v * 100)}%`;
  if (m.key === 'corrections' || m.key === 'compactions') return v.toFixed(1);
  const n = Math.round(v);
  return n < 1000 ? String(n) : Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(n).toLowerCase();
}

// 値の変化を良し悪しにする。lower: 小さいほど良い指標。差が minAbs 以下か、比が minRel 未満なら「横ばい」
function judge(before, after, { lower = true, minAbs = 0, minRel = 0.1 } = {}) {
  if (before == null || after == null) return 'none';
  const diff = after - before;
  if (Math.abs(diff) <= minAbs || (before !== 0 && Math.abs(diff / before) < minRel)) return 'same';
  return (diff < 0) === lower ? 'better' : 'worse';
}

function agentMetrics(runs) {
  const done = runs.filter((r) => r.status !== 'unknown');
  return {
    n: runs.length,
    rework: done.length ? done.filter((r) => r.corrected || r.retried).length / done.length : null,
    success: done.length ? done.filter((r) => r.status === 'completed').length / done.length : null,
    reportChars: mean(runs.map((r) => r.reportChars).filter((x) => x != null)),
    tokens: median(runs.map((r) => r.totalTokens).filter((x) => x != null)),
  };
}

function agentEffect(name, runs, at, end) {
  const t0 = Date.parse(at);
  const inRange = (r, a, b) => r.start && Date.parse(r.start) >= a && Date.parse(r.start) < b;
  const mine = runs.filter((r) => r.agentType === name);
  const before = agentMetrics(mine.filter((r) => inRange(r, t0 - WINDOW * DAY, t0)));
  const after = agentMetrics(mine.filter((r) => inRange(r, t0, end)));
  const metrics = [
    { key: 'rework', before: before.rework, after: after.rework, pct: true, verdict: judge(before.rework, after.rework, { minAbs: 0.05, minRel: 0 }) },
    { key: 'success', before: before.success, after: after.success, pct: true, verdict: judge(before.success, after.success, { lower: false, minAbs: 0.05, minRel: 0 }) },
    { key: 'reportChars', before: before.reportChars, after: after.reportChars, verdict: judge(before.reportChars, after.reportChars) },
    { key: 'tokensPerRun', before: before.tokens, after: after.tokens, verdict: judge(before.tokens, after.tokens) },
  ];
  return { kind: 'agent', name, before: before.n, after: after.n, unit: 'runs', metrics };
}

// プロジェクトの main セッション。発言とコンテキストの自動要約をセッションごとに数える
function sessionEffect(activity, at, end) {
  const t0 = Date.parse(at);
  const sessions = (a, b) => {
    const by = new Map();
    for (const p of activity.prompts || []) {
      const ts = p.at && Date.parse(p.at);
      if (!ts || ts < a || ts >= b) continue;
      const s = by.get(p.session) || { corrections: 0, compactions: 0 };
      if (NEGATIVE.test(p.text)) s.corrections++;
      by.set(p.session, s);
    }
    for (const c of activity.compactions || []) {
      const ts = c.at && Date.parse(c.at);
      if (!ts || ts < a || ts >= b || c.trigger === 'manual' || !by.has(c.session)) continue;
      by.get(c.session).compactions++;
    }
    const list = [...by.values()];
    return {
      n: list.length,
      corrections: list.length ? mean(list.map((s) => s.corrections)) : null,
      compactions: list.length ? mean(list.map((s) => s.compactions)) : null,
    };
  };
  const before = sessions(t0 - WINDOW * DAY, t0);
  const after = sessions(t0, end);
  const metrics = [
    { key: 'corrections', before: before.corrections, after: after.corrections, verdict: judge(before.corrections, after.corrections, { minAbs: 0.1 }) },
    { key: 'compactions', before: before.compactions, after: after.compactions, verdict: judge(before.compactions, after.compactions, { minAbs: 0.1 }) },
  ];
  return { kind: 'memory', name: null, before: before.n, after: after.n, unit: 'sessions', metrics };
}

// 一覧に出す一言。判断できるものが1つもなければ「様子見」
export function effectSummary(effects) {
  if (!effects?.length) return null;
  const ready = effects.filter((e) => e.ready);
  if (!ready.length) return 'pending';
  const vs = ready.flatMap((e) => e.metrics.map((m) => m.verdict));
  const better = vs.filter((v) => v === 'better').length;
  const worse = vs.filter((v) => v === 'worse').length;
  return better > worse ? 'better' : worse > better ? 'worse' : 'same';
}

// 履歴の1件について、比べられるものを並べる。元に戻した変更や、比べる対象のない変更は空
export function changeEffects(entry, { runs = [], usage = null, now = Date.now() } = {}) {
  if (!entry || entry.restoredAt || entry.op === 'restore') return [];
  const t0 = Date.parse(entry.ts);
  const end = Math.min(now, t0 + WINDOW * DAY);
  const slug = entry.project ? projectSlug(entry.project) : null;
  const out = [];
  const paths = [...(entry.files || []).map((f) => [f.path, f.backup]), ...(entry.trashed || []).map((x) => [x.from, x.to])];
  const agents = new Set();
  // ゴミ箱へ移したエージェントは比べようがないので、書き換えた定義だけ
  for (const f of entry.files || []) if (isAgentFile(f.path)) agents.add(agentName(f.path, f.backup));
  const projectRuns = slug ? runs.filter((r) => r.slug === slug) : runs;
  for (const name of agents) out.push(agentEffect(name, projectRuns, entry.ts, end));
  const activity = usage?.projects?.find((p) => p.slug === slug)?.activity;
  if (activity && paths.some(([p]) => isMemoryFile(p))) out.push(sessionEffect(activity, entry.ts, end));
  for (const e of out) {
    e.days = Math.max(0, (end - t0) / DAY);
    e.ready = e.after >= MIN_AFTER && e.before > 0;
    e.need = Math.max(0, MIN_AFTER - e.after);
  }
  return out;
}
