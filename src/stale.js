import fs from 'node:fs';
import path from 'node:path';

// CLAUDE.md やルールに書かれたパスとスクリプト名のうち、今のリポジトリに無いものを探す。
// 古い指示は Claude に存在しないファイルを探させたり、消えたコマンドを実行させたりする。
//   path   … `server/internal/foo.go` のようにバッククォートで囲まれたパス
//   script … `npm run lint` や `make deploy` の lint / deploy

// ファイルとして扱う拡張子。`crypto.Sealed` や `window.KD` のようなコード上の名前を除くため
const FILE_EXT = /\.(md|mdx|go|ts|tsx|js|mjs|cjs|jsx|json|ya?ml|toml|dart|swift|kt|kts|java|py|rb|rs|sh|sql|proto|css|scss|html|xml|txt|env|lock|mod|sum|gradle|plist|tf|tfvars|ini|cfg|conf|csv)$/i;

// パスらしいかどうか。スラッシュ区切りか、ファイルの拡張子が付いた名前
function looksLikePath(s) {
  if (s.length > 160 || /\s/.test(s) || /[*{}<>$[\]()=:;,'"|]/.test(s)) return false;
  if (/^(https?|git|ssh):|^[@~]|^\d/.test(s)) return false;
  if (!/^[\w.@+/-]+$/.test(s)) return false;
  if (s.includes('/')) {
    // a/b だけの短いものはパスとは限らない（「読み/書き」「iOS/Android」など）
    const parts = s.replace(/\/$/, '').split('/').filter(Boolean);
    return parts.length >= 2 && (parts.length >= 3 || FILE_EXT.test(s) || s.endsWith('/') || s.startsWith('.'));
  }
  // chart.js / opentype.js のようなライブラリ名は、ファイル名と区別できないので見ない
  if (/^[a-z0-9-]+\.js$/.test(s)) return false;
  return FILE_EXT.test(s);
}

function scriptsOf(projectDir) {
  const out = { npm: null, make: null };
  try {
    out.npm = new Set(Object.keys(JSON.parse(fs.readFileSync(path.join(projectDir, 'package.json'), 'utf8')).scripts || {}));
  } catch {}
  try {
    const mk = fs.readFileSync(path.join(projectDir, 'Makefile'), 'utf8');
    out.make = new Set([...mk.matchAll(/^([\w.-]+)\s*:(?!=)/gm)].map((m) => m[1]));
  } catch {}
  return out;
}

// リポジトリ内の相対パスを集める（.git や node_modules、worktree は除く）。
// `internal/platform/ids` のようにサブディレクトリからの相対で書かれていても見つけられるようにする
function repoPaths(projectDir, limit = 50000) {
  const out = [];
  const skip = new Set(['.git', 'node_modules', 'build', 'dist', '.dart_tool', 'Pods', '.venv', 'vendor', 'target', '.next', 'worktrees']);
  const stack = [''];
  while (stack.length && out.length < limit) {
    const rel = stack.pop();
    let ents;
    try {
      ents = fs.readdirSync(path.join(projectDir, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of ents) {
      if (skip.has(e.name)) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      out.push(r);
      if (e.isDirectory()) stack.push(r);
    }
  }
  return out;
}

export function findStale(items, projectDir) {
  const targets = items.filter((it) => it.group === 'memory' && it.path && it.path.startsWith(projectDir + path.sep) && it.load !== 'off');
  if (!targets.length) return [];
  const scripts = scriptsOf(projectDir);
  let paths = null;
  const out = [];
  for (const it of targets) {
    const text = it.contextText || '';
    let inFence = false;
    text.split('\n').forEach((line, i) => {
      if (/^\s*(```|~~~)/.test(line)) {
        inFence = !inFence;
        return;
      }
      const spans = inFence ? [] : [...line.matchAll(/`([^`\n]+)`/g)].map((m) => m[1].trim());
      // コードブロックの中は、スクリプトの呼び出しだけを見る
      const cmds = inFence ? [line.trim()] : spans;
      for (const c of cmds) {
        const npm = /^(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?([\w:.-]+)/.exec(c);
        if (npm && scripts.npm && !['install', 'i', 'ci', 'add', 'exec', 'dlx', 'x', 'test', 'start', 'run', 'init', 'create', 'publish', 'link', 'update', 'remove'].includes(npm[1]) && !scripts.npm.has(npm[1]))
          out.push({ itemId: it.id, display: it.display, line: i + 1, ref: npm[0], kind: 'script' });
        const mk = /^make\s+([\w.-]+)/.exec(c);
        if (mk && scripts.make && !scripts.make.has(mk[1])) out.push({ itemId: it.id, display: it.display, line: i + 1, ref: mk[0], kind: 'script' });
      }
      for (const s of spans) {
        if (!looksLikePath(s) || /[*{}<>$]/.test(s)) continue;
        const rel = s.replace(/^\.\//, '').replace(/\/$/, '');
        const candidates = [path.resolve(projectDir, rel), path.resolve(path.dirname(it.path), rel)];
        if (candidates.some((p) => fs.existsSync(p))) continue;
        // サブディレクトリからの相対や、ファイル名だけの書き方なら、どこかに末尾が一致するものがあれば良しとする
        paths ||= repoPaths(projectDir);
        if (paths.some((p) => p === rel || p.endsWith(`/${rel}`))) continue;
        out.push({ itemId: it.id, display: it.display, line: i + 1, ref: s, kind: 'path' });
      }
    });
  }
  return out;
}
