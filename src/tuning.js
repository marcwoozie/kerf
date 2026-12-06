import { projectSlug } from './paths.js';
import { summarizeAgents } from './agents.js';

// サブエージェントごとに「残す価値があるか」を判定する。
// 判定は実行記録から出せる目安だけを使い、理由と数値をそのまま返して画面で確かめられるようにする。
//   cut  … 消すか、使わない方がよい（使われていない／委任するほどの作業がない）
//   fix  … 定義を直す（手戻りが多い／失敗やツールエラーが多い）
//   tune … 調整すると効く（報告が長い／コンテキストが膨らむ）
//   ok   … 問題なし
//   few  … 実行回数が少なく判断できない
export const MIN_RUNS = 3;
export const LIMITS = {
  trivialToolCalls: 2, // ツール呼び出しの中央値がこれ以下なら、委任のオーバーヘッドの方が大きい
  rework: 0.25,
  success: 0.8,
  toolErrors: 0.1,
  reportChars: 8000,
  peakContext: 150_000,
};
// .kerfconfig の [thresholds] を判定用の値に読み替える
export function limitsFrom(th = {}) {
  return {
    trivialToolCalls: th.trivial_tool_calls ?? LIMITS.trivialToolCalls,
    rework: th.rework ?? LIMITS.rework,
    success: th.success ?? LIMITS.success,
    toolErrors: th.tool_errors ?? LIMITS.toolErrors,
    reportChars: th.report_chars ?? LIMITS.reportChars,
    peakContext: th.peak_context ?? LIMITS.peakContext,
  };
}
const LEVEL_ORDER = { cut: 0, fix: 1, tune: 2, few: 3, ok: 4 };
// 親の会話をそのまま引き継ぐので、コンテキストの大きさや起動コストを比べても意味がないもの
const INHERITS_CONTEXT = new Set(['fork']);

export function diagnoseAgents({ runs, items, projectDir, days = 30, thresholds, now = Date.now() }) {
  const limits = limitsFrom(thresholds);
  const slug = projectSlug(projectDir);
  const cutoff = new Date(now - days * 86400_000).toISOString();
  const recent = runs.filter((r) => !r.start || r.start >= cutoff);
  const defs = items.filter((i) => i.kind === 'agent');
  const defOf = (type) => defs.find((d) => d.name === type || d.shortName === type) || null;

  const types = new Set([...defs.map((d) => d.name), ...recent.filter((r) => r.slug === slug).map((r) => r.agentType)]);
  const out = [];
  for (const type of types) {
    const def = defOf(type);
    // プロジェクトの定義はこのリポジトリでの実行だけ、ユーザー／プラグインの定義はどこで使われても数える
    const scoped = recent.filter((r) => (r.agentType === type || (def && r.agentType === def.shortName)) && (!def || def.scope === 'project' ? r.slug === slug : true));
    const g = scoped.length ? summarizeAgents(scoped)[0] : null;
    out.push({ agentType: type, def, stats: g, ...(INHERITS_CONTEXT.has(type) ? { level: 'ok', reasons: [] } : judge(g, def, limits)) });
  }
  return out.sort((a, b) => LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level] || (b.stats?.runs || 0) - (a.stats?.runs || 0));
}

export function judge(g, def, limits = LIMITS) {
  const reasons = [];
  if (!g || g.runs === 0) {
    if (def && def.load !== 'off') reasons.push({ code: 'unused', level: 'cut', tokens: def.tokens });
    return { level: reasons.length ? 'cut' : 'few', reasons };
  }
  if (g.runs >= MIN_RUNS) {
    if (g.toolCallsP50 != null && g.toolCallsP50 <= limits.trivialToolCalls) reasons.push({ code: 'trivial', level: 'cut', value: g.toolCallsP50, extra: g.firstContextAvg });
    if (g.reworkRate != null && g.reworkRate >= limits.rework) reasons.push({ code: 'rework', level: 'fix', value: g.reworkRate });
    if (g.successRate != null && g.successRate < limits.success) reasons.push({ code: 'failing', level: 'fix', value: g.successRate });
    if (g.toolErrorRate != null && g.toolErrorRate >= limits.toolErrors) reasons.push({ code: 'toolErrors', level: 'fix', value: g.toolErrorRate });
  }
  if (g.reportCharsAvg != null && g.reportCharsAvg >= limits.reportChars) reasons.push({ code: 'longReport', level: 'tune', value: g.reportCharsAvg });
  if (g.peakContextAvg != null && g.peakContextAvg >= limits.peakContext) reasons.push({ code: 'heavy', level: 'tune', value: g.peakContextAvg });
  if (reasons.length) return { level: reasons.map((r) => r.level).sort((a, b) => LEVEL_ORDER[a] - LEVEL_ORDER[b])[0], reasons };
  return { level: g.runs < MIN_RUNS ? 'few' : 'ok', reasons };
}
