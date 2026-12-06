// SKILL.md などの YAML frontmatter を読むための小さなパーサ。
// 依存ゼロを優先し、Claude Code の設定ファイルで実際に使われる範囲（スカラー・ブロック文字列・単純な配列）だけを扱う。

const FM_RE = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/;

export function splitFrontmatter(text) {
  const m = FM_RE.exec(text);
  if (!m) return { raw: null, data: {}, body: text, bodyStart: 0 };
  return { raw: m[1], data: parseYamlLite(m[1]), body: text.slice(m[0].length), bodyStart: m[0].length };
}

function unquote(v) {
  v = v.trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    const inner = v.slice(1, -1);
    return v[0] === '"' ? inner.replace(/\\"/g, '"').replace(/\\n/g, '\n') : inner.replace(/''/g, "'");
  }
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (v.startsWith('[') && v.endsWith(']')) {
    return v.slice(1, -1).split(',').map((s) => unquote(s)).filter((s) => s !== '');
  }
  return v;
}

export function parseYamlLite(src) {
  const data = {};
  const lines = src.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    const key = m[1];
    const rest = m[2];
    if (/^[|>][+-]?\s*$/.test(rest)) {
      // ブロック文字列
      const folded = rest.startsWith('>');
      const buf = [];
      while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]) || lines[i + 1] === '')) {
        buf.push(lines[++i].trim());
      }
      data[key] = folded ? buf.join(' ').replace(/\s+/g, ' ').trim() : buf.join('\n').trim();
    } else if (rest === '') {
      // 配列（- item）またはネストしたマップ。配列だけ拾う
      const arr = [];
      while (i + 1 < lines.length && /^\s+-\s+/.test(lines[i + 1])) {
        arr.push(unquote(lines[++i].replace(/^\s+-\s+/, '')));
      }
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) i++;
      data[key] = arr.length ? arr : '';
    } else {
      // 次行以降に続く複数行のプレーンスカラー
      let v = rest;
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1]) && !/^\s+-\s/.test(lines[i + 1])) {
        v += ' ' + lines[++i].trim();
      }
      data[key] = unquote(v);
    }
  }
  return data;
}

// frontmatter のキーを1つ設定（value === null なら削除）した新しいテキストを返す
export function setFrontmatterKey(text, key, value) {
  const line = value === null ? null : `${key}: ${value}`;
  const m = FM_RE.exec(text);
  if (!m) {
    if (line === null) return text;
    return `---\n${line}\n---\n${text}`;
  }
  const nl = m[0].includes('\r\n') ? '\r\n' : '\n';
  const lines = m[1].split(/\r?\n/);
  const idx = lines.findIndex((l) => l.startsWith(`${key}:`));
  if (idx >= 0) {
    if (line === null) lines.splice(idx, 1);
    else lines[idx] = line;
  } else if (line !== null) {
    lines.push(line);
  }
  const trailing = m[0].endsWith('\n') ? nl : '';
  return `---${nl}${lines.join(nl)}${nl}---${trailing}` + text.slice(m[0].length);
}
