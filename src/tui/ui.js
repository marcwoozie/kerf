// TUI の共通部品。JSX のビルドを避けるため htm でテンプレートを書く
import React from 'react';
import htm from 'htm';
import { Box, Text, useAnimation } from 'ink';

export const html = htm.bind(React.createElement);

export const theme = {
  // ロゴの青。accentSoft は見出しの文字など、暗い背景で読ませたいところに使う明るめの青
  accent: '#0276c6',
  accentSoft: '#5ea8e4',
  green: '#8ccf7e',
  yellow: '#e5c07b',
  red: '#ef6b73',
  blue: '#6cb6ff',
  cyan: '#5fc9c4',
  magenta: '#f78fb3',
  border: '#3b414c',
  borderActive: '#0276c6',
  // ターミナルの gray（bright black）はテーマによって暗すぎるので、明るめの値を直接指定する
  dim: '#a3acb9',
  selBg: '#2a2f3a',
};

export const catColor = {
  memory: theme.accent,
  import: theme.accentSoft,
  rule: theme.yellow,
  automemory: theme.magenta,
  // CLAUDE.md（accent の青）と並んでも見分けられるように、スキルは青緑にする
  skill: theme.cyan,
  command: '#b8c4d6',
  agent: theme.green,
  builtin: '#6e7681',
};

export const fmt = (n) => Number(n || 0).toLocaleString('en-US');
export const compact = (n) =>
  n == null ? '—' : n < 1000 ? String(n) : Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(n).toLowerCase();
export const rate = (r) => (r == null ? '—' : `${Math.round(r * 100)}%`);
export const day = (iso) => (iso ? iso.slice(0, 10) : '—');

export function fmtMs(ms) {
  if (ms == null) return '—';
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  return m < 60 ? `${m}m${String(Math.round((ms % 60_000) / 1000)).padStart(2, '0')}s` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`;
}

// 1/8 単位まで描ける横棒
export function Bar({ value, max, width = 20, color = theme.accent }) {
  const eighths = Math.round((Math.max(0, value) / (max || 1)) * width * 8);
  const full = Math.min(width, Math.floor(eighths / 8));
  const rem = full < width ? eighths % 8 : 0;
  const fill = '█'.repeat(full) + (rem ? ' ▏▎▍▌▋▊▉'[rem] : '');
  const track = '─'.repeat(Math.max(0, width - full - (rem ? 1 : 0)));
  return html`<${Text}><${Text} color=${color}>${fill}</${Text}><${Text} color=${theme.border}>${track}</${Text}></${Text}>`;
}

// カテゴリごとに色を変えた積み上げ棒。末尾に削れる量をハッチで示す
export function StackBar({ segments, total, cut = 0, width = 60 }) {
  const parts = [];
  let used = 0;
  segments.forEach((s, i) => {
    const w = i === segments.length - 1 ? Math.max(0, width - used) : Math.max(s.value > 0 ? 1 : 0, Math.round((s.value / (total || 1)) * width));
    used += w;
    parts.push({ ...s, w });
  });
  // 削れる量は棒の右端から重ねて表示する
  let cutW = Math.min(width, Math.round((cut / (total || 1)) * width));
  const out = [];
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i];
    const c = Math.min(p.w, cutW);
    cutW -= c;
    out.unshift(
      html`<${Text} key=${p.key}><${Text} color=${p.color}>${'█'.repeat(p.w - c)}</${Text}><${Text} color=${p.color}>${'▚'.repeat(c)}</${Text}></${Text}>`,
    );
  }
  return html`<${Text}>${out}</${Text}>`;
}

export function Spinner({ color = theme.accent }) {
  const { frame } = useAnimation({ interval: 80 });
  const frames = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
  return html`<${Text} color=${color}>${frames[frame % frames.length]}</${Text}>`;
}

export function Kbd({ k }) {
  return html`<${Text} color="black" backgroundColor="#9aa1ad"> ${k} </${Text}>`;
}

// 表示幅（全角は2）
export function textWidth(str) {
  let w = 0;
  for (const ch of String(str)) w += /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(ch) ? 2 : 1;
  return w;
}
export const hintWidth = (k, label) => textWidth(k) + 2 + 1 + textWidth(label) + 2;

export function Hint({ k, label }) {
  return html`<${Box} marginRight=${2}><${Kbd} k=${k} /><${Text} color=${theme.dim}> ${label}</${Text}></${Box}>`;
}

// 枠付きパネル。1行目にタイトルと補足を置く
export function Panel({ title, meta, active = false, width, height, flexGrow, children, paddingX = 1 }) {
  return html`<${Box}
    flexDirection="column"
    borderStyle="round"
    borderColor=${active ? theme.borderActive : theme.border}
    paddingX=${paddingX}
    width=${width}
    height=${height}
    flexGrow=${flexGrow}
    flexShrink=${1}
    overflow="hidden"
  >
    ${title != null &&
    html`<${Box} justifyContent="space-between" flexShrink=${0}>
      <${Text} bold color=${active ? theme.accent : undefined} wrap="truncate">${title}</${Text}>
      ${meta != null && html`<${Text} color=${theme.dim} wrap="truncate"> ${meta}</${Text}>`}
    </${Box}>`}
    <${Box} flexDirection="column" flexShrink=${0}>${React.Children.toArray(children)}</${Box}>
  </${Box}>`;
}

// 1行のセル。width を指定すると切り詰め、無ければ残り幅を使う
export function Cell({ width, grow, align = 'left', color, bold, dim, children, strike }) {
  // grow のセルは基準幅 0 から残り幅を使う。内容の長さで行が押し広げられて折り返すのを防ぐ
  return html`<${Box} width=${width} flexGrow=${grow ? 1 : 0} flexShrink=${grow ? 1 : 0} flexBasis=${grow ? 0 : undefined} justifyContent=${align === 'right' ? 'flex-end' : 'flex-start'} marginRight=${1} overflow="hidden">
    <${Text} wrap="truncate-end" color=${dim ? theme.dim : color} bold=${bold} strikethrough=${strike}>${children}</${Text}>
  </${Box}>`;
}

// カーソル付きの行
export function Row({ selected, children }) {
  return html`<${Box} backgroundColor=${selected ? theme.selBg : undefined}>
    <${Text} color=${selected ? theme.accent : theme.border}>${selected ? '▌' : ' '}</${Text}>
    <${Box} flexGrow=${1}>${children}</${Box}>
  </${Box}>`;
}

// カーソル位置が見えるように表示範囲をずらす
export function windowed(items, cursor, size) {
  if (items.length <= size) return { start: 0, slice: items };
  const start = Math.max(0, Math.min(items.length - size, cursor - Math.floor(size / 2)));
  return { start, slice: items.slice(start, start + size) };
}

export function ScrollInfo({ start, size, total }) {
  if (total <= size) return null;
  return html`<${Text} color=${theme.dim}>${start + 1}–${Math.min(total, start + size)} / ${total}</${Text}>`;
}

export const Dim = ({ children }) => html`<${Text} color=${theme.dim}>${children}</${Text}>`;
export { Box, Text };
