// 一覧の上に重ねる画面: 自動修正、AI の生成中、差分、確認、ヘルプ
import { useAnimation } from 'ink';
import { html, Box, Text, theme, catColor, fmt, Bar, Spinner, Hint, Panel, Cell, Row, windowed } from './ui.js';
import { todoVars } from '../todo.js';
import { CATEGORIES } from '../analyze.js';
import { LEVEL_COLOR, Section } from './shared.js';

// ---- 自動修正 ----

export const AI_FIX = { large: 'aiSlim', stale: 'aiStale', habitSkillIdle: 'aiSkill' };

export function GeneratingScreen({ o, t, height }) {
  // 経過秒を出すために1秒ごとに描き直す
  const { frame } = useAnimation({ interval: 1000 });
  const sec = Math.round((Date.now() - o.started) / 1000) + frame * 0;
  return html`<${Panel} title=${t('ai.title')} meta=${t('ai.elapsed', { s: sec })} height=${height} active>
    <${Box} marginTop=${1} marginBottom=${1}><${Text} color=${theme.dim}>${t('ai.note')}</${Text}></${Box}>
    ${o.jobs.map(
      (j) => html`<${Box} key=${j.id}>
        <${Box} width=${3}>${j.status === 'running' ? html`<${Spinner} />` : html`<${Text} color=${j.status === 'done' ? theme.green : theme.red}>${j.status === 'done' ? '✓' : '✗'}</${Text}>`}</${Box}>
        <${Text} wrap="truncate-end" color=${j.status === 'error' ? theme.red : undefined}>${j.label}${j.error ? `  ${t(`error.${j.error.code}`, { detail: j.error.detail ?? '' })}` : ''}</${Text}>
      </${Box}>`,
    )}
  </${Panel}>`;
}

export function AutofixScreen({ o, scan, t, height, width }) {
  const total = scan.summary.startup;
  const chosen = o.fixes.filter((f) => f.on);
  const saved = chosen.reduce((a, f) => a + f.tokens, 0);
  const after = total - saved;
  const barW = Math.max(20, width - 30);
  const rowsAvail = Math.max(1, height - 9);
  const { start, slice } = windowed(o.fixes, o.cur, rowsAvail);
  return html`<${Panel} title=${t('autofix.title')} meta=${t('autofix.count', { n: chosen.length, total: o.fixes.length })} height=${height} active>
    <${Box} marginTop=${1}>
      <${Box} width=${14}><${Text} color=${theme.dim}>${t('autofix.before')}</${Text}></${Box}>
      <${Bar} value=${total} max=${total} width=${barW} color=${theme.dim} />
      <${Box} width=${10} justifyContent="flex-end"><${Text}>${fmt(total)}</${Text}></${Box}>
    </${Box}>
    <${Box}>
      <${Box} width=${14}><${Text} color=${theme.dim}>${t('autofix.after')}</${Text}></${Box}>
      <${Bar} value=${after} max=${total} width=${barW} color=${theme.accent} />
      <${Box} width=${10} justifyContent="flex-end"><${Text} bold color=${theme.accent}>${fmt(after)}</${Text}></${Box}>
    </${Box}>
    <${Box} marginBottom=${1}>
      <${Box} width=${14} />
      <${Text} color=${saved > 0 ? theme.green : saved < 0 ? theme.yellow : theme.dim}>${saved >= 0 ? '−' : '+'}${fmt(Math.abs(saved))} ${t('common.tokens')}  (${total ? Math.round((Math.abs(saved) / total) * 100) : 0}%)</${Text}>
    </${Box}>
    ${slice.map((f, n) => {
      const sel = start + n === o.cur;
      return html`<${Row} key=${f.id} selected=${sel}>
        <${Cell} width=${4} color=${f.on ? theme.green : theme.dim}>${f.on ? '[✓]' : '[ ]'}</${Cell}>
        <${Cell} width=${16} color=${f.on ? theme.accent : theme.dim}>${t(`fix.${f.fix}`)}</${Cell}>
        <${Cell} grow dim=${!f.on}>${t(`todo.${f.kind}.title`, todoVars(f))}</${Cell}>
        <${Cell} width=${8} align="right" color=${!f.on ? theme.dim : f.ai ? theme.accent : f.tokens > 0 ? theme.green : theme.yellow}>${f.ai ? 'AI' : f.tokens > 0 ? `−${fmt(f.tokens)}` : f.tokens < 0 ? `+${fmt(-f.tokens)}` : '—'}</${Cell}>
      </${Row}>`;
    })}
  </${Panel}>`;
}

export function ResultScreen({ o, todos, ignored, t, height, width }) {
  const before = o.before.summary;
  const after = o.after.summary;
  const diff = before.startup - after.startup;
  const barW = Math.max(20, width - 34);
  const cats = CATEGORIES.filter((k) => before.byCategory[k].startup || after.byCategory[k].startup);
  const max = Math.max(1, ...cats.map((k) => before.byCategory[k].startup));
  const manual = todos.filter((x) => !ignored.has(x.id) && !['duplicates', 'idlePlugin', 'idleSkill', 'conflicts'].includes(x.kind));
  return html`<${Panel} title=${t('autofix.resultTitle')} meta=${t('autofix.applied', { n: o.applied.length })} height=${height} active>
    <${Box} marginTop=${1}>
      <${Text} color=${theme.dim}>${t('summary.startup')}  </${Text}>
      <${Text}>${fmt(before.startup)}</${Text}><${Text} color=${theme.dim}> → </${Text}><${Text} bold color=${theme.accent}>${fmt(after.startup)}</${Text}>
      <${Text} color=${diff > 0 ? theme.green : theme.yellow}>  ${diff >= 0 ? '−' : '+'}${fmt(Math.abs(diff))} ${t('common.tokens')} (${before.startup ? Math.round((Math.abs(diff) / before.startup) * 100) : 0}%)</${Text}>
    </${Box}>
    <${Box} flexDirection="column" marginTop=${1}>
      ${cats.map((k) => {
        const b = before.byCategory[k].startup;
        const a = after.byCategory[k].startup;
        return html`<${Box} key=${k}>
          <${Text} color=${catColor[k]}>■ </${Text}>
          <${Box} width=${14}><${Text}>${t(`cat.${k}`)}</${Text}></${Box}>
          <${Bar} value=${a} max=${max} width=${barW} color=${catColor[k]} />
          <${Box} width=${18} justifyContent="flex-end"><${Text} color=${a === b ? theme.dim : undefined}>${a === b ? fmt(a) : `${fmt(b)} → ${fmt(a)}`}</${Text}></${Box}>
        </${Box}>`;
      })}
    </${Box}>
    <${Section} title=${t('autofix.done')}>
      ${o.applied.map((f) => html`<${Text} key=${f.id} wrap="truncate-end"><${Text} color=${theme.green}>✓ </${Text}>${t(`fix.${f.fix}`)}<${Text} color=${theme.dim}>  ${t(`todo.${f.kind}.title`, todoVars(f))}</${Text}></${Text}>`)}
    </${Section}>
    ${manual.length > 0 &&
    html`<${Section} title=${t('autofix.manual', { n: manual.length })}>
      ${manual.slice(0, 6).map((x) => html`<${Text} key=${x.id} wrap="truncate-end"><${Text} color=${LEVEL_COLOR[x.level]}>● </${Text}>${t(`todo.${x.kind}.title`, todoVars(x))}</${Text}>`)}
    </${Section}>`}
  </${Panel}>`;
}

// ---- 重ねて表示する画面 ----

export function diffLines(p, t) {
  const out = [];
  // AI の修正案は、何をなぜ変えたかの説明を先頭に出す
  if (p.notes?.length) {
    out.push({ type: 'heading', text: t('ai.summary') });
    for (const n of p.notes) out.push({ type: 'summary', text: n });
    out.push({ type: 'blank' });
  }
  for (const c of p.changes) {
    const delta = c.tokensAfter - c.tokensBefore;
    out.push({ type: 'file', text: c.display, stats: c.stats, delta, before: c.tokensBefore, after: c.tokensAfter });
    c.hunks.forEach((h, hi) => {
      if (hi > 0) out.push({ type: 'sep' });
      for (const l of h.lines) out.push({ type: 'line', ...l });
    });
    out.push({ type: 'blank' });
  }
  if (p.trash.length) {
    out.push({ type: 'note', text: t('diff.trash') });
    for (const x of p.trash) out.push({ type: 'trash', text: x.display, tokens: x.tokens });
  }
  return out;
}

export function Overlay({ o, t, height, width }) {
  const inner = height - 3;
  if (o.kind === 'diff') {
    const lines = diffLines(o.plan, t);
    // 自動修正はプラグインの無効化のように設定ファイルの差分に出ない分があるので、候補ごとの見込みを足す
    const saved = o.plan.saved != null
      ? o.plan.saved
      : o.autofix
      ? o.autofix.reduce((a, f) => a + f.tokens, 0)
      : o.plan.changes.reduce((a, c) => a + c.tokensBefore - c.tokensAfter, 0) + o.plan.trash.reduce((a, x) => a + (x.tokens || 0), 0);
    const slice = lines.slice(o.scroll, o.scroll + inner);
    return html`<${Panel} title=${t('diff.title')} meta=${saved ? (saved > 0 ? t('diff.saves', { tokens: fmt(saved) }) : t('diff.adds', { tokens: fmt(-saved) })) : ''} height=${height} active>
      ${slice.map((l, n) => html`<${DiffLine} key=${o.scroll + n} l=${l} t=${t} />`)}
    </${Panel}>`;
  }
  if (o.kind === 'view') {
    const slice = o.lines.slice(o.scroll, o.scroll + inner);
    const w = String(o.lines.length).length;
    return html`<${Panel} title=${o.item.display} meta=${`${fmt(o.item.tokens)} ${t('common.tokens')}  ${o.scroll + 1}/${o.lines.length}`} height=${height} active>
      ${slice.map(
        (l, n) => html`<${Box} key=${n}>
          <${Text} color=${theme.border}>${String(o.scroll + n + 1).padStart(w)} │ </${Text}>
          <${Text} wrap="truncate-end" color=${/^\s*#/.test(l) ? theme.accentSoft : /^\s*[-*] /.test(l) ? undefined : undefined}>${l}</${Text}>
        </${Box}>`,
      )}
    </${Panel}>`;
  }
  if (o.kind === 'confirm')
    return html`<${Box} height=${height} alignItems="center" justifyContent="center">
      <${Panel} title=${t('history.restore')} width=${Math.min(70, width - 4)} active>
        <${Text} wrap="wrap">${o.text}</${Text}>
        <${Box} marginTop=${1}><${Hint} k="y" label=${t('keys.yes')} /><${Hint} k="n" label=${t('keys.cancel')} /></${Box}>
      </${Panel}>
    </${Box}>`;
  // help
  const keys = [
    ['↑↓ j k', 'keys.move'],
    ['←→ 1-7', 'keys.tabs'],
    ['enter', 'keys.view'],
    ['e', 'keys.edit'],
    ['x', 'keys.hide'],
    ['d', 'keys.trash'],
    ['p', 'keys.plugin'],
    ['f /', 'keys.filter'],
    ['x', 'keys.ignore'],
    ['F', 'keys.autofix'],
    ['space', 'keys.toggle'],
    ['a', 'keys.scope'],
    ['u', 'keys.undo'],
    ['r', 'keys.rescan'],
    ['q', 'keys.quit'],
  ];
  const terms = ['startup', 'conditional', 'lazy', 'hide', 'trash', 'estimate', 'usage', 'cut', 'startupLoad', 'compactions', 'tokRun', 'rework', 'startCost', 'err', 'editor'];
  return html`<${Panel} title=${t('help.title')} height=${height} active>
    <${Box}>
      <${Box} flexDirection="column" width=${34} marginRight=${2}>
        ${keys.map(([k, l]) => html`<${Box} key=${k + l}><${Box} width=${10}><${Text} color=${theme.accent}>${k}</${Text}></${Box}><${Text}>${t(l)}</${Text}></${Box}>`)}
      </${Box}>
      <${Box} flexDirection="column" flexGrow=${1}>
        ${terms.map((k) => html`<${Box} key=${k} marginBottom=${0}><${Box} width=${16}><${Text} bold>${t(`help.term.${k}`)}</${Text}></${Box}><${Box} flexGrow=${1}><${Text} color=${theme.dim} wrap="wrap">${t(`help.${k}`)}</${Text}></${Box}></${Box}>`)}
      </${Box}>
    </${Box}>
  </${Panel}>`;
}

function DiffLine({ l, t }) {
  if (l.type === 'file')
    return html`<${Box} justifyContent="space-between">
      <${Text} bold>${l.text}</${Text}>
      <${Text}><${Text} color=${theme.green}>+${l.stats.added}</${Text}> <${Text} color=${theme.red}>−${l.stats.removed}</${Text}><${Text} color=${theme.dim}>  ${t('diff.tokens', { before: fmt(l.before), after: fmt(l.after) })}</${Text}></${Text}>
    </${Box}>`;
  if (l.type === 'sep') return html`<${Text} color=${theme.border}>  ┈┈┈</${Text}>`;
  if (l.type === 'blank') return html`<${Text}> </${Text}>`;
  if (l.type === 'note') return html`<${Text} color=${theme.dim}>${l.text}</${Text}>`;
  if (l.type === 'heading') return html`<${Text} bold color=${theme.accent}>${l.text}</${Text}>`;
  if (l.type === 'summary') return html`<${Box}><${Text} color=${theme.accent}>• </${Text}><${Text} wrap="wrap">${l.text}</${Text}></${Box}>`;
  if (l.type === 'trash') return html`<${Text}><${Text} color=${theme.red}>− ${l.text}</${Text}><${Text} color=${theme.dim}>  ${fmt(l.tokens)} ${t('common.tokens')}</${Text}></${Text}>`;
  const add = l.op === '+';
  const del = l.op === '-';
  return html`<${Box} backgroundColor=${add ? '#16301f' : del ? '#3a1a1d' : undefined}>
    <${Text} color=${theme.border}>${String(l.a ?? '').padStart(4)} ${String(l.b ?? '').padStart(4)} </${Text}>
    <${Text} color=${add ? theme.green : del ? theme.red : theme.dim}>${add ? '+' : del ? '−' : ' '} </${Text}>
    <${Text} wrap="truncate-end" color=${add ? theme.green : del ? theme.red : undefined}>${l.text || ' '}</${Text}>
  </${Box}>`;
}
