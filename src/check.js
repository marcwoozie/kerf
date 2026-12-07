import path from 'node:path';
import { discover } from './discover.js';
import { measure, findDuplicates } from './analyze.js';
import { findStale } from './stale.js';

// kerf check: CI や pre-commit 向けの検査。会話記録も claude コマンドもない環境で動くように、
// リポジトリの中のファイルだけを見て、トークン数は手元の推定で数える。
//   error   … 設定した上限を超えた / 存在しないパスやスクリプトを書いている
//   warning … 上限を設定していないときの大きさの目安（sizeLevel）、メモリファイルをまたいだ重複行
//             （--strict のときは error と同じく失敗にする）
export async function runCheck(projectDir, { maxTokens = 1500, maxTotal = null, sizeLevel = 'error' } = {}) {
  const { items, project } = await discover(projectDir);
  measure(items);
  const dir = project.dir;
  const inRepo = (it) => it.path && it.path.startsWith(dir + path.sep);
  const rel = (p) => path.relative(dir, p);
  const memory = items.filter((it) => it.group === 'memory' && inRepo(it) && it.load !== 'off');
  const startup = memory.filter((it) => it.load === 'startup');
  const problems = [];

  for (const it of startup)
    if (maxTokens && it.tokens > maxTokens) problems.push({ level: sizeLevel, kind: 'size', file: rel(it.path), line: 1, vars: { tokens: it.tokens, max: maxTokens } });
  const total = startup.reduce((a, it) => a + it.tokens, 0);
  if (maxTotal && total > maxTotal) problems.push({ level: 'error', kind: 'total', file: null, line: null, vars: { tokens: total, max: maxTotal } });

  const byId = Object.fromEntries(memory.map((it) => [it.id, it]));
  for (const s of findStale(memory, dir)) problems.push({ level: 'error', kind: s.kind === 'script' ? 'staleScript' : 'stalePath', file: rel(byId[s.itemId].path), line: s.line, vars: { ref: s.ref } });

  // 重複は、どの出現もリポジトリの中にあるものだけ（ユーザーの ~/.claude/CLAUDE.md との重複は CI では見えない）
  for (const g of findDuplicates(memory)) {
    const [first, ...rest] = g.occurrences;
    for (const o of rest) problems.push({ level: 'warning', kind: 'duplicate', file: rel(byId[o.itemId].path), line: o.line, vars: { first: `${rel(byId[first.itemId].path)}:${first.line}`, text: o.text.trim().slice(0, 80) } });
  }

  return {
    files: startup.map((it) => ({ file: rel(it.path), tokens: it.tokens })),
    total,
    limits: { maxTokens, maxTotal },
    problems,
  };
}
