// 一覧で選んだ項目の詳細欄
import { html, Box, Text, theme, catColor, fmt, compact, rate, day, fmtMs, Bar } from './ui.js';
import { reasonValue } from '../todo.js';
import { splitSections } from '../analyze.js';
import { WINDOW } from '../effect.js';
import { LEVEL_COLOR, KV, Section } from './shared.js';

const clip = (s, n) => (s && s.length > n ? `${s.slice(0, n).trimEnd()}…` : s);

export function memoryDetail(i, t) {
  const preview = (i.contextText || '').split('\n').filter((l) => l.trim()).slice(0, 12);
  const hasSections = splitSections(i.contextText).length > 1;
  return html`<${Box} flexDirection="column">
    ${hasSections && html`<${Sections} item=${i} t=${t} limit=${14} first />`}
    ${hasSections && html`<${Box} height=${1} />`}
    <${KV} k=${t('memory.kind')} v=${t(`cat.${i.kind}`)} color=${catColor[i.kind]} />
    <${KV} k=${t('memory.scope')} v=${t(`scope.${i.scope}`)} />
    <${KV} k=${t('memory.load')} v=${t(`load.${i.load}`)} color=${i.load === 'startup' ? theme.accent : undefined} />
    <${KV} k=${t('common.tokens')} v=${fmt(i.tokens)} />
    <${KV} k=${t('memory.lines')} v=${fmt(i.lines)} />
    ${i.note?.startsWith('truncated:') && html`<${Text} color=${theme.yellow}>${t('memory.truncated', { n: i.note.split(':')[1] })}</${Text}>`}
    ${i.note && !i.note.startsWith('truncated:') && html`<${KV} k=${t('memory.appliesTo')} v=${i.note} />`}
    ${i.readOnly && html`<${Text} color=${theme.dim}>${t('common.readOnly')}</${Text}>`}
    ${!hasSections &&
    html`<${Section} title=${t('memory.preview')}>
      ${preview.map((l, n) => html`<${Text} key=${n} wrap="truncate-end" color=${/^#/.test(l.trim()) ? theme.accentSoft : undefined}>${l}</${Text}>`)}
    </${Section}>`}
  </${Box}>`;
}

// 見出しごとのトークン内訳。重い上位3つを強調し、どこを削ればよいかを示す
// byWeight なら重い順、そうでなければファイル内の順（多すぎるときは重いものだけ残す）
export function Sections({ item, t, limit, byWeight, first }) {
  // 実測が取れたファイルは、推定の比率で実測値を見出しに割り振る
  const all = splitSections(item.contextText).map((x) => ({ ...x, tokens: Math.round(x.tokens * (item.scale || 1)) }));
  const heavy = [...all].sort((a, b) => b.tokens - a.tokens);
  const top = new Set(heavy.slice(0, 3));
  const keep = new Set(heavy.slice(0, limit));
  const list = byWeight ? heavy.slice(0, limit) : all.filter((x) => keep.has(x));
  const max = Math.max(1, ...all.map((x) => x.tokens));
  return html`<${Box} flexDirection="column" marginTop=${first ? 0 : 1}>
    <${Text} color=${theme.dim} bold>${t('memory.sections', { n: all.length })}</${Text}>
    ${list.map(
      (x) => html`<${Box} key=${x.line}>
        <${Box} flexGrow=${1} flexShrink=${1} flexBasis=${0} overflow="hidden" marginRight=${1}>
          <${Text} wrap="truncate-end" color=${top.has(x) ? undefined : theme.dim} bold=${top.has(x)}>${byWeight ? '' : '  '.repeat(Math.max(0, x.level - 1))}${x.title || t('memory.intro')}</${Text}>
        </${Box}>
        <${Box} flexShrink=${0} marginRight=${1}><${Bar} value=${x.tokens} max=${max} width=${8} color=${top.has(x) ? theme.accent : theme.border} /></${Box}>
        <${Box} width=${6} flexShrink=${0} justifyContent="flex-end"><${Text} color=${top.has(x) ? theme.accent : theme.dim}>${fmt(x.tokens)}</${Text}></${Box}>
        <${Box} width=${6} flexShrink=${0} justifyContent="flex-end"><${Text} color=${theme.dim}>L${x.line}</${Text}></${Box}>
      </${Box}>`,
    )}
    ${list.length < all.length && html`<${Text} color=${theme.dim}>${t('memory.moreSections', { n: all.length - list.length })}</${Text}>`}
  </${Box}>`;
}

export function skillDetail(i, idle, t, scan, ui) {
  const u = i.usage || {};
  const plugin = i.plugin ? scan.plugins.find((p) => p.id === i.plugin) : null;
  return html`<${Box} flexDirection="column">
    <${Text} wrap="wrap" color=${theme.dim}>${clip(i.description, 240) || '—'}</${Text}>
    <${Box} flexDirection="column" marginTop=${1}>
      <${KV} k=${t('memory.kind')} v=${t(`cat.${i.kind}`)} color=${catColor[i.kind]} />
      <${KV} k=${t('memory.scope')} v=${plugin ? `${t('scope.plugin')} ${plugin.id}` : t(`scope.${i.scope}`)} />
      <${KV} k=${t('skills.listing')} v=${i.load === 'off' ? t('skills.hidden') : `${fmt(i.tokens)} ${t('common.tokens')}`} color=${i.load === 'off' ? theme.dim : theme.accent} />
      <${KV} k=${t('skills.body')} v=${`${fmt(i.fullTokens)} ${t('common.tokens')}`} />
      <${KV} k=${t('skills.uses')} v=${u.count ? `${fmt(u.count)}  (${t('skills.usesHere', { n: u.here })})` : t('common.never')} color=${idle ? theme.yellow : undefined} />
      <${KV} k=${t('skills.lastUsed')} v=${u.last ? day(u.last) : '—'} />
    </${Box}>
    ${idle && html`<${Box} marginTop=${1}><${Text} color=${theme.yellow}>● ${t('skills.idleNote', { days: ui.days })}</${Text}></${Box}>`}
    ${i.readOnly && html`<${Box} marginTop=${1}><${Text} color=${theme.dim}>${i.scope === 'plugin' ? `⧉ ${t('skills.pluginManaged', { plugin: i.plugin })}` : `☁ ${t('skills.syncedManaged')}`}</${Text}></${Box}>`}
    <${Section} title=${t('memory.path')}><${Text} wrap="truncate-start" color=${theme.dim}>${i.display}</${Text}></${Section}>
    <${Box} marginTop=${1}><${Text} color=${theme.dim} wrap="truncate-end">${t('skills.historyNote', { count: ui.transcripts, since: day(ui.since) })}</${Text}></${Box}>
  </${Box}>`;
}

export function agentDetail(g, diag, report, defs, t) {
  const tokRows = report.recent.filter((r) => r.agentType === g.agentType);
  const tk = tokRows.reduce((a, r) => ({ input: a.input + r.tokens.input, cacheRead: a.cacheRead + r.tokens.cacheRead, cacheWrite: a.cacheWrite + r.tokens.cacheWrite, output: a.output + r.tokens.output }), { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
  const tkTotal = tk.input + tk.cacheRead + tk.cacheWrite + tk.output || 1;
  const def = defs[g.agentType];
  const parts = [
    ['cacheRead', theme.blue],
    ['cacheWrite', theme.magenta],
    ['input', theme.yellow],
    ['output', theme.green],
  ];
  const corrected = tokRows.filter((r) => r.corrected && r.followUp).slice(0, 3);
  return html`<${Box} flexDirection="column">
    ${diag &&
    html`<${Box} flexDirection="column" marginBottom=${1}>
      <${Text} bold color=${LEVEL_COLOR[diag.level]}>● ${t(`verdict.${diag.level}`)}</${Text}>
      ${diag.reasons.map(
        (x) => html`<${Box} key=${x.code} flexDirection="column">
          <${Text} color=${LEVEL_COLOR[x.level]}>  ${t(`reason.${x.code}`)}  <${Text} bold>${x.code === 'unused' ? t('common.never') : reasonValue(x.code, x.value)}</${Text}></${Text}>
          <${Text} color=${theme.dim} wrap="wrap">  ${t(`advice.${x.code}`)}</${Text}>
        </${Box}>`,
      )}
      ${diag.level === 'few' && html`<${Text} color=${theme.dim}>  ${t('advice.few')}</${Text}>`}
    </${Box}>`}
    <${KV} k=${t('agents.runs')} v=${fmt(g.runs)} />
    <${KV} k=${t('agents.rework')} v=${g.runs ? `${rate(g.reworkRate)}  (${t('agents.retried')} ${rate(g.retryRate)} / ${t('agents.corrected')} ${rate(g.correctionRate)})` : '—'} color=${g.reworkRate >= 0.25 ? theme.yellow : undefined} />
    <${KV} k=${t('agents.success')} v=${rate(g.successRate)} color=${g.successRate != null && g.successRate < 0.9 ? theme.red : undefined} />
    <${KV} k=${t('agents.duration')} v=${`${fmtMs(g.durationP50)} / ${fmtMs(g.durationP90)}`} />
    <${KV} k=${t('agents.tokens')} v=${compact(g.tokensAvg)} />
    <${KV} k=${t('agents.output')} v=${compact(g.outputAvg)} />
    <${KV} k=${t('agents.peak')} v=${compact(g.peakContextAvg)} />
    <${KV} k=${t('agents.cache')} v=${rate(g.cacheHitRate)} />
    <${KV} k=${t('agents.startCost')} v=${compact(g.firstContextAvg)} />
    <${KV} k=${t('agents.report')} v=${g.reportCharsAvg != null ? `${compact(g.reportCharsAvg)} ${t('agents.chars')}` : '—'} />
    <${KV} k=${t('agents.toolCalls')} v=${g.toolCallsAvg ?? '—'} />
    <${KV} k=${t('agents.toolErrors')} v=${rate(g.toolErrorRate)} color=${g.toolErrorRate >= 0.05 ? theme.red : undefined} />
    <${KV} k=${t('agents.model')} v=${Object.keys(g.models).map((m) => m.replace(/^claude-/, '')).join(', ') || '—'} />
    ${def && html`<${KV} k=${t('agents.definition')} v=${`${fmt(def.tokens)} ${t('common.tokens')}`} />`}
    ${tokRows.length > 0 &&
    html`<${Section} title=${t('agents.tokenMix')}>
      <${Text}>${parts.map(([k, c]) => html`<${Text} key=${k} color=${c}>${'█'.repeat(Math.max(tk[k] > 0 ? 1 : 0, Math.round((tk[k] / tkTotal) * 30)))}</${Text}>`)}</${Text}>
      <${Text}>${parts.map(([k, c]) => html`<${Text} key=${k}><${Text} color=${c}>■</${Text}><${Text} color=${theme.dim}> ${t(`agents.mix.${k}`)} ${rate(tk[k] / tkTotal)}  </${Text}></${Text}>`)}</${Text}>
    </${Section}>`}
    ${corrected.length > 0 &&
    html`<${Section} title=${t('agents.followUps')}>
      ${corrected.map((r) => html`<${Text} key=${r.id} color=${theme.yellow} wrap="truncate-end">↩ ${r.followUp.replace(/\s+/g, ' ')}</${Text}>`)}
    </${Section}>`}
    ${g.topTools.length > 0 && html`<${Section} title=${t('agents.topTools')}><${Text} wrap="wrap">${g.topTools.map(([n, c]) => `${n} ${c}`).join('   ')}</${Text}></${Section}>`}
    <${Section} title=${t('agents.recent')}>
      ${tokRows.slice(0, 6).map(
        (r) => html`<${Box} key=${r.id}>
          <${Box} width=${12} flexShrink=${0}><${Text} color=${theme.dim}>${r.start ? r.start.slice(5, 16).replace('T', ' ') : '—'}</${Text}></${Box}>
          <${Box} width=${8} flexShrink=${0} justifyContent="flex-end" marginRight=${1}><${Text}>${fmtMs(r.durationMs)}</${Text}></${Box}>
          <${Box} width=${2} flexShrink=${0}><${Text} color=${theme.yellow}>${r.corrected ? '↩' : r.retried ? '↻' : ' '}</${Text}></${Box}>
          <${Box} flexGrow=${1} overflow="hidden"><${Text} wrap="truncate-end" color=${r.status === 'completed' ? undefined : theme.yellow}>${r.description}</${Text}></${Box}>
        </${Box}>`,
      )}
    </${Section}>
  </${Box}>`;
}

// ---- 変更の効果（履歴タブ） ----

const VERDICT_COLOR = { better: theme.green, worse: theme.red, same: theme.dim, none: theme.dim };
const effectValue = (m, v) => (v == null ? '—' : m.pct ? rate(v) : m.key === 'corrections' || m.key === 'compactions' ? v.toFixed(1) : compact(Math.round(v)));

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
export const EFFECT_COLOR = { ...VERDICT_COLOR, pending: theme.dim };

export function effectDetail(effects, t) {
  if (!effects?.length) return null;
  const days = effects[0].days < 1 ? t('effect.underDay') : t('effect.days', { n: Math.round(effects[0].days) });
  return html`<${Section} title=${t('effect.title', { before: WINDOW, after: days })}>
    ${effects.map(
      (e, i) => html`<${Box} key=${i} flexDirection="column" marginBottom=${1}>
        <${Box}>
          <${Text} bold>${e.kind === 'agent' ? t('effect.agent', { name: e.name }) : t('effect.memory')}</${Text}>
          <${Text} color=${theme.dim}>  ${t(`effect.count.${e.unit}`, { before: e.before, after: e.after })}</${Text}>
        </${Box}>
        ${!e.before
          ? html`<${Text} color=${theme.dim}>${t('effect.noBefore')}</${Text}>`
          : !e.ready
            ? html`<${Text} color=${theme.dim}>${t(`effect.pending.${e.unit}`, { n: e.need })}</${Text}>`
            : e.metrics.map(
                (m) => html`<${Box} key=${m.key}>
                  <${Box} width=${20}><${Text} color=${theme.dim}>${t(`effect.m.${m.key}`)}</${Text}></${Box}>
                  <${Box} flexGrow=${1}><${Text} wrap="truncate-end">${effectValue(m, m.before)} → ${effectValue(m, m.after)}</${Text}></${Box}>
                  <${Text} color=${VERDICT_COLOR[m.verdict]}>${m.verdict === 'none' ? '' : t(`effect.v.${m.verdict}`)}</${Text}>
                </${Box}>`,
              )}
      </${Box}>`,
    )}
    <${Text} color=${theme.dim} wrap="wrap">${t('effect.note')}</${Text}>
  </${Section}>`;
}
