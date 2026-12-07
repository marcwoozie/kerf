import fs from 'node:fs';
import path from 'node:path';
import { discover } from './discover.js';
import { measure, summarize, findDuplicates, findSkillConflicts, findUnused } from './analyze.js';
import { scanUsage, attachUsage } from './usage.js';
import { claudeContext, applyContext } from './context.js';
import { findStale } from './stale.js';
import { findHabits, normalize } from './habits.js';
import { NEGATIVE } from './agents.js';

// discover → トークン計測 → 使用状況 → 分析 をまとめて行う。
// measure が 'claude' なら claude -p /context の実測で上書きする（取れなければ推定のまま）。
// context を渡すと、それを使う（TUI は会話記録の読み込みと並べて先に取っておく）
export async function scanProject(projectDir, { usage, days = 30, thresholds = {}, measure: how = 'claude', context } = {}) {
  const result = await discover(projectDir);
  measure(result.items);
  // 自分で書いたスキルの最終更新日。作ったり書き直したりしたばかりのものは、使われていなくても「未使用」にしない。
  // プラグインと claude.ai の同期分は更新のたびにファイルが書き直されるので見ない
  for (const it of result.items) {
    if (it.group !== 'skills' || !it.path || !['user', 'project'].includes(it.scope)) continue;
    try {
      it.created = new Date(fs.statSync(it.path).mtimeMs).toISOString();
    } catch {}
  }
  const ctx = how === 'claude' ? (context !== undefined ? context : await claudeContext(projectDir)) : null;
  const applied = ctx ? applyContext(result.items, ctx) : { builtIn: 0, builtInCount: 0 };
  usage ||= await scanUsage();
  attachUsage(result.items, usage, result.project.dir);
  return {
    ...activityOf(result, usage, days, { minSessions: thresholds.habit_sessions }),
    thresholds,
    ...result,
    measured: Boolean(ctx),
    summary: summarize(result.items, applied),
    duplicates: findDuplicates(result.items),
    conflicts: findSkillConflicts(result.items),
    unused: findUnused(result.items, { days }).map((i) => i.id),
    usageInfo: { since: usage.since, transcripts: usage.transcripts, days },
  };
}

// このリポジトリの使い方: 日ごとの使用量、コンテキストの自動要約、繰り返している指示
export function activityOf(result, usage, days, { minSessions, now = Date.now() } = {}) {
  const slug = result.project.slug;
  const cutoff = new Date(now - days * 86400_000).toISOString();
  const cutoffDay = cutoff.slice(0, 10);
  const recent = (p) => !p.at || p.at >= cutoff;
  const proj = usage.projects?.find((p) => p.slug === slug);
  const act = proj?.activity || { daily: {}, compactions: [], prompts: [] };
  const written = result.items
    .filter((i) => i.group === 'memory' && i.load !== 'off')
    .map((i) => i.contextText)
    .join('\n');
  const habits = findHabits(act.prompts.filter(recent), { written, ...(minSessions ? { minSessions } : {}) });
  // ほかのリポジトリでも言っている進め方の指示は、ユーザーの CLAUDE.md に書く方がよい
  const others = (usage.projects || []).filter((p) => p.slug !== slug).map((p) => p.activity?.prompts.filter(recent).map((x) => normalize(x.text)) || []);
  for (const h of habits) if (h.kind === 'rule') h.otherProjects = others.filter((ps) => ps.some((t) => t.includes(h.key))).length;
  // 訂正の発言。「違う」だけのような短いものは中身がないので除き、同じ言い方は1つにまとめる
  const seen = new Set();
  const corrections = act.prompts
    .filter((p) => recent(p) && NEGATIVE.test(p.text) && p.text.length >= 12)
    .sort((a, b) => (b.at || '').localeCompare(a.at || ''))
    .filter((p) => {
      const k = normalize(p.text).slice(0, 40);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .slice(0, 20)
    .map((p) => ({ at: p.at, text: p.text.slice(0, 240) }));
  // よく触る場所。リポジトリ内のファイルを上から2階層でまとめる
  const areas = {};
  const dirPrefix = result.project.dir + path.sep;
  for (const [f, e] of Object.entries(act.touched || {})) {
    if (!f.startsWith(dirPrefix) || (e.last && e.last < cutoff)) continue;
    const rel = f.slice(dirPrefix.length);
    if (rel.startsWith('.claude/worktrees/')) continue;
    const parts = rel.split('/');
    const area = parts.length > 2 ? `${parts[0]}/${parts[1]}/` : parts.length === 2 ? `${parts[0]}/` : '(root)';
    const a = (areas[area] ||= { area, read: 0, edit: 0 });
    a.read += e.read;
    a.edit += e.edit;
  }
  return {
    stale: findStale(result.items, result.project.dir),
    habits,
    corrections,
    areas: Object.values(areas).sort((a, b) => b.edit + b.read - (a.edit + a.read)).slice(0, 20),
    activity: {
      daily: Object.entries(act.daily)
        .filter(([day]) => day >= cutoffDay)
        .map(([day, d]) => ({ day, ...d }))
        .sort((a, b) => b.day.localeCompare(a.day)),
      compactions: act.compactions.filter(recent),
    },
  };
}

// API で返すときは本文を落として軽くする
export function publicScan(scan) {
  return {
    ...scan,
    items: scan.items.map(({ text, contextText, fullText, ...rest }) => rest),
  };
}
