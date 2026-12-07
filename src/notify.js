import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { discover } from './discover.js';
import { measure, summarize } from './analyze.js';
import { kerfHome, projectSlug } from './paths.js';
import { readText, writeFileAtomic } from './fsutil.js';
import { readHistory } from './actions.js';
import { changeEffects, formatMetric } from './effect.js';

// Claude Code の SessionStart フックから呼ばれる通知（kerf notify）。
// セッションの開始を待たせないように、その場では軽いことだけをする。
//   - リポジトリの起動時トークンを推定で数えて日ごとに記録し、1週間前より大きく増えていれば知らせる
//   - 前回までに用意しておいた「変更の効果が出た」通知を出す
// 会話記録を読む前後比較は重いので、切り離したプロセス（kerf notify --refresh）で計算して次回に回す。
// 出力は JSON の systemMessage だけにする。普通の文字列を出すと Claude のコンテキストに入ってしまう。

const DAY = 86400_000;
const KEEP_DAYS = 60;
const REFRESH_EVERY = 6 * 3600_000;

const statePath = () => path.join(kerfHome(), 'notify.json');
const localDay = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

async function readState() {
  try {
    return JSON.parse((await readText(statePath())) || '{}');
  } catch {
    return {};
  }
}
async function writeState(state) {
  await fs.mkdir(kerfHome(), { recursive: true });
  await writeFileAtomic(statePath(), JSON.stringify(state));
}

// 1週間以上前で一番新しい記録。なければ1日以上前で一番古い記録
function baseline(daily, today) {
  const days = Object.keys(daily).filter((d) => d < today).sort();
  const weekAgo = localDay(Date.parse(`${today}T12:00:00`) - 7 * DAY);
  const old = days.filter((d) => d <= weekAgo);
  const day = old.length ? old.at(-1) : days[0];
  return day ? { day, tokens: daily[day] } : null;
}

// セッション開始時の処理。知らせることがあれば1行ずつの配列で返す
export async function notifyStart(cwd, t, { minIncrease = 1000, now = Date.now(), spawnRefresh = true } = {}) {
  const { items, project } = await discover(cwd);
  measure(items);
  const tokens = summarize(items).startup;
  const slug = projectSlug(project.dir);
  const state = await readState();
  const repo = ((state.repos ||= {})[slug] ||= { daily: {} });
  const today = localDay(now);
  const lines = [];

  const base = baseline(repo.daily, today);
  // 一度知らせたら、そこからさらに増えるまでは黙る
  const from = Math.max(base?.tokens ?? Infinity, repo.notifiedTokens ?? -Infinity);
  if (base && tokens - from >= minIncrease) {
    const days = Math.round((Date.parse(`${today}T12:00:00`) - Date.parse(`${base.day}T12:00:00`)) / DAY);
    lines.push(t('notify.grew', { days, delta: (tokens - base.tokens).toLocaleString('en-US'), tokens: tokens.toLocaleString('en-US') }));
    repo.notifiedTokens = tokens;
  } else if (repo.notifiedTokens != null && tokens < repo.notifiedTokens) {
    // 減ったら、次に増えたときにまた知らせられるようにする
    repo.notifiedTokens = tokens;
  }
  repo.daily[today] = tokens;
  for (const d of Object.keys(repo.daily)) if (d < localDay(now - KEEP_DAYS * DAY)) delete repo.daily[d];

  // 裏で用意しておいた効果の通知
  const notices = (state.notices ||= []).filter((n) => n.slug === slug);
  lines.push(...notices.map((n) => n.text));
  state.notices = state.notices.filter((n) => n.slug !== slug);

  const refresh = spawnRefresh && (!repo.refreshedAt || now - repo.refreshedAt > REFRESH_EVERY);
  if (refresh) repo.refreshedAt = now;
  await writeState(state);
  if (refresh) startRefresh(project.dir, t('cli.langCode'));
  return lines;
}

// 通知の文言は裏の処理で作るので、言語をそろえて渡す
function startRefresh(dir, lang) {
  try {
    const bin = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'kerf.js');
    spawn(process.execPath, [bin, 'notify', '--refresh', dir, '--lang', lang], { detached: true, stdio: 'ignore' }).unref();
  } catch {}
}

// 前後比較の結果が新しく出た変更を探して、次のセッション開始時の通知を用意する（kerf notify --refresh）
// usage と runs を渡せばそれを使う（テスト用）。なければ会話記録を読む
export async function refreshNotices(dir, t, { now = Date.now(), usage, runs } = {}) {
  const slug = projectSlug(dir);
  const history = (await readHistory()).filter((h) => h.project && projectSlug(h.project) === slug);
  if (!history.length) return [];
  if (!usage || !runs) {
    const { scanUsage } = await import('./usage.js');
    const { scanAgentRuns } = await import('./agents.js');
    [usage, runs] = await Promise.all([usage || scanUsage(), runs || scanAgentRuns()]);
  }
  const state = await readState();
  const reported = (state.reported ||= {});
  const added = [];
  for (const h of history)
    for (const e of changeEffects(h, { runs, usage, now })) {
      const key = `${h.id}:${e.kind}:${e.name || ''}`;
      if (!e.ready || reported[key]) continue;
      reported[key] = now;
      const moved = e.metrics.filter((m) => m.verdict === 'better' || m.verdict === 'worse');
      const detail = moved.length
        ? moved.map((m) => `${t(`effect.m.${m.key}`)} ${formatMetric(m, m.before)} → ${formatMetric(m, m.after)}`).join(t('notify.sep'))
        : t('notify.noChange');
      const what = e.kind === 'agent' ? t('notify.agent', { name: e.name }) : t('notify.memory');
      added.push({ slug, text: t('notify.effect', { what, detail }) });
    }
  (state.notices ||= []).push(...added);
  await writeState(state);
  return added.map((n) => n.text);
}
