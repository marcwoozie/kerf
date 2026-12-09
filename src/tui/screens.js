// 各タブの画面（概要と一覧）
import { Fragment } from 'react';
import { html, Box, Text, theme, catColor, fmt, compact, rate, day, fmtMs, Bar, StackBar, Hint, Panel, Cell, Row, windowed, ScrollInfo } from './ui.js';
import { reasonValue, todoVars } from '../todo.js';
import { aiCapable } from '../ai.js';
import { CATEGORIES } from '../analyze.js';
import { tildify } from '../paths.js';
import { SKILL_FILTERS, LEVEL_COLOR, actionLabel, KV, Section } from './shared.js';
import { memoryDetail, Sections, skillDetail, agentDetail, effectDetail, EFFECT_COLOR } from './details.js';
import { effectSummary } from '../effect.js';

const WINDOW = 200_000;

// 記録に isBuiltIn が無い古いセッション向けに、Claude Code 組み込みのエージェント名で補う
const BUILT_IN_AGENTS = new Set(['general-purpose', 'Explore', 'Plan', 'fork', 'statusline-setup', 'claude-code-guide', 'web-fetch', 'output-style-setup']);
const shortPath = (p) => p.replace(/^.*\/projects\/[^/]+\//, '…/');

const localDayOf = (ts) => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const weekday = (day, t) => t(`usage.wd${new Date(`${day}T00:00:00`).getDay()}`);

// 狭い画面で詳細を一覧の下に置くときの高さ
const belowHeight = (height) => Math.max(8, Math.floor(height * 0.45));

const Head = ({ cols }) =>
  html`<${Box} flexGrow=${1}>${cols.map(([label, w, align, grow], i) => html`<${Cell} key=${i} width=${w || undefined} grow=${grow} align=${align} dim>${label}</${Cell}>`)}</${Box}>`;

export function Overview({ scan, list, cur, t, height, width, wide, detailAt, byId }) {
  const aiOk = (td) => aiCapable(td, scan);
  const total = scan.summary.startup;
  const segs = CATEGORIES.map((k) => ({ key: k, value: scan.summary.byCategory[k].startup, count: scan.summary.byCategory[k].count, color: catColor[k] })).filter((s) => s.value > 0);
  const active = list.filter((r) => !r.ignored);
  // 「削れる量」は、改善候補のうち「削れる」の項目の合計
  const cutRows = active.filter((r) => r.todo.level === 'cut' && r.todo.tokens);
  const cutN = cutRows.length;
  const cut = Math.min(total, cutRows.reduce((a, r) => a + r.todo.tokens, 0));
  const barW = Math.max(20, width - 6);
  const maxSeg = Math.max(1, ...segs.map((s) => s.value));
  // カテゴリ別の内訳は、幅があれば2列に並べて縦を詰める
  const cols = wide && segs.length > 3 ? 2 : 1;
  const segRows = Math.ceil(segs.length / cols);
  // 詳細を下に置くときは、起動時コンテキストは合計とバーだけにして縦を空ける
  const compactTop = detailAt === 'below';
  const topH = compactTop ? 5 : Math.min(height - 6, segRows + 6);
  const detailW = detailAt === 'side' ? Math.max(44, Math.floor(width * 0.38)) : 0;
  const detailH = detailAt === 'below' ? belowHeight(height - topH) : 0;
  const listH = height - topH - detailH;
  const rowsAvail = Math.max(1, listH - 3);
  const { start, slice } = windowed(list, cur, rowsAvail);
  const sel = list[cur];
  const segW = Math.floor((width - 4) / cols);

  return html`<${Box} flexDirection="column" height=${height}>
    <${Panel} title=${t('summary.startup')} meta=${t('summary.ofWindow', { pct: `${((total / WINDOW) * 100).toFixed(1)}%`, window: '200k' })} height=${topH}>
      <${Box}>
        <${Text} bold color=${theme.accent}>${fmt(total)}</${Text}><${Text} color=${theme.dim}> ${t('common.tokens')}</${Text}>
        ${cut > 0 && html`<${Text}><${Text} color=${theme.red}>   ▚ ${t('summary.cut')} ${fmt(cut)}</${Text}><${Text} color=${theme.dim}>  ${t('summary.cutFrom', { n: cutN })}</${Text}></${Text}>`}
      </${Box}>
      <${StackBar} segments=${segs} total=${total} cut=${cut} width=${barW} />
      ${!compactTop && html`<${Box} marginTop=${1}>
        ${Array.from({ length: cols }, (_, c) => html`<${Box} key=${c} flexDirection="column" width=${segW}>
          ${segs.slice(c * segRows, (c + 1) * segRows).map(
            (s) => html`<${Box} key=${s.key}>
              <${Text} color=${s.color}>■ </${Text}>
              <${Box} width=${14}><${Text} wrap="truncate-end">${t(`cat.${s.key}`)}</${Text}></${Box}>
              <${Box} width=${5}><${Text} color=${theme.dim}>×${s.count}</${Text}></${Box}>
              <${Bar} value=${s.value} max=${maxSeg} width=${Math.max(8, Math.min(36, segW - 34))} color=${s.color} />
              <${Box} width=${9} justifyContent="flex-end"><${Text}>${fmt(s.value)}</${Text}></${Box}>
            </${Box}>`,
          )}
        </${Box}>`)}
      </${Box}>`}
    </${Panel}>
    <${Box} height=${listH}>
      <${Panel} title=${t('todo.title')} meta=${html`<${Text}>${t('todo.count', { n: active.length })}  <${ScrollInfo} start=${start} size=${rowsAvail} total=${list.length} /></${Text}>`} width=${width - detailW} active>
        ${list.length === 0 && html`<${Box} paddingY=${1} paddingLeft=${1}><${Text} color=${theme.green}>✓ ${t('todo.none')}</${Text}></${Box}>`}
        ${slice.map((r, n) => {
          const td = r.todo;
          return html`<${Row} key=${td.id} selected=${start + n === cur}>
            <${Cell} width=${2} color=${r.ignored ? theme.dim : LEVEL_COLOR[td.level]}>${r.ignored ? '○' : '●'}</${Cell}>
            <${Cell} width=${8} color=${r.ignored ? theme.dim : LEVEL_COLOR[td.level]}>${t(`level.${td.level}`)}</${Cell}>
            <${Cell} grow dim=${r.ignored}>${t(`todo.${td.kind}.title`, todoVars(td))}</${Cell}>
            <${Cell} width=${8} align="right" color=${r.ignored || td.size ? theme.dim : td.tokens ? theme.green : theme.dim}>${td.tokens ? `${td.size ? '' : '−'}${fmt(td.tokens)}` : '—'}</${Cell}>
            <${Cell} width=${3} align="right" dim>${td.action ? td.action.key : '↵'}</${Cell}>
          </${Row}>`;
        })}
      </${Panel}>
      ${detailAt === 'side' && html`<${Panel} title=${sel ? t(`level.${sel.todo.level}`) : ''} width=${detailW}>${sel ? todoDetail(sel, t, byId, aiOk(sel.todo)) : null}</${Panel}>`}
    </${Box}>
    ${detailAt === 'below' && html`<${Panel} title=${sel ? t(`level.${sel.todo.level}`) : ''} height=${detailH}>${sel ? todoDetail(sel, t, byId, aiOk(sel.todo)) : null}</${Panel}>`}
  </${Box}>`;
}

function todoDetail(r, t, byId, aiOk) {
  const td = r.todo;
  const v = todoVars(td);
  const target = td.action?.item ? byId[td.action.item] : td.action?.op?.id ? byId[td.action.op.id] : null;
  return html`<${Box} flexDirection="column">
    <${Text} bold wrap="wrap">${t(`todo.${td.kind}.title`, v)}</${Text}>
    ${td.kind === 'large' && target && html`<${Sections} item=${target} t=${t} limit=${8} byWeight />`}
    <${Box} marginTop=${1}><${Text} wrap="wrap" color=${theme.dim}>${t(`todo.${td.kind}.detail`, v)}</${Text}></${Box}>
    <${Box} flexDirection="column" marginTop=${1}>
      ${td.tokens ? html`<${KV} k=${td.size ? t('common.tokens') : t('summary.cut')} v=${`${fmt(td.tokens)} ${t('common.tokens')}`} color=${td.size ? undefined : theme.green} />` : null}
      ${td.vars.names && html`<${KV} k=${t('skills.name')} v=${td.vars.names} />`}
      ${td.reasons?.map((x) => html`<${KV} key=${x.code} k=${t(`reason.${x.code}`)} v=${x.code === 'unused' ? t('common.never') : reasonValue(x.code, x.value)} color=${LEVEL_COLOR[x.level]} />`)}
      ${td.reasons && html`<${KV} k=${t('agents.runs')} v=${fmt(td.vars.runs)} />`}
      ${td.vars.n != null && td.kind.startsWith('habit') && html`<${KV} k=${t('habit.sessions')} v=${fmt(td.vars.n)} />`}
      ${td.action?.write && html`<${KV} k=${t('habit.file')} v=${tildify(td.action.write.path)} />`}
      ${target && html`<${KV} k=${t('memory.path')} v=${tildify(target.path)} />`}
    </${Box}>
    ${td.refs &&
    html`<${Section} title=${t('stale.refs')}>
      ${td.refs.slice(0, 8).map((x) => html`<${Box} key=${x.line + x.ref}><${Box} width=${6} flexShrink=${0}><${Text} color=${theme.dim}>L${x.line}</${Text}></${Box}><${Text} color=${theme.yellow} wrap="truncate-end">${x.ref}</${Text}></${Box}>`)}
    </${Section}>`}
    ${td.examples &&
    html`<${Section} title=${t('habit.examples')}>
      ${td.examples.map((x) => html`<${Text} key=${x} wrap="truncate-end">「${x}」</${Text}>`)}
    </${Section}>`}
    ${r.ignored && html`<${Box} marginTop=${1}><${Text} color=${theme.dim}>○ ${t('todo.ignoredNote')}</${Text}></${Box}>`}
    <${Box} marginTop=${1}>
      ${td.target && html`<${Hint} k="enter" label=${t('keys.go')} />`}
      ${aiOk && html`<${Hint} k="i" label=${t('keys.ai')} />`}
      ${td.action && html`<${Hint} k=${td.action.key} label=${t(actionLabel(td.action))} />`}
      <${Hint} k="x" label=${t(r.ignored ? 'keys.unignore' : 'keys.ignore')} />
    </${Box}>
  </${Box}>`;
}

// ---- 一覧系タブ ----

export function ListScreen(props) {
  const { tab, list, cur, t, height, width, detailAt } = props;
  const detailW = detailAt === 'side' ? Math.max(40, Math.floor(width * 0.36)) : 0;
  const detailH = detailAt === 'below' ? belowHeight(height) : 0;
  const listW = width - detailW;
  const listH = height - detailH;
  const spec = SCREENS[tab](props);
  const headerRows = (spec.toolbar ? 1 : 0) + (spec.columns ? 1 : 0);
  const rowsAvail = Math.max(1, listH - 3 - headerRows);
  const { start, slice } = windowed(list, cur, rowsAvail);
  const item = list[cur];
  const detail = (extra) => html`<${Panel} title=${item ? (spec.detailTitle?.(item) ?? '') : ''} ...${extra}>${item ? spec.detail(item) : null}</${Panel}>`;
  return html`<${Box} height=${height} flexDirection=${detailAt === 'below' ? 'column' : 'row'}>
    <${Panel} height=${listH} title=${spec.title} meta=${html`<${Text}>${spec.meta}${list.length > rowsAvail ? html`<${Text}>  </${Text}>` : ''}<${ScrollInfo} start=${start} size=${rowsAvail} total=${list.length} /></${Text}>`} width=${listW} active>
      ${spec.toolbar}
      ${spec.columns && html`<${Box} paddingLeft=${1}>${spec.columns}</${Box}>`}
      ${list.length === 0 && html`<${Box} paddingY=${1} paddingLeft=${1}><${Text} color=${theme.dim}>${spec.empty}</${Text}></${Box}>`}
      ${slice.map((r, n) => html`<${Row} key=${spec.key(r)} selected=${start + n === cur}>${spec.row(r, start + n === cur)}</${Row}>`)}
    </${Panel}>
    ${detailAt === 'side' && detail({ width: detailW })}
    ${detailAt === 'below' && detail({ height: detailH })}
  </${Box}>`;
}

const SCREENS = {
  memory: ({ list, t }) => {
    const items = list.map((r) => r.item);
    const startup = items.filter((i) => i.load === 'startup').reduce((a, i) => a + i.tokens, 0);
    const max = Math.max(1, ...items.map((i) => i.tokens));
    return {
      title: t('memory.title'),
      meta: t('memory.count', { n: items.length, tokens: fmt(startup) }),
      empty: t('common.none'),
      columns: html`<${Head} cols=${[[t('memory.file'), 0, 'left', true], [t('memory.kind'), 12], [t('memory.load'), 10], ['', 12], [t('common.tokens'), 7, 'right']]} />`,
      key: (r) => r.item.id,
      row: (r) => {
        const i = r.item;
        const off = i.load === 'off';
        return html`<${Fragment}>
          <${Cell} grow dim=${off}>${r.depth ? `${'  '.repeat(r.depth - 1)}└ ` : ''}${i.scope === 'auto' ? shortPath(i.display) : i.display}</${Cell}>
          <${Cell} width=${12} color=${catColor[i.kind]}>${t(`cat.${i.kind}`)}</${Cell}>
          <${Cell} width=${10} color=${i.load === 'startup' ? theme.accent : theme.dim}>${t(`load.${i.load}`)}</${Cell}>
          <${Box} width=${12} marginRight=${1}><${Bar} value=${i.tokens} max=${max} width=${12} color=${catColor[i.kind]} /></${Box}>
          <${Cell} width=${7} align="right">${fmt(i.tokens)}</${Cell}></${Fragment}>`;
      },
      detailTitle: (r) => r.item.display.split('/').pop(),
      detail: (r) => memoryDetail(r.item, t),
    };
  },

  skills: ({ list, t, scan, skillFilter, query, typing }) => {
    const items = list.map((r) => r.item);
    const startup = items.filter((i) => i.load === 'startup').reduce((a, i) => a + i.tokens, 0);
    const max = Math.max(1, ...items.map((i) => i.tokens));
    const ui = scan.usageInfo;
    return {
      title: t('skills.title'),
      meta: t('skills.count', { n: items.length, tokens: fmt(startup) }),
      empty: query ? t('skills.noMatch', { query }) : t('common.none'),
      toolbar: html`<${Box} paddingLeft=${1}>
        ${SKILL_FILTERS.map(
          (f) => html`<${Box} key=${f} marginRight=${1}><${Text} backgroundColor=${skillFilter === f ? theme.selBg : undefined} color=${skillFilter === f ? theme.accent : theme.dim}> ${t(`skills.filter.${f}`)} </${Text}></${Box}>`,
        )}
        <${Text} color=${theme.dim}>  / </${Text}>
        <${Text} color=${typing ? theme.accent : query ? undefined : theme.dim}>${query || (typing ? '' : t('common.search'))}${typing ? '▏' : ''}</${Text}>
      </${Box}>`,
      columns: html`<${Head} cols=${[[t('skills.name'), 0, 'left', true], [t('memory.kind'), 9], ['', 9], [t('skills.listing'), 7, 'right'], [t('skills.uses'), 6, 'right'], [t('skills.lastUsed'), 10]]} />`,
      key: (r) => r.item.id,
      row: (r) => {
        const i = r.item;
        const u = i.usage || {};
        const off = i.load === 'off';
        return html`<${Fragment}>
          <${Box} flexGrow=${1} flexShrink=${1} flexBasis=${0} marginRight=${1} overflow="hidden">
            <${Text} wrap="truncate-end"><${Text} color=${off ? theme.dim : undefined} strikethrough=${off}>${i.name}</${Text}>${r.idle ? html`<${Text} color=${theme.yellow}> ●</${Text}>` : ''}${i.readOnly ? html`<${Text} color=${theme.dim}> ${i.scope === 'plugin' ? '⧉' : '☁'}</${Text}>` : ''}</${Text}>
          </${Box}>
          <${Cell} width=${9} color=${catColor[i.kind]}>${t(`cat.${i.kind}`)}</${Cell}>
          <${Box} width=${9} marginRight=${1}><${Bar} value=${i.tokens} max=${max} width=${9} color=${catColor[i.kind]} /></${Box}>
          <${Cell} width=${7} align="right" dim=${off}>${fmt(i.tokens)}</${Cell}>
          <${Cell} width=${6} align="right" color=${u.count ? undefined : theme.dim}>${fmt(u.count)}</${Cell}>
          <${Cell} width=${10} dim>${u.last ? day(u.last) : '—'}</${Cell}></${Fragment}>`;
      },
      detailTitle: (r) => r.item.name,
      detail: (r) => skillDetail(r.item, r.idle, t, scan, ui),
    };
  },

  duplicates: ({ list, t, scan, dupChecks }) => {
    const wasted = scan.duplicates.reduce((a, g) => a + g.wasted, 0);
    const n = [...dupChecks.values()].filter(Boolean).length;
    return {
      title: t('dup.title'),
      meta: t('dup.count', { groups: scan.duplicates.length, tokens: fmt(wasted), n }),
      empty: t('dup.none'),
      key: (r) => r.key,
      row: (r) => {
        const on = dupChecks.get(r.key);
        const label = r.group.type === 'exact' ? t('dup.exact') : t('dup.near', { pct: `${Math.round(r.group.similarity * 100)}%` });
        return html`<${Fragment}>
          <${Cell} width=${4} color=${r.ro ? theme.dim : on ? theme.red : theme.dim}>${r.ro ? '[-]' : on ? '[✕]' : '[ ]'}</${Cell}>
          <${Cell} width=${10} color=${r.first ? (r.group.type === 'exact' ? theme.yellow : theme.blue) : theme.border}>${r.first ? label : '│'}</${Cell}>
          <${Cell} grow strike=${on} color=${on ? theme.dim : undefined}>${r.occ.text.trim()}</${Cell}>
          <${Cell} width=${28} dim>${shortPath(r.occ.display).split('/').slice(-2).join('/')}:${r.occ.line}</${Cell}></${Fragment}>`;
      },
      detailTitle: () => t('dup.group'),
      detail: (r) => html`<${Box} flexDirection="column">
        <${KV} k=${t('dup.kind')} v=${r.group.type === 'exact' ? t('dup.exact') : t('dup.near', { pct: `${Math.round(r.group.similarity * 100)}%` })} />
        <${KV} k=${t('dup.wasted')} v=${`~${fmt(r.group.wasted)} ${t('common.tokens')}`} />
        <${Section} title=${t('dup.where')}>
          ${r.group.occurrences.map((o) => {
            const on = dupChecks.get(`${o.itemId}:${o.line}`);
            return html`<${Box} key=${o.itemId + o.line} flexDirection="column" marginTop=${1}>
              <${Text} color=${on ? theme.red : theme.green}>${on ? `✕ ${t('dup.remove')}` : `✓ ${t('dup.keep')}`}<${Text} color=${theme.dim}>  ${shortPath(o.display)}:${o.line}</${Text}></${Text}>
              <${Text} wrap="wrap" color=${on ? theme.dim : undefined}>${o.text.trim()}</${Text}>
            </${Box}>`;
          })}
        </${Section}>
      </${Box}>`,
    };
  },

  agents: ({ list, t, report, agentScope, scan }) => {
    const defs = {};
    for (const i of scan.items) if (i.kind === 'agent') defs[i.shortName] = defs[i.name] = i;
    const maxTok = Math.max(1, ...list.map((r) => r.g.tokensAvg || 0));
    const errColor = (r) => (r != null && r >= 0.05 ? theme.red : r != null && r >= 0.03 ? theme.yellow : undefined);
    return {
      title: t('agents.title'),
      meta: report ? t('agents.count', { runs: fmt(report.total), types: report.byType.length }) : '',
      empty: t('agents.none'),
      toolbar: html`<${Box} paddingLeft=${1}>
        ${['project', 'all'].map(
          (s) => html`<${Box} key=${s} marginRight=${1}><${Text} backgroundColor=${agentScope === s ? theme.selBg : undefined} color=${agentScope === s ? theme.accent : theme.dim}> ${t(`agents.scope.${s}`)} </${Text}></${Box}>`,
        )}
      </${Box}>`,
      columns: html`<${Head} cols=${[[t('agents.type'), 0, 'left', true], [t('agents.runs'), 5, 'right'], [t('agents.time'), 8, 'right'], ['', 10], [t('agents.tokens'), 7, 'right'], [t('agents.rework'), 6, 'right'], [t('agents.toolErrors'), 6, 'right'], [t('agents.verdict'), 9]]} />`,
      key: (r) => r.g.agentType,
      row: (r) => {
        const g = r.g;
        const kind = defs[g.agentType] ? 'custom' : (g.builtIn ?? BUILT_IN_AGENTS.has(g.agentType)) ? 'builtIn' : null;
        return html`<${Fragment}>
          <${Box} flexGrow=${1} flexShrink=${1} flexBasis=${0} marginRight=${1} overflow="hidden"><${Text} wrap="truncate-end">${g.agentType}${kind ? html`<${Text} color=${theme.dim}> ${t(`agents.${kind}`)}</${Text}>` : ''}</${Text}></${Box}>
          <${Cell} width=${5} align="right">${fmt(g.runs)}</${Cell}>
          <${Cell} width=${8} align="right">${fmtMs(g.durationP50)}</${Cell}>
          <${Box} width=${10} marginRight=${1}><${Bar} value=${g.tokensAvg || 0} max=${maxTok} width=${10} color=${theme.green} /></${Box}>
          <${Cell} width=${7} align="right">${compact(g.tokensAvg)}</${Cell}>
          <${Cell} width=${6} align="right" color=${g.reworkRate >= 0.25 ? theme.yellow : undefined}>${rate(g.reworkRate)}</${Cell}>
          <${Cell} width=${6} align="right" color=${errColor(g.toolErrorRate)}>${rate(g.toolErrorRate)}</${Cell}>
          <${Cell} width=${9} color=${LEVEL_COLOR[r.diag?.level] || theme.dim}>${r.diag ? t(`verdict.${r.diag.level}`) : ''}</${Cell}></${Fragment}>`;
      },
      detailTitle: (r) => r.g.agentType,
      detail: (r) => agentDetail(r.g, r.diag, report, defs, t),
    };
  },

  usage: ({ list, t, scan }) => {
    const days = list.map((r) => r.d);
    const sum = (k) => days.reduce((a, d) => a + (d[k] || 0), 0);
    const total = sum('main') + sum('sub');
    const turns = sum('turns');
    const inTotal = sum('input') + sum('cacheRead') + sum('cacheWrite');
    const max = Math.max(1, ...days.map((d) => d.main + d.sub));
    const startup = scan.summary.startup;
    return {
      title: t('usage.title'),
      meta: t('usage.count', { days: days.length, sessions: fmt(sum('sessions')) }),
      empty: t('usage.none'),
      // 起動時コンテキストは毎ターン送られるので、実際の負担は 起動時トークン × ターン数
      toolbar: html`<${Box} paddingLeft=${1} flexDirection="column">
        <${Text}><${Text} bold>${compact(total)}</${Text}><${Text} color=${theme.dim}> ${t('common.tokens')}  </${Text}><${Text} color=${theme.dim}>${t('agents.cache')} </${Text}>${rate(inTotal ? sum('cacheRead') / inTotal : null)}<${Text} color=${theme.dim}>  ${t('usage.compactions')} </${Text}><${Text} color=${sum('compactions') ? theme.yellow : undefined}>${fmt(sum('compactions'))}</${Text}></${Text}>
        <${Text} wrap="truncate-end"><${Text} color=${theme.dim}>${t('usage.startupLoad')} </${Text}><${Text} color=${theme.accent} bold>${compact(startup * turns)}</${Text}><${Text} color=${theme.dim}>  = ${fmt(startup)} × ${fmt(turns)} ${t('usage.turns')}</${Text}></${Text}>
      </${Box}>`,
      columns: html`<${Head} cols=${[[t('usage.day'), 11], [t('usage.sessionsShort'), 6, 'right'], [t('usage.turnsShort'), 6, 'right'], ['', 0, 'left', true], [t('usage.tokensShort'), 7, 'right'], [t('usage.outputShort'), 7, 'right'], [t('usage.compactionsShort'), 6, 'right']]} />`,
      key: (r) => r.d.day,
      row: (r) => {
        const d = r.d;
        const all = d.main + d.sub;
        return html`<${Fragment}>
          <${Cell} width=${11}>${d.day.slice(5)} ${weekday(d.day, t)}</${Cell}>
          <${Cell} width=${6} align="right" dim=${!d.sessions}>${fmt(d.sessions)}</${Cell}>
          <${Cell} width=${6} align="right">${fmt(d.turns)}</${Cell}>
          <${Box} flexGrow=${1} flexBasis=${0} marginRight=${1} overflow="hidden"><${Bar} value=${all} max=${max} width=${30} color=${theme.blue} /></${Box}>
          <${Cell} width=${7} align="right">${compact(all)}</${Cell}>
          <${Cell} width=${7} align="right" dim>${compact(d.output)}</${Cell}>
          <${Cell} width=${6} align="right" color=${d.compactions ? theme.yellow : theme.dim}>${d.compactions || '·'}</${Cell}></${Fragment}>`;
      },
      detailTitle: (r) => r.d.day,
      detail: (r) => {
        const d = r.d;
        const inT = d.input + d.cacheRead + d.cacheWrite;
        const comps = (scan.activity.compactions || []).filter((c) => c.at && localDayOf(c.at) === d.day);
        return html`<${Box} flexDirection="column">
          <${KV} k=${t('usage.sessions')} v=${fmt(d.sessions)} />
          <${KV} k=${t('usage.turns')} v=${fmt(d.turns)} />
          <${KV} k=${t('common.tokens')} v=${fmt(d.main + d.sub)} />
          <${KV} k=${t('usage.main')} v=${fmt(d.main)} />
          <${KV} k=${t('usage.sub')} v=${fmt(d.sub)} />
          <${KV} k=${t('agents.mix.output')} v=${fmt(d.output)} />
          <${KV} k=${t('agents.cache')} v=${rate(inT ? d.cacheRead / inT : null)} />
          <${KV} k=${t('usage.startupLoadShort')} v=${`${fmt(startup * d.turns)}`} color=${theme.accent} />
          ${comps.length > 0 &&
          html`<${Section} title=${t('usage.compactions')}>
            ${comps.map((c) => html`<${Text} key=${c.at} color=${theme.yellow}>${c.at.slice(11, 16)}  ${c.preTokens ? `${compact(c.preTokens)} ${t('common.tokens')}` : ''}  ${c.trigger === 'manual' ? t('usage.manual') : t('usage.auto')}</${Text}>`)}
          </${Section}>`}
        </${Box}>`;
      },
    };
  },

  history: ({ list, t }) => ({
    title: t('history.title'),
    meta: t('history.count', { n: list.length }),
    empty: t('history.none'),
    key: (r) => r.h.id,
    row: (r) => {
      const h = r.h;
      const undone = h.restoredAt || h.op === 'restore';
      const eff = effectSummary(r.effects);
      return html`<${Fragment}>
        <${Cell} width=${17} dim>${h.ts.slice(0, 16).replace('T', ' ')}</${Cell}>
        <${Cell} width=${16} color=${undone ? theme.dim : theme.accent}>${t(`op.${h.op}`)}</${Cell}>
        <${Cell} grow dim=${undone}>${[...h.files.map((f) => tildify(f.path)), ...h.trashed.map((x) => tildify(x.from))].join(', ')}</${Cell}>
        <${Cell} width=${12} color=${h.restoredAt ? theme.yellow : EFFECT_COLOR[eff]}>${h.restoredAt ? t('history.restored') : eff ? t(`effect.row.${eff}`) : ''}</${Cell}></${Fragment}>`;
    },
    detailTitle: (r) => t(`op.${r.h.op}`),
    detail: (r) => html`<${Box} flexDirection="column">
      <${KV} k=${t('history.when')} v=${r.h.ts.slice(0, 19).replace('T', ' ')} />
      ${r.h.restoredAt && html`<${KV} k=${t('history.restored')} v=${r.h.restoredAt.slice(0, 19).replace('T', ' ')} color=${theme.yellow} />`}
      ${effectDetail(r.effects, t)}
      ${r.h.files.length > 0 &&
      html`<${Section} title=${t('history.files', { n: r.h.files.length })}>${r.h.files.map((f) => html`<${Text} key=${f.path} wrap="truncate-start">${tildify(f.path)}</${Text}>`)}</${Section}>`}
      ${r.h.trashed.length > 0 &&
      html`<${Section} title=${t('history.trashed', { n: r.h.trashed.length })}>${r.h.trashed.map((x) => html`<${Text} key=${x.from} wrap="truncate-start">${tildify(x.from)}</${Text}>`)}</${Section}>`}
      <${Section} title=${t('history.backup')}><${Text} color=${theme.dim} wrap="truncate-start">${tildify(r.h.files[0]?.backup || r.h.trashed[0]?.to || '—')}</${Text}></${Section}>
    </${Box}>`,
  }),
};
