// 画面の枠: ヘッダー、タブ、フッター、読み込み中
import { html, Box, Text, theme, fmt, Bar, Spinner, Hint, hintWidth } from './ui.js';
import { tildify } from '../paths.js';
import { TABS, actionLabel } from './shared.js';

export function Header({ project, scan, busy, t }) {
  const disp = tildify(project);
  const i = disp.lastIndexOf('/');
  return html`<${Box} paddingX=${1} justifyContent="space-between">
    <${Box}>
      <${Text} backgroundColor=${theme.accent} color="black" bold> kerf </${Text}>
      <${Text} color=${theme.dim}>  ${disp.slice(0, i + 1)}</${Text}><${Text} bold>${disp.slice(i + 1)}</${Text}>
    </${Box}>
    <${Box}>
      ${busy && html`<${Box} marginRight=${1}><${Spinner} /></${Box}>`}
      ${scan &&
      html`<${Text}><${Text} bold>${fmt(scan.summary.startup)}</${Text}><${Text} color=${theme.dim}> ${t('common.tokens')} · ${scan.measured ? t('common.measured') : t('common.estimate')}</${Text}></${Text}>`}
    </${Box}>
  </${Box}>`;
}

export function Tabs({ tab, counts, t }) {
  return html`<${Box} paddingX=${1} marginTop=${0}>
    ${TABS.map((x, i) => {
      const on = x === tab;
      const n = counts[x];
      return html`<${Box} key=${x} marginRight=${1}>
        <${Text} backgroundColor=${on ? theme.selBg : undefined} color=${on ? theme.accent : theme.dim} bold=${on}> ${i + 1} ${t(`nav.${x}`)}${n ? html`<${Text} color=${theme.yellow}> ${n}</${Text}>` : ''} </${Text}>
      </${Box}>`;
    })}
  </${Box}>`;
}

export function Footer({ t, tab, overlay, toast, typing, item, width, aiOk }) {
  if (toast)
    return html`<${Box} paddingX=${1}><${Text} color=${toast.kind === 'error' ? theme.red : theme.green}>${toast.kind === 'error' ? '✗' : '✓'} ${toast.text}</${Text}></${Box}>`;
  let hints;
  if (typing) hints = [['enter', 'keys.done'], ['esc', 'keys.done']];
  else if (overlay?.kind === 'generating') hints = [['esc', 'keys.cancel']];
  else if (overlay?.kind === 'autofix') hints = [['↑↓', 'keys.move'], ['space', 'keys.toggle'], ['a', 'keys.all'], ['enter', 'keys.review'], ['esc', 'keys.cancel']];
  else if (overlay?.kind === 'result') hints = [['enter', 'keys.close'], ['u', 'keys.undoAll']];
  else if (overlay?.kind === 'diff') hints = [['y', 'keys.write'], ['n', overlay.back ? 'keys.back' : 'keys.cancel'], ['↑↓', 'keys.scroll']];
  else if (overlay?.kind === 'confirm') hints = [['y', 'keys.yes'], ['n', 'keys.cancel']];
  else if (overlay?.kind === 'view') hints = [['e', 'keys.edit'], ['↑↓', 'keys.scroll'], ['esc', 'keys.close']];
  else if (overlay) hints = [['esc', 'keys.close']];
  else {
    const it = item?.item;
    const td = item?.todo;
    const per = {
      overview: td
        ? [...(td.target ? [['enter', 'keys.go']] : []), ...(aiOk ? [['i', 'keys.ai']] : []), ...(td.action ? [[td.action.key, actionLabel(td.action)]] : []), ['x', item.ignored ? 'keys.unignore' : 'keys.ignore'], ['F', 'keys.autofix']]
        : [],
      memory: [['enter', 'keys.view'], ['e', 'keys.edit'], ['d', 'keys.trash']],
      skills: it?.readOnly
        ? [['enter', 'keys.view'], ...(it?.plugin ? [['p', 'keys.plugin']] : []), ['f', 'keys.filter'], ['/', 'keys.search']]
        : [['enter', 'keys.view'], ['e', 'keys.edit'], ['x', it?.load === 'off' ? 'keys.unhide' : 'keys.hide'], ['d', 'keys.trash'], ['f', 'keys.filter'], ['/', 'keys.search']],
      duplicates: [['space', 'keys.toggle'], ['enter', 'keys.review']],
      agents: item?.diag?.def && !item.diag.def.readOnly ? [['enter', 'keys.view'], ['e', 'keys.edit'], ['d', 'keys.trash'], ['a', 'keys.scope']] : [['a', 'keys.scope']],
      usage: [],
      history: [['u', 'keys.undo']],
    }[tab];
    // 幅に収まらないときは、画面ごとのキーを後ろから省く（? と q は残す）
    const fixed = [['?', 'keys.help'], ['q', 'keys.quit']];
    const head = [['↑↓', 'keys.move'], ...per, ['←→', 'keys.tabs']];
    const room = width - 2 - fixed.reduce((a, [k, l]) => a + hintWidth(k, t(l)), 0);
    let used = 0;
    const shown = [];
    for (const h of head) {
      used += hintWidth(h[0], t(h[1]));
      if (used > room) break;
      shown.push(h);
    }
    hints = [...shown, ...fixed];
  }
  return html`<${Box} paddingX=${1}>${hints.map(([k, l]) => html`<${Hint} key=${k + l} k=${k} label=${t(l)} />`)}</${Box}>`;
}

export function Loading({ t, progress, height }) {
  return html`<${Box} height=${height} flexDirection="column" alignItems="center" justifyContent="center">
    <${Box}><${Spinner} /><${Text}> ${t('common.loading')}</${Text}></${Box}>
    ${progress &&
    html`<${Box} marginTop=${1}><${Bar} value=${progress.done} max=${progress.total} width=${30} /><${Text} color=${theme.dim}> ${progress.done}/${progress.total} ${t('loading.transcripts')}</${Text}></${Box}>`}
  </${Box}>`;
}
