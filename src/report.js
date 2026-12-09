import { scanProject } from './scan.js';
import { scanUsage, localDay } from './usage.js';
import { scanAgentRuns } from './agents.js';
import { diagnoseAgents } from './tuning.js';
import { readHistory } from './actions.js';
import { changeEffects, effectSummary, formatMetric, WINDOW } from './effect.js';
import { CATEGORIES, splitSections } from './analyze.js';
import { reasonValue } from './todo.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { projectSlug, tildify } from './paths.js';

const VERSION = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8')).version;

// kerf report: 起動時コンテキストの内訳、使用量の推移、サブエージェントの判定、変更履歴と効果を
// 1つのファイルにまとめる。HTML は依存なしで開けるように、グラフもインライン SVG で描く

const DAY = 86400_000;
export const FORMATS = ['html', 'markdown'];

// 会話記録などを読み込んで、描画に使う形にまとめる
export async function collectReport(dir, { days = 30, thresholds = {}, measure = 'claude', usage, runs, history, onProgress, now = Date.now() } = {}) {
  usage ||= await scanUsage({ onProgress });
  const scan = await scanProject(dir, { usage, days, thresholds, measure });
  runs ||= await scanAgentRuns();
  history ||= await readHistory();
  const diagnoses = diagnoseAgents({ runs, items: scan.items, projectDir: dir, days, thresholds, now });
  const slug = projectSlug(dir);
  // 履歴は古い順に番号を振り、グラフの目印と対応させる
  const changes = history
    .filter((h) => h.project && projectSlug(h.project) === slug)
    .reverse()
    .map((h, i) => {
      const effects = changeEffects(h, { runs, usage, now });
      return { no: i + 1, h, effects, summary: h.restoredAt ? 'restored' : effectSummary(effects) };
    })
    .reverse();
  return buildReport({ scan, diagnoses, changes, days, now });
}

export function buildReport({ scan, diagnoses, changes, days, now = Date.now() }) {
  const startupItems = scan.items.filter((i) => i.load === 'startup').sort((a, b) => b.tokens - a.tokens);
  // CLAUDE.md などは見出しごとに分ける。実測が取れたファイルは推定の比率で実測値を割り振る
  const sections = scan.items
    .filter((i) => i.group === 'memory' && i.load === 'startup')
    .map((i) => ({ item: i, list: splitSections(i.contextText).map((x) => ({ ...x, tokens: Math.round(x.tokens * (i.scale || 1)) })) }))
    .filter((x) => x.list.length > 1)
    .sort((a, b) => b.item.tokens - a.item.tokens);
  // 記録のない日も 0 で埋めて、日付の間隔をそろえる
  const byDay = Object.fromEntries((scan.activity?.daily || []).map((d) => [d.day, d]));
  const daily = [];
  for (let k = days - 1; k >= 0; k--) {
    const day = localDay(now - k * DAY);
    daily.push(byDay[day] || { day, main: 0, sub: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, turns: 0, sessions: 0, compactions: 0 });
  }
  const sum = (k) => daily.reduce((a, d) => a + (d[k] || 0), 0);
  return {
    generatedAt: new Date(now).toISOString(),
    project: scan.project,
    measured: scan.measured,
    days,
    startup: scan.summary.startup,
    categories: CATEGORIES.map((k) => ({ key: k, ...scan.summary.byCategory[k] })).filter((c) => c.startup > 0),
    startupItems,
    sections,
    daily,
    totals: { sessions: sum('sessions'), turns: sum('turns'), tokens: sum('main') + sum('sub'), compactions: sum('compactions') },
    agents: diagnoses,
    changes,
  };
}

export function renderReport(r, t, format = 'html') {
  return format === 'markdown' ? renderMarkdown(r, t) : renderHtml(r, t);
}

// ---- 共通 -------------------------------------------------------------

const fmt = (n) => Number(n || 0).toLocaleString('en-US');
const compact = (n) => (n == null ? '—' : n < 1000 ? String(Math.round(n)) : Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(n).toLowerCase());
const rate = (v) => (v == null ? '—' : `${Math.round(v * 100)}%`);
const fmtMs = (ms) => (ms == null ? '—' : ms < 60_000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60_000)}m${String(Math.round((ms % 60_000) / 1000)).padStart(2, '0')}s`);
const when = (iso) => (iso ? iso.slice(0, 16).replace('T', ' ') : '—');
const itemName = (i) => (i.group === 'skills' ? i.name : tildify(i.path || i.display));
const changeFiles = (h) => [...(h.files || []).map((f) => tildify(f.path)), ...(h.trashed || []).map((x) => tildify(x.from))];
const reasonText = (x, t) => `${t(`reason.${x.code}`)} ${x.code === 'unused' ? t('common.never') : reasonValue(x.code, x.value)}`;
const summaryLabel = (s, t) => (s === 'restored' ? t('history.restored') : s ? t(`effect.row.${s}`) : '');

function kpis(r, t) {
  return [
    { label: t('report.kpi.startup'), value: fmt(r.startup), note: r.measured ? t('common.measured') : t('common.estimate'), accent: true },
    { label: t('usage.startupLoad'), value: compact(r.startup * r.totals.turns), note: `${fmt(r.startup)} × ${fmt(r.totals.turns)} ${t('usage.turns')}` },
    { label: t('usage.sessions'), value: fmt(r.totals.sessions), note: `${compact(r.totals.tokens)} ${t('common.tokens')}` },
    { label: t('usage.compactions'), value: fmt(r.totals.compactions), warn: r.totals.compactions > 0 },
    { label: t('report.kpi.agentRuns'), value: fmt(r.agents.reduce((a, d) => a + (d.stats?.runs || 0), 0)), note: t('report.kpi.agentTypes', { n: r.agents.length }) },
  ];
}

// ---- Markdown -----------------------------------------------------------

const mdCell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
const mdTable = (head, rows, align = []) =>
  [`| ${head.map(mdCell).join(' | ')} |`, `|${head.map((_, i) => (align[i] === 'r' ? ' ---: ' : ' --- ')).join('|')}|`, ...rows.map((row) => `| ${row.map(mdCell).join(' | ')} |`)].join('\n');
const mdBar = (v, max, len = 20) => '█'.repeat(Math.round((v / (max || 1)) * len)).padEnd(len, '·');

function renderMarkdown(r, t) {
  const out = [];
  out.push(`# kerf ${t('report.title')}: ${r.project.display}`, '');
  out.push(`${t('report.generated', { at: when(r.generatedAt) })} · ${t('report.period', { days: r.days })}`, '');
  out.push(mdTable(kpis(r, t).map((k) => k.label), [kpis(r, t).map((k) => (k.note ? `**${k.value}** (${k.note})` : `**${k.value}**`))]), '');

  out.push(`## ${t('report.startup.title')}`, '');
  const max = Math.max(1, ...r.categories.map((c) => c.startup));
  out.push(mdTable([t('memory.kind'), t('common.tokens'), '', t('report.count')], r.categories.map((c) => [t(`cat.${c.key}`), fmt(c.startup), `\`${mdBar(c.startup, max)}\``, c.count]), ['', 'r', '', 'r']), '');
  out.push(`### ${t('report.startup.top')}`, '');
  out.push(mdTable([t('report.item'), t('memory.kind'), t('memory.scope'), t('common.tokens')], r.startupItems.slice(0, 20).map((i) => [itemName(i), t(`cat.${i.kind}`), t(`scope.${i.scope}`), fmt(i.tokens)]), ['', '', '', 'r']), '');
  for (const s of r.sections) {
    out.push(`### ${t('report.startup.sections', { file: tildify(s.item.path) })}`, '');
    out.push(mdTable([t('report.heading'), t('report.line'), t('common.tokens')], s.list.map((x) => [`${'  '.repeat(Math.max(0, x.level - 1))}${x.title || t('memory.intro')}`, `L${x.line}`, fmt(x.tokens)]), ['', 'r', 'r']), '');
  }

  out.push(`## ${t('report.usage.title')}`, '');
  const active = r.daily.filter((d) => d.sessions || d.turns);
  if (!active.length) out.push(t('usage.none'), '');
  else
    out.push(
      mdTable(
        [t('usage.day'), t('usage.sessions'), t('usage.turns'), t('common.tokens'), t('usage.compactions')],
        active.map((d) => [d.day, fmt(d.sessions), fmt(d.turns), compact(d.main + d.sub), d.compactions || '']),
        ['', 'r', 'r', 'r', 'r'],
      ),
      '',
    );

  out.push(`## ${t('report.agents.title')}`, '');
  if (!r.agents.length) out.push(t('agents.none'), '');
  else {
    out.push(
      mdTable(
        [t('agents.type'), t('agents.verdict'), t('agents.runs'), t('agents.success'), t('agents.rework'), t('agents.toolErrors'), t('agents.duration'), t('agents.tokens'), t('agents.peak'), t('reason.longReport')],
        r.agents.map((d) => {
          const g = d.stats;
          return [d.agentType, t(`verdict.${d.level}`), g?.runs ?? 0, rate(g?.successRate), rate(g?.reworkRate), rate(g?.toolErrorRate), g ? `${fmtMs(g.durationP50)} / ${fmtMs(g.durationP90)}` : '—', compact(g?.tokensAvg), compact(g?.peakContextAvg), compact(g?.reportCharsAvg)];
        }),
        ['', '', 'r', 'r', 'r', 'r', 'r', 'r', 'r', 'r'],
      ),
      '',
    );
    for (const d of r.agents.filter((x) => x.reasons.length)) {
      out.push(`### ${d.agentType} — ${t(`verdict.${d.level}`)}`, '');
      for (const x of d.reasons) out.push(`- **${reasonText(x, t)}** — ${t(`advice.${x.code}`)}`);
      out.push('');
    }
  }

  out.push(`## ${t('report.history.title')}`, '');
  if (!r.changes.length) out.push(t('history.none'), '');
  for (const c of r.changes) {
    out.push(`### #${c.no} ${when(c.h.ts)} ${t(`op.${c.h.op}`)}${c.summary ? ` — ${summaryLabel(c.summary, t)}` : ''}`, '');
    for (const f of changeFiles(c.h)) out.push(`- \`${f}\``);
    out.push('');
    for (const e of c.effects) {
      out.push(`**${e.kind === 'agent' ? t('effect.agent', { name: e.name }) : t('effect.memory')}** (${t(`effect.count.${e.unit}`, { before: e.before, after: e.after })})`, '');
      if (!e.before) out.push(t('effect.noBefore'), '');
      else if (!e.ready) out.push(t(`effect.pending.${e.unit}`, { n: e.need }), '');
      else
        out.push(
          mdTable(
            [t('report.metric'), t('report.before'), t('report.after'), ''],
            e.metrics.map((m) => [t(`effect.m.${m.key}`), formatMetric(m, m.before), formatMetric(m, m.after), m.verdict === 'none' ? '' : t(`effect.v.${m.verdict}`)]),
            ['', 'r', 'r', ''],
          ),
          '',
        );
    }
  }
  if (r.changes.some((c) => c.effects.length)) out.push(`> ${t('effect.note')}`, '');
  return out.join('\n');
}

// ---- HTML ---------------------------------------------------------------

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
const pctOf = (v, max) => `${Math.max(0, Math.min(100, (v / (max || 1)) * 100)).toFixed(1)}%`;
const bar = (v, max, cls = '') => `<span class="bar ${cls}"><span style="width:${pctOf(v, max)}"></span></span>`;
const badge = (level, text) => `<span class="badge ${level}">${esc(text)}</span>`;

// 日ごとのトークンの棒グラフ。自動要約のあった日に点、kerf で変更した日に番号付きの縦線を引く
function usageChart(r, t) {
  const W = 760;
  const H = 230;
  const pad = { l: 44, r: 8, t: 32, b: 26 };
  const pw = W - pad.l - pad.r;
  const ph = H - pad.t - pad.b;
  const n = r.daily.length;
  const bw = pw / n;
  const max = Math.max(1, ...r.daily.map((d) => d.main + d.sub));
  const y = (v) => pad.t + ph - (v / max) * ph;
  const out = [];
  for (const f of [0, 0.5, 1]) {
    const yy = y(max * f).toFixed(1);
    out.push(`<line class="grid" x1="${pad.l}" x2="${W - pad.r}" y1="${yy}" y2="${yy}"/><text class="axis" x="${pad.l - 6}" y="${yy}" dy="0.32em" text-anchor="end">${compact(max * f)}</text>`);
  }
  r.daily.forEach((d, i) => {
    const x = pad.l + i * bw;
    const v = d.main + d.sub;
    const tip = `${d.day}  ${fmt(v)} ${t('common.tokens')} · ${d.sessions} ${t('usage.sessions')} · ${d.turns} ${t('usage.turns')}${d.compactions ? ` · ${t('usage.compactions')} ${d.compactions}` : ''}`;
    // 隙間にもカーソルを合わせられるように、透明な列を下に敷く
    out.push(`<g><title>${esc(tip)}</title><rect class="hit" x="${x.toFixed(1)}" y="${pad.t}" width="${bw.toFixed(1)}" height="${ph}"/>`);
    if (v) out.push(`<rect class="col" x="${(x + bw * 0.15).toFixed(1)}" y="${y(v).toFixed(1)}" width="${(bw * 0.7).toFixed(1)}" height="${(pad.t + ph - y(v)).toFixed(1)}" rx="1.5"/>`);
    if (d.compactions) out.push(`<circle class="comp" cx="${(x + bw / 2).toFixed(1)}" cy="${(y(v) - 6).toFixed(1)}" r="3"/>`);
    out.push('</g>');
    if (i % 7 === (n - 1) % 7) out.push(`<text class="axis" x="${(x + bw / 2).toFixed(1)}" y="${H - 8}" text-anchor="middle">${d.day.slice(5)}</text>`);
  });
  const index = Object.fromEntries(r.daily.map((d, i) => [d.day, i]));
  for (const c of r.changes) {
    const i = index[localDay(c.h.ts)];
    if (i == null || c.h.op === 'restore' || c.h.restoredAt) continue;
    const x = (pad.l + i * bw + bw / 2).toFixed(1);
    out.push(`<g class="mark"><title>${esc(`#${c.no} ${when(c.h.ts)} ${t(`op.${c.h.op}`)}`)}</title><line x1="${x}" x2="${x}" y1="${pad.t - 14}" y2="${pad.t + ph}"/><text x="${x}" y="${pad.t - 18}" text-anchor="middle">#${c.no}</text></g>`);
  }
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(t('report.usage.title'))}"><defs><linearGradient id="colg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" class="g0"/><stop offset="1" class="g1"/></linearGradient></defs>${out.join('')}</svg>
    <div class="legend"><span><i class="sw col"></i>${esc(t('report.usage.tokens'))}</span><span><i class="sw comp"></i>${esc(t('usage.compactions'))}</span><span><i class="sw mark"></i>${esc(t('report.usage.change'))}</span></div>`;
}

function startupSection(r, t) {
  const total = r.categories.reduce((a, c) => a + c.startup, 0);
  const stack = r.categories.map((c) => `<span class="seg c-${c.key}" style="width:${pctOf(c.startup, total)}" title="${esc(`${t(`cat.${c.key}`)} ${fmt(c.startup)}`)}"></span>`).join('');
  const legend = r.categories
    .map((c) => `<li><i class="sw c-${c.key}"></i><span>${esc(t(`cat.${c.key}`))}</span><b>${fmt(c.startup)}</b><small>${c.startup / total < 0.01 ? '<1%' : `${Math.round((c.startup / total) * 100)}%`}</small></li>`)
    .join('');
  const top = r.startupItems.slice(0, 20);
  const max = Math.max(1, ...top.map((i) => i.tokens));
  const rows = top
    .map((i) => `<tr><td class="name" title="${esc(itemName(i))}">${esc(itemName(i))}</td><td><span class="tag c-${i.kind}">${esc(t(`cat.${i.kind}`))}</span></td><td class="muted">${esc(t(`scope.${i.scope}`))}</td><td class="barcell">${bar(i.tokens, max, `c-${i.kind}`)}</td><td class="num">${fmt(i.tokens)}</td></tr>`)
    .join('');
  const sections = r.sections
    .map((s) => {
      const heavy = new Set([...s.list].sort((a, b) => b.tokens - a.tokens).slice(0, 3));
      const smax = Math.max(1, ...s.list.map((x) => x.tokens));
      const srows = s.list
        .map((x) => `<tr class="${heavy.has(x) ? 'heavy' : ''}"><td class="name" style="padding-left:${0.5 + Math.max(0, x.level - 1)}rem">${esc(x.title || t('memory.intro'))}</td><td class="barcell">${bar(x.tokens, smax, heavy.has(x) ? '' : 'soft')}</td><td class="num">${fmt(x.tokens)}</td><td class="num muted">L${x.line}</td></tr>`)
        .join('');
      return `<details><summary><span>${esc(t('report.startup.sections', { file: tildify(s.item.path) }))}</span><b>${fmt(s.item.tokens)}</b></summary><div class="scroll"><table><tbody>${srows}</tbody></table></div></details>`;
    })
    .join('');
  return `<section id="startup">${heading('01', t('report.startup.title'))}
    <div class="stack">${stack}</div><ul class="cats">${legend}</ul>
    <h3>${esc(t('report.startup.top'))}</h3>
    <div class="scroll"><table><thead><tr><th>${esc(t('report.item'))}</th><th>${esc(t('memory.kind'))}</th><th>${esc(t('memory.scope'))}</th><th></th><th class="num">${esc(t('common.tokens'))}</th></tr></thead><tbody>${rows}</tbody></table></div>
    ${sections}</section>`;
}

function agentsSection(r, t) {
  if (!r.agents.length) return `<section id="agents">${heading('03', t('report.agents.title'))}<p class="empty">${esc(t('agents.none'))}</p></section>`;
  const counts = ['cut', 'fix', 'tune', 'ok', 'few'].map((l) => [l, r.agents.filter((d) => d.level === l).length]).filter(([, n]) => n);
  const rows = r.agents
    .map((d) => {
      const g = d.stats;
      const warn = (bad) => (bad ? ' class="num warn"' : ' class="num"');
      return `<tr><td class="name">${esc(d.agentType)}</td><td>${badge(d.level, t(`verdict.${d.level}`))}</td><td class="num">${fmt(g?.runs)}</td>
        <td${warn(g?.successRate != null && g.successRate < 0.9)}>${rate(g?.successRate)}</td><td${warn(d.reasons.some((x) => x.code === 'rework'))}>${rate(g?.reworkRate)}</td>
        <td${warn(d.reasons.some((x) => x.code === 'toolErrors'))}>${rate(g?.toolErrorRate)}</td><td class="num">${g ? `${fmtMs(g.durationP50)} / ${fmtMs(g.durationP90)}` : '—'}</td>
        <td class="num">${compact(g?.tokensAvg)}</td><td${warn(d.reasons.some((x) => x.code === 'heavy'))}>${compact(g?.peakContextAvg)}</td><td${warn(d.reasons.some((x) => x.code === 'longReport'))}>${compact(g?.reportCharsAvg)}</td>
        <td class="muted">${g?.last ? g.last.slice(0, 10) : '—'}</td></tr>`;
    })
    .join('');
  const cards = r.agents
    .filter((d) => d.reasons.length)
    .map(
      (d) => `<div class="card ${d.level}"><div class="card-h"><b>${esc(d.agentType)}</b>${badge(d.level, t(`verdict.${d.level}`))}${d.def?.path ? `<code>${esc(tildify(d.def.path))}</code>` : ''}</div>
        <ul>${d.reasons.map((x) => `<li><span class="badge ${x.level}">${esc(reasonText(x, t))}</span> ${esc(t(`advice.${x.code}`))}</li>`).join('')}</ul></div>`,
    )
    .join('');
  return `<section id="agents">${heading('03', t('report.agents.title'))}
    <p class="chips">${counts.map(([l, n]) => `${badge(l, t(`verdict.${l}`))} ${n}`).join('&emsp;')}</p>
    <div class="scroll"><table><thead><tr><th>${esc(t('agents.type'))}</th><th>${esc(t('agents.verdict'))}</th><th class="num">${esc(t('agents.runs'))}</th><th class="num">${esc(t('agents.success'))}</th><th class="num">${esc(t('agents.rework'))}</th><th class="num">${esc(t('agents.toolErrors'))}</th><th class="num">${esc(t('agents.duration'))}</th><th class="num">${esc(t('agents.tokens'))}</th><th class="num">${esc(t('agents.peak'))}</th><th class="num">${esc(t('reason.longReport'))}</th><th>${esc(t('skills.lastUsed'))}</th></tr></thead><tbody>${rows}</tbody></table></div>
    ${cards ? `<h3>${esc(t('report.agents.needsWork'))}</h3><div class="cards">${cards}</div>` : ''}
    <p class="note">${esc(t('report.agents.note'))}</p></section>`;
}

function historySection(r, t) {
  if (!r.changes.length) return `<section id="history">${heading('04', t('report.history.title'))}<p class="empty">${esc(t('history.none'))}</p></section>`;
  const level = { better: 'ok', worse: 'cut', same: 'few', pending: 'few', restored: 'fix' };
  const items = r.changes
    .map((c) => {
      const effects = c.effects
        .map((e) => {
          const head = `<div class="eff-h"><b>${esc(e.kind === 'agent' ? t('effect.agent', { name: e.name }) : t('effect.memory'))}</b><span class="muted">${esc(t(`effect.count.${e.unit}`, { before: e.before, after: e.after }))}</span></div>`;
          if (!e.before) return `<div class="eff">${head}<p class="muted">${esc(t('effect.noBefore'))}</p></div>`;
          if (!e.ready) return `<div class="eff">${head}<p class="muted">${esc(t(`effect.pending.${e.unit}`, { n: e.need }))}</p></div>`;
          const rows = e.metrics
            .map((m) => `<tr><td>${esc(t(`effect.m.${m.key}`))}</td><td class="num">${esc(formatMetric(m, m.before))}</td><td class="arrow">→</td><td class="num">${esc(formatMetric(m, m.after))}</td><td>${m.verdict === 'none' ? '' : `<span class="v ${m.verdict}">${esc(t(`effect.v.${m.verdict}`))}</span>`}</td></tr>`)
            .join('');
          return `<div class="eff">${head}<table class="metrics"><tbody>${rows}</tbody></table></div>`;
        })
        .join('');
      const span = c.effects[0] ? t('effect.title', { before: WINDOW, after: c.effects[0].days < 1 ? t('effect.underDay') : t('effect.days', { n: Math.round(c.effects[0].days) }) }) : '';
      return `<li class="change${c.h.restoredAt || c.h.op === 'restore' ? ' undone' : ''}"><div class="change-h"><span class="no">#${c.no}</span><time>${esc(when(c.h.ts))}</time><b>${esc(t(`op.${c.h.op}`))}</b>${c.summary ? badge(level[c.summary], summaryLabel(c.summary, t)) : ''}</div>
        <ul class="files">${changeFiles(c.h).map((f) => `<li><code>${esc(f)}</code></li>`).join('')}</ul>
        ${effects ? `<p class="muted small">${esc(span)}</p><div class="effs">${effects}</div>` : ''}</li>`;
    })
    .join('');
  return `<section id="history">${heading('04', t('report.history.title'))}<ol class="changes">${items}</ol>
    ${r.changes.some((c) => c.effects.length) ? `<p class="note">${esc(t('effect.note'))}</p>` : ''}</section>`;
}

// ロゴ（docs/assets/kerf-logo.svg と同じ形）。K のマークと文字は currentColor、刃だけアクセントの青
const MARK = '<path d="M2 42.4 L56 2 L56 67.1 L143 2 L215 2 L32 139 L2 139Z"/><path class="blade" d="M148 74.6 L220 139 L136 139 L100 110.6Z"/>';
const WORD =
  '<path d="M273.5 22.5 H293.8 V130.3 H273.5Z M293.8 83.6 L337.6 50.8 L362.9 50.8 L293.8 102.6Z M296 82 L312.2 69.9 L360.2 130.3 L334.4 130.3Z M473.5 130.3 V76.8 A26 26 0 0 1 499.5 50.8 H530 V68.6 H499.8 A6 6 0 0 0 493.8 74.6 V130.3 Z M547.8 130.3 V39.2 A21 21 0 0 1 568.8 18.2 H596 V35.5 H574.1 A6 6 0 0 0 568.1 41.5 V51.2 H596 V68.5 H568.1 V130.3 Z M541.2 51.2 H548 V68.5 H541.2Z"/>' +
  '<path fill-rule="evenodd" d="M393.5 50.8 H432 A26 26 0 0 1 458 76.8 V98.8 H387.8 V113.5 H457 V130.3 H393.5 A26 26 0 0 1 367.5 104.3 V76.8 A26 26 0 0 1 393.5 50.8 Z M393.8 68.2 H431.7 A6 6 0 0 1 437.7 74.2 V82.8 H387.8 V74.2 A6 6 0 0 1 393.8 68.2 Z"/>';
const logo = (cls) => `<svg class="${cls}" viewBox="0 0 600 142" role="img" aria-label="kerf" fill="currentColor">${MARK}${WORD}</svg>`;
const mark = (cls) => `<svg class="${cls}" viewBox="0 0 222 142" aria-hidden="true" fill="currentColor">${MARK}</svg>`;
const FAVICON = `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="-4 -43 230 230"><path fill="#111418" d="M2 42.4 L56 2 L56 67.1 L143 2 L215 2 L32 139 L2 139Z"/><path fill="#0276c6" d="M148 74.6 L220 139 L136 139 L100 110.6Z"/></svg>`)}`;
const heading = (no, title) => `<h2><span class="idx">${no}</span>${esc(title)}</h2>`;

function renderHtml(r, t) {
  const [main, ...rest] = kpis(r, t);
  const tiles = rest
    .map((k) => `<div class="kpi${k.warn ? ' warn' : ''}"><span>${esc(k.label)}</span><b>${esc(k.value)}</b>${k.note ? `<small>${esc(k.note)}</small>` : ''}</div>`)
    .join('');
  const usage = r.daily.some((d) => d.sessions || d.turns) ? usageChart(r, t) : `<p class="empty">${esc(t('usage.none'))}</p>`;
  // タブの横に件数を出す。見直したいエージェントがいれば目立たせる
  const attention = r.agents.filter((d) => ['cut', 'fix', 'tune'].includes(d.level)).length;
  const tabs = [
    ['overview', t('nav.overview')],
    ['startup', t('report.tab.startup'), compact(r.startup)],
    ['usage', t('usage.title'), r.totals.sessions ? fmt(r.totals.sessions) : null],
    ['agents', t('nav.agents'), attention || r.agents.length || null, attention ? 'warn' : ''],
    ['history', t('nav.history'), r.changes.length || null],
  ]
    .map(([id, label, count, cls = '']) => `<a href="#${id}" data-tab="${id}">${esc(label)}${count != null ? `<span class="count ${cls}">${esc(count)}</span>` : ''}</a>`)
    .join('');
  return `<!doctype html>
<html lang="${esc(t('report.lang'))}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(`kerf · ${r.project.display.split('/').pop()}`)}</title>
<link rel="icon" href="${FAVICON}">
<style>${CSS}</style>
</head>
<body>
<header class="appbar">
  <div class="topbar wrap">
    <a class="home" href="#overview" aria-label="kerf">${logo('logo')}</a>
    <span class="sep"></span>
    <div class="crumb"><span>${esc(t('report.title'))}</span><b title="${esc(r.project.dir)}">${esc(r.project.display)}</b></div>
    <div class="meta">
      <span class="chip">${esc(t('report.period', { days: r.days }))}</span>
      <span class="chip ${r.measured ? 'live' : ''}">${esc(r.measured ? t('common.measured') : t('common.estimate'))}</span>
      <time datetime="${esc(r.generatedAt)}">${esc(when(r.generatedAt))}</time>
    </div>
  </div>
  <nav class="tabs"><div class="wrap">${tabs}</div></nav>
</header>
<main class="wrap">
<section id="overview" class="overview">
  <div class="ov-main"><span>${esc(main.label)}</span><b>${esc(main.value)}</b><small>${esc(t('common.tokens'))} · ${esc(main.note)}</small></div>
  <div class="kpis">${tiles}</div>
</section>
${startupSection(r, t)}
<section id="usage">${heading('02', t('report.usage.title'))}${usage}</section>
${agentsSection(r, t)}
${historySection(r, t)}
</main>
<footer class="wrap">${mark('foot-mark')}<span>kerf ${esc(VERSION)}</span></footer>
<script>${SCRIPT}</script>
</body>
</html>
`;
}

// スクロール位置に合わせて、今見ているセクションのタブを光らせる
const SCRIPT = `(() => {
  const tabs = [...document.querySelectorAll('.tabs a')];
  const secs = tabs.map((a) => document.getElementById(a.dataset.tab)).filter(Boolean);
  const top = () => document.querySelector('.appbar').offsetHeight + 24;
  const update = () => {
    let cur = secs[0];
    for (const s of secs) if (s.getBoundingClientRect().top <= top()) cur = s;
    if (innerHeight + scrollY >= document.body.scrollHeight - 2) cur = secs[secs.length - 1];
    for (const a of tabs) a.classList.toggle('active', a.dataset.tab === cur.id);
  };
  addEventListener('scroll', update, { passive: true });
  addEventListener('resize', update);
  update();
})();`;

const CSS = `
:root{--bg:#f4f6f9;--surface:#fff;--text:#1b1f24;--muted:#5f6b7a;--border:#e1e5ea;--grid:#eceff3;--accent:#0276c6;--soft:#9cc6e8;
--ok:#1a7f37;--cut:#cf222e;--fix:#9a6700;--tune:#0969da;--few:#6e7781;
--mono:ui-monospace,"SF Mono",SFMono-Regular,Menlo,Consolas,monospace;
--c-memory:#0276c6;--c-import:#5ea8e4;--c-rule:#d4a72c;--c-automemory:#bf3989;--c-skill:#1b9e9e;--c-command:#8c95a3;--c-agent:#2da44e;--c-builtin:#b1b8c2}
@media (prefers-color-scheme:dark){:root{--bg:#0c0f13;--surface:#141920;--text:#e6e9ee;--muted:#9aa4b2;--border:#2a3039;--grid:#232932;--accent:#5ea8e4;--soft:#2f5f87;
--ok:#56d364;--cut:#ff7b72;--fix:#e3b341;--tune:#6cb6ff;--few:#8b949e;
--c-memory:#3d93d6;--c-import:#8cc4f0;--c-rule:#e3b341;--c-automemory:#e275ad;--c-skill:#39c5bb;--c-command:#b8c4d6;--c-agent:#56d364;--c-builtin:#6e7681}}
*{box-sizing:border-box}
html{scroll-behavior:smooth;scroll-padding-top:120px}
body{margin:0;background:var(--bg);color:var(--text);font:14px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI","Hiragino Sans","Noto Sans JP",sans-serif;-webkit-font-smoothing:antialiased}
.wrap{max-width:1180px;margin:0 auto;padding:0 16px}
b,strong,h1,h2,h3,th,summary{font-weight:400}
b,.num,.kpi b,.ov-main b,time,.idx,.count{font-family:var(--mono)}
.blade{fill:#0276c6}
.appbar{position:sticky;top:0;z-index:10;color:#e6e9ee;background:linear-gradient(90deg,#0b0e13 0%,#0e1622 60%,#0b1a2b 100%);border-bottom:1px solid #1f2733;box-shadow:0 4px 18px rgba(0,0,0,.18)}
.topbar{display:flex;align-items:center;gap:14px;height:54px}
.home{display:flex;color:#f2f4f7}
.logo{height:22px;width:auto;display:block}
.sep{width:1px;height:22px;background:#2a3340}
.crumb{display:flex;align-items:baseline;gap:10px;min-width:0}
.crumb span{font-size:11px;letter-spacing:.1em;text-transform:uppercase;color:#7d8794}
.crumb b{font-family:inherit;font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.meta{margin-left:auto;display:flex;align-items:center;gap:8px;flex:none}
.chip{font-size:11px;color:#9aa4b2;border:1px solid #2a3340;background:rgba(255,255,255,.03);padding:2px 9px;border-radius:999px;white-space:nowrap}
.chip.live{color:#56d364;border-color:rgba(86,211,100,.35)}
.chip.live::before{content:"";display:inline-block;width:6px;height:6px;border-radius:50%;background:#56d364;margin-right:6px;vertical-align:1px;box-shadow:0 0 6px #56d364}
.meta time{font-size:12px;color:#7d8794;white-space:nowrap}
.tabs{border-top:1px solid rgba(255,255,255,.05)}
.tabs .wrap{display:flex;gap:2px;overflow-x:auto;scrollbar-width:none}
.tabs .wrap::-webkit-scrollbar{display:none}
.tabs a{flex:none;display:flex;align-items:center;gap:7px;color:#9aa4b2;text-decoration:none;font-size:13px;padding:10px 14px 11px;border-bottom:2px solid transparent;white-space:nowrap;transition:color .15s,border-color .15s,background .15s}
.tabs a:hover{color:#f2f4f7;background:rgba(255,255,255,.04)}
.tabs a.active{color:#fff;border-bottom-color:#3d93d6;background:linear-gradient(180deg,transparent,rgba(2,118,198,.16))}
.count{font-size:10px;line-height:1;padding:3px 6px;border-radius:999px;background:rgba(255,255,255,.08);color:#c9d1d9}
.tabs a.active .count{background:#0276c6;color:#fff}
.count.warn{background:rgba(227,179,65,.18);color:#e3b341}
.overview{display:grid;grid-template-columns:minmax(220px,300px) 1fr;gap:16px;align-items:stretch;padding:18px}
.overview::before{display:none}
.ov-main{position:relative;overflow:hidden;display:flex;flex-direction:column;justify-content:center;padding:18px 20px;border-radius:10px;color:#f2f4f7;background:radial-gradient(260px 160px at 100% 0%,rgba(61,147,214,.45),transparent 70%),linear-gradient(160deg,#0e1622,#0b0e13)}
.ov-main span{font-size:12px;color:#9aa4b2}
.ov-main b{font-size:44px;line-height:1.1;letter-spacing:-.03em;margin:6px 0 4px;background:linear-gradient(180deg,#fff 30%,#7cbcf0);-webkit-background-clip:text;background-clip:text;color:transparent}
.ov-main small{font-size:11px;color:#7d8794}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:12px}
.kpi{border:1px solid var(--border);border-radius:10px;padding:14px 16px;display:flex;flex-direction:column;justify-content:center;background:var(--bg)}
.kpi span{font-size:12px;color:var(--muted)}.kpi b{font-size:24px;letter-spacing:-.02em;margin:4px 0 2px}.kpi small{font-size:11px;color:var(--muted)}
.kpi.warn b{color:var(--fix)}
h2{display:flex;align-items:center;gap:12px;font-size:17px;letter-spacing:-.01em;margin:0 0 18px}
h2 .idx{font-size:11px;color:#fff;background:linear-gradient(135deg,#0276c6,#3d93d6);padding:3px 7px;border-radius:6px;box-shadow:0 2px 10px rgba(2,118,198,.35)}
h3{font-size:12px;letter-spacing:.06em;text-transform:uppercase;margin:26px 0 8px;color:var(--muted)}
.muted{color:var(--muted)}.small{font-size:12px}
section{position:relative;background:var(--surface);border:1px solid var(--border);border-radius:14px;padding:24px;margin:18px 0;box-shadow:0 1px 2px rgba(0,0,0,.04)}
section::before{content:"";position:absolute;left:24px;right:24px;top:-1px;height:1px;background:linear-gradient(90deg,transparent,var(--accent),transparent);opacity:.6}
footer{display:flex;align-items:center;justify-content:center;gap:10px;color:var(--muted);font-size:12px;padding:28px 16px 40px}
.foot-mark{height:16px;width:auto;color:var(--text)}
.stack{display:flex;height:14px;border-radius:7px;overflow:hidden;background:var(--grid)}
.stack .seg{height:100%}
.cats{list-style:none;padding:0;margin:12px 0 0;display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:4px 16px}
.cats li{display:flex;align-items:center;gap:8px}.cats b{margin-left:auto;font-variant-numeric:tabular-nums}.cats small{color:var(--muted);width:3em;text-align:right}
.sw{display:inline-block;width:10px;height:10px;border-radius:2px;flex:none}
${['memory', 'import', 'rule', 'automemory', 'skill', 'command', 'agent', 'builtin'].map((k) => `.c-${k}{background:var(--c-${k})}.bar.c-${k}>span{background:var(--c-${k})}.tag.c-${k}{color:var(--c-${k});background:none;border:1px solid currentColor}`).join('')}
.scroll{overflow-x:auto}
table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
th{font-size:12px;color:var(--muted);text-align:left;padding:6px 8px;border-bottom:1px solid var(--border);white-space:nowrap}
td{padding:5px 8px;border-bottom:1px solid var(--grid);vertical-align:middle}
tr:last-child td{border-bottom:0}
.num{text-align:right;white-space:nowrap}.num.warn{color:var(--fix)}
td.name{max-width:420px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.barcell{width:28%;min-width:90px}
.bar{display:block;height:8px;border-radius:4px;background:var(--grid);overflow:hidden}
.bar>span{display:block;height:100%;background:linear-gradient(90deg,color-mix(in srgb,var(--accent) 60%,transparent),var(--accent));border-radius:4px}
.bar.soft>span{background:var(--soft)}
tr.heavy td.name{color:var(--accent)}
.tag{font-size:11px;padding:0 6px;border-radius:9px;white-space:nowrap}
details{margin-top:10px;border:1px solid var(--border);border-radius:8px;padding:0 10px}
summary{cursor:pointer;padding:8px 0;display:flex;gap:8px}summary b{margin-left:auto;font-variant-numeric:tabular-nums}
details[open] summary{border-bottom:1px solid var(--border)}
.chart{width:100%;height:auto;display:block}
.chart .grid{stroke:var(--grid)}.chart .axis{fill:var(--muted);font-size:11px}
.chart .hit{fill:transparent}.chart g:hover .hit{fill:var(--grid)}
.chart .col{fill:url(#colg)}.chart .g0{stop-color:var(--accent)}.chart .g1{stop-color:var(--accent);stop-opacity:.45}.chart .comp{fill:var(--fix)}
.chart .mark line{stroke:var(--cut);stroke-dasharray:3 3}.chart .mark text{fill:var(--cut);font-size:11px}
.legend{display:flex;flex-wrap:wrap;gap:4px 18px;font-size:12px;color:var(--muted);margin-top:6px}
.legend span{display:flex;align-items:center;gap:6px}
.sw.col{background:var(--accent)}.sw.comp{background:var(--fix);border-radius:50%}.sw.mark{background:none;border-left:2px dashed var(--cut);border-radius:0;width:2px}
.badge{display:inline-block;font-size:11px;padding:1px 8px;border-radius:9px;white-space:nowrap;color:var(--b);background:color-mix(in srgb,var(--b) 14%,transparent)}
.badge.cut{--b:var(--cut)}.badge.fix{--b:var(--fix)}.badge.tune{--b:var(--tune)}.badge.ok{--b:var(--ok)}.badge.few{--b:var(--few)}
.chips{margin:0 0 12px}
.cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(300px,1fr));gap:12px}
.card{border:1px solid var(--border);border-left:4px solid var(--b);border-radius:8px;padding:10px 14px}
.card.cut{--b:var(--cut)}.card.fix{--b:var(--fix)}.card.tune{--b:var(--tune)}
.card-h{display:flex;flex-wrap:wrap;align-items:center;gap:8px}.card-h code{flex-basis:100%;font-size:11px;color:var(--muted);word-break:break-all}
.card ul{margin:8px 0 0;padding:0;list-style:none}.card li{margin:6px 0}
.note{font-size:12px;color:var(--muted);margin:14px 0 0}
.empty{color:var(--muted)}
.changes{list-style:none;padding:0;margin:0}
.change{border-top:1px solid var(--border);padding:14px 0}.change:first-child{border-top:0;padding-top:0}
.change.undone{opacity:.6}
.change-h{display:flex;flex-wrap:wrap;align-items:center;gap:10px}
.change-h .no{color:var(--cut)}.change-h time{color:var(--muted);font-variant-numeric:tabular-nums}
.files{margin:6px 0 0;padding-left:18px;font-size:12px}.files code{word-break:break-all}
.effs{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:10px}
.eff{background:var(--bg);border-radius:8px;padding:10px 12px}
.eff-h{display:flex;flex-wrap:wrap;gap:8px;align-items:baseline;margin-bottom:4px}.eff-h span{font-size:12px}
.eff p{margin:4px 0 0;font-size:12px}
.metrics td{border:0;padding:3px 4px}.metrics .arrow{color:var(--muted);text-align:center;width:1.5em}
.v{font-size:12px}.v.better{color:var(--ok)}.v.worse{color:var(--cut)}.v.same{color:var(--few)}
code{font:12px ui-monospace,SFMono-Regular,Menlo,monospace}
@media (max-width:760px){.overview{grid-template-columns:1fr}.meta .chip{display:none}}
@media (max-width:600px){.topbar{gap:10px}.sep,.crumb span,.meta{display:none}.kpis{grid-template-columns:1fr 1fr}.kpi b{font-size:20px}section{padding:18px}}
`;
