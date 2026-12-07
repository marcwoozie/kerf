import fs from 'node:fs';
import path from 'node:path';
import { homeDir } from './paths.js';

// .kerfconfig を読む。置き場所は2つで、リポジトリのものがユーザーのものより優先する。
//   ~/.kerfconfig            … すべてのリポジトリに効く
//   <リポジトリ>/.kerfconfig … そのリポジトリだけ
// 書き方は key = value の1行1設定。# 以降はコメント、[section] で見出しを付けられる。
//
//   editor = nvim
//   lang = ja
//   days = 30
//
//   [thresholds]
//   large_memory = 1500
//   rework = 0.25

export const DEFAULTS = {
  editor: null,
  lang: null,
  days: 30,
  measure: 'claude',
  ai: { model: null },
  thresholds: {
    large_memory: 1500, // これ以上のトークンの CLAUDE.md などを「大きい」とする
    habit_sessions: 3, // 何セッションで繰り返したら「毎回言っている」とするか
    trivial_tool_calls: 2, // エージェント: ツール呼び出しの中央値がこれ以下なら削除候補
    rework: 0.25, // エージェント: 手戻りの割合がこれ以上なら要修正
    success: 0.8, // エージェント: 完了率がこれ未満なら要修正
    tool_errors: 0.1, // エージェント: ツールエラーの割合がこれ以上なら要修正
    report_chars: 8000, // エージェント: 報告の平均文字数がこれ以上なら調整
    peak_context: 150000, // エージェント: 最大コンテキストの平均がこれ以上なら調整
  },
  // kerf notify（SessionStart フック）。起動時トークンが1週間前よりこれだけ増えたら知らせる
  notify: { min_increase: 1000 },
  // kerf check（CI 向け）。リポジトリの .kerfconfig に書けば、チームで同じ上限を使える
  check: {
    max_tokens: null, // 起動時に読み込まれるファイル1つの上限。未設定なら large_memory を目安に warning だけ出す
    max_total: null, // 起動時に読み込まれるリポジトリのファイルの合計の上限。未設定なら見ない
  },
};

export const userConfigPath = () => path.join(homeDir(), '.kerfconfig');
export const projectConfigPath = (dir) => path.join(dir, '.kerfconfig');

function parseValue(raw) {
  const v = raw.trim();
  if (/^".*"$|^'.*'$/.test(v)) return v.slice(1, -1);
  if (v === 'true' || v === 'false') return v === 'true';
  if (/^-?\d+(\.\d+)?$/.test(v.replace(/_/g, ''))) return Number(v.replace(/_/g, ''));
  return v;
}

export function parseConfig(text, file = '.kerfconfig') {
  const out = {};
  const errors = [];
  let section = null;
  text.split('\n').forEach((line, i) => {
    const s = line.replace(/(^|\s)#.*$/, '').trim();
    if (!s) return;
    const sec = /^\[([\w-]+)\]$/.exec(s);
    if (sec) {
      section = sec[1].replace(/-/g, '_');
      return;
    }
    const kv = /^([\w-]+)\s*=\s*(.*)$/.exec(s);
    if (!kv) return errors.push(`${file}:${i + 1}: ${line.trim()}`);
    const key = kv[1].replace(/-/g, '_');
    const target = section ? (out[section] ||= {}) : out;
    target[key] = parseValue(kv[2]);
  });
  return { values: out, errors };
}

function merge(base, over) {
  const out = { ...base };
  for (const [k, v] of Object.entries(over || {})) out[k] = v && typeof v === 'object' && !Array.isArray(v) ? merge(base[k] || {}, v) : v;
  return out;
}

// 既定値 ← ~/.kerfconfig ← リポジトリの .kerfconfig の順に重ねる。sources には読めたファイルを入れる
export function loadConfig(projectDir) {
  let values = DEFAULTS;
  const sources = [];
  const errors = [];
  for (const file of [userConfigPath(), projectDir && projectConfigPath(projectDir)].filter(Boolean)) {
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const r = parseConfig(text, file);
    values = merge(values, r.values);
    sources.push(file);
    errors.push(...r.errors);
  }
  return { ...values, sources, errors };
}

// 平らな key=value の一覧にする（kerf config の表示用）
export function flatten(values, prefix = '') {
  const out = [];
  for (const [k, v] of Object.entries(values)) {
    if (['sources', 'errors'].includes(k)) continue;
    if (v && typeof v === 'object') out.push(...flatten(v, `${prefix}${k}.`));
    else out.push([`${prefix}${k}`, v]);
  }
  return out;
}

export const TEMPLATE = `# kerf の設定。~/.kerfconfig はすべてのリポジトリ、リポジトリ直下の .kerfconfig はそこだけに効きます
# 書いていない項目は既定値になります。kerf config で今の設定を確認できます

# editor = nvim        # e で開くエディタ（既定: $KERF_EDITOR、$VISUAL、$EDITOR、vi の順）
# lang = ja            # 表示言語 en / ja
# days = 30            # この日数使っていなければ「未使用」
# measure = claude     # claude: Claude Code の /context で実測する / estimate: 手元の推定だけ（速い）

[ai]
# model = claude-sonnet-5-5   # AI で直すときに claude -p に渡すモデル（既定: Claude Code の設定のまま）

[thresholds]
# large_memory = 1500         # これ以上のトークンの CLAUDE.md などを「大きい」とする
# habit_sessions = 3          # 何セッションで繰り返したら「毎回言っている」とするか
# trivial_tool_calls = 2      # エージェント: ツール呼び出しの中央値がこれ以下なら削除候補
# rework = 0.25               # エージェント: 手戻りの割合がこれ以上なら要修正
# success = 0.8               # エージェント: 完了率がこれ未満なら要修正
# tool_errors = 0.1           # エージェント: ツールエラーの割合がこれ以上なら要修正
# report_chars = 8000         # エージェント: 報告の平均文字数がこれ以上なら調整
# peak_context = 150000       # エージェント: 最大コンテキストの平均がこれ以上なら調整

[notify]
# min_increase = 1000         # kerf notify: 起動時トークンが1週間前よりこれだけ増えたら知らせる

[check]
# max_tokens = 1500           # kerf check: 起動時に読み込まれるファイル1つの上限。超えると失敗（未設定なら warning だけ）
# max_total = 4000            # kerf check: リポジトリのファイルの合計の上限（既定: 見ない）
`;
