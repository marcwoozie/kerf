// 複数の画面で使う定数と部品
import { html, Box, Text, theme } from './ui.js';

export const TABS = ['overview', 'memory', 'skills', 'duplicates', 'agents', 'usage', 'history'];

export const SKILL_FILTERS = ['all', 'unused', 'deletable'];

export const LEVEL_COLOR = { cut: theme.red, fix: theme.yellow, tune: theme.blue, warn: theme.yellow, ok: theme.green, few: theme.dim };
export const actionLabel = (a) =>
  !a ? null : a.op?.type === 'trash' ? 'keys.trash' : a.op?.type === 'togglePlugin' ? 'keys.disablePlugin' : a.write ? (a.write.create ? 'keys.createCommand' : 'keys.append') : 'keys.edit';

export const KV = ({ k, v, color }) => html`<${Box}><${Box} width=${14}><${Text} color=${theme.dim}>${k}</${Text}></${Box}><${Text} color=${color} wrap="truncate-end">${v}</${Text}></${Box}>`;
export const Section = ({ title, children }) => html`<${Box} flexDirection="column" marginTop=${1}><${Text} color=${theme.dim} bold>${title}</${Text}>${children}</${Box}>`;
