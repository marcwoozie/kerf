import { spawn } from 'node:child_process';

// Claude Code 自身に数えさせる。`claude -p /context` はモデルを呼ばずに（費用 0、数秒で）
// /context と同じ表を返すので、メモリ・スキル・エージェントのトークン数はこれを正とする。
// システムツールの量は -p と対話モードで変わるので使わない。

const claudeBin = () => process.env.KERF_CLAUDE_BIN || 'claude';

// "3.1k" "~120" "< 20" "288" をトークン数にする
export function parseTokens(s) {
  const t = String(s).trim();
  if (/^<\s*\d+/.test(t)) return Math.round(Number(t.replace(/[^\d.]/g, '')) / 2);
  const m = /([\d.]+)\s*([km]?)/i.exec(t.replace(/[~,]/g, ''));
  if (!m) return null;
  const n = Number(m[1]) * (m[2].toLowerCase() === 'k' ? 1000 : m[2].toLowerCase() === 'm' ? 1_000_000 : 1);
  return Math.round(n);
}

// /context の Markdown から表を見出しごとに取り出す
export function parseContext(md) {
  const sections = {};
  let current = null;
  for (const line of md.split('\n')) {
    const h = /^#{2,3}\s+(.+?)\s*$/.exec(line);
    if (h) {
      current = h[1].trim().toLowerCase();
      sections[current] = [];
      continue;
    }
    if (!current || !line.startsWith('|') || /^\|\s*-/.test(line)) continue;
    const cells = line.split('|').slice(1, -1).map((c) => c.trim());
    sections[current].push(cells);
  }
  // 1行目は見出し行なので除く
  const rows = (name) => (sections[name] || []).slice(1);
  const out = { categories: {}, memory: new Map(), skills: new Map(), agents: new Map() };
  for (const [name, tokens] of rows('estimated usage by category')) out.categories[name] = parseTokens(tokens);
  for (const [, file, tokens] of rows('memory files')) out.memory.set(file, parseTokens(tokens));
  for (const [name, source, tokens] of rows('skills')) out.skills.set(name, { source, tokens: parseTokens(tokens) });
  for (const [name, source, tokens] of rows('custom agents')) out.agents.set(name, { source, tokens: parseTokens(tokens) });
  return out;
}

export function claudeContext(projectDir, { timeout = 30000 } = {}) {
  return new Promise((resolve) => {
    let out = '';
    let child;
    try {
      child = spawn(claudeBin(), ['-p', '/context', '--output-format', 'json', '--no-session-persistence'], { cwd: projectDir, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      return resolve(null);
    }
    const timer = setTimeout(() => child.kill('SIGTERM'), timeout);
    child.stdout.on('data', (d) => (out += d));
    child.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.on('close', () => {
      clearTimeout(timer);
      try {
        const json = JSON.parse(out);
        if (json.is_error || !/Context Usage/.test(json.result || '')) return resolve(null);
        resolve(parseContext(json.result));
      } catch {
        resolve(null);
      }
    });
  });
}

// discover の項目に実測値を当てる。見つかった項目は measured を立て、
// Claude Code 組み込みのスキル（kerf からは変えられない）の合計は builtIn として返す
export function applyContext(items, ctx) {
  let matched = 0;
  for (const it of items) {
    let hit = null;
    if (it.group === 'memory') hit = ctx.memory.get(it.path) ?? null;
    else if (it.kind === 'agent') hit = ctx.agents.get(it.name)?.tokens ?? ctx.agents.get(it.shortName)?.tokens ?? null;
    else if (it.group === 'skills') hit = ctx.skills.get(it.name)?.tokens ?? ctx.skills.get(it.shortName)?.tokens ?? null;
    if (hit == null) continue;
    // 見出しごとの内訳は推定しか出せないので、推定との比を残して割り振りに使う
    it.scale = it.tokens ? hit / it.tokens : 1;
    it.tokens = hit;
    it.measured = true;
    matched++;
  }
  let builtIn = 0;
  let builtInCount = 0;
  for (const [, s] of ctx.skills)
    if (/^built-in$/i.test(s.source)) {
      builtIn += s.tokens || 0;
      builtInCount++;
    }
  return { matched, builtIn, builtInCount };
}
