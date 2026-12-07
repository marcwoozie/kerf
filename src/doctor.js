import { spawnSync } from 'node:child_process';
import { discover } from './discover.js';
import { measure } from './analyze.js';
import { claudeContext, applyContext } from './context.js';
import { scanUsage } from './usage.js';
import { scanAgentRuns } from './agents.js';
import { projectSlug } from './paths.js';

// kerf は Claude Code の非公開の形式（会話記録、サブエージェントのファイル、/context の表）を読んでいる。
// 形式が変わると黙って数字が狂うので、読めているかをまとめて確かめる。
// 各項目は ok / warn / fail と、確かめた数字を返す。
export async function runDoctor(projectDir) {
  const checks = [];
  const add = (id, level, vars = {}) => checks.push({ id, level, vars });

  // claude コマンド
  let version = null;
  try {
    const r = spawnSync(process.env.KERF_CLAUDE_BIN || 'claude', ['--version'], { encoding: 'utf8', timeout: 10000 });
    if (r.status === 0) version = r.stdout.trim().split('\n')[0];
  } catch {}
  add('claude', version ? 'ok' : 'warn', { version: version || '—' });

  // /context と、kerf が見つけたものの突き合わせ
  const found = await discover(projectDir);
  measure(found.items);
  const ctx = version ? await claudeContext(projectDir) : null;
  if (!ctx) add('context', version ? 'fail' : 'warn');
  else {
    const listed = ctx.memory.size + ctx.skills.size + ctx.agents.size;
    const { matched } = applyContext(found.items, ctx);
    const builtIns = [...ctx.skills.values()].filter((s) => /^built-in$/i.test(s.source)).length;
    // /context にあるのに kerf が見つけていないもの（組み込みスキルは kerf の対象外なので除く）
    const missing = listed - builtIns - matched;
    add('context', listed ? 'ok' : 'fail', { listed, matched });
    add('discovery', missing > 0 ? 'warn' : 'ok', { missing });
  }

  // 会話記録
  const usage = await scanUsage();
  const proj = usage.projects.find((p) => p.slug === projectSlug(projectDir));
  const act = proj?.activity;
  const turns = act ? Object.values(act.daily).reduce((a, d) => a + d.turns, 0) : 0;
  add('transcripts', usage.transcripts ? 'ok' : 'warn', { files: usage.transcripts });
  if (proj) {
    add('usage', turns ? 'ok' : 'fail', { turns, sessions: proj.sessions });
    add('prompts', act.prompts.length ? 'ok' : 'warn', { n: act.prompts.length });
    add('compactions', 'ok', { n: act.compactions.length });
  } else add('project', 'warn');

  // サブエージェント: 親の呼び出しと子の記録が結び付いているか
  const runs = await scanAgentRuns();
  const mine = runs.filter((r) => r.slug === projectSlug(projectDir));
  if (mine.length) {
    const linked = mine.filter((r) => r.turns != null && r.status !== 'unknown').length;
    const rate = linked / mine.length;
    add('agents', rate >= 0.8 ? 'ok' : rate >= 0.5 ? 'warn' : 'fail', { runs: mine.length, pct: `${Math.round(rate * 100)}%` });
  } else add('agents', 'ok', { runs: 0, pct: '—' });

  return checks;
}
