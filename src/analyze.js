import { estimateTokens } from './tokens.js';
import { shortId } from './fsutil.js';

export const CATEGORIES = ['memory', 'import', 'rule', 'automemory', 'skill', 'command', 'agent', 'builtin'];

// 各項目に推定のトークン数を付ける。Claude Code の実測が取れたら、あとで context.js が上書きする
export function measure(items) {
  for (const it of items) {
    it.tokens = estimateTokens(it.contextText);
    if (it.fullText !== undefined) it.fullTokens = estimateTokens(it.fullText);
  }
}

// builtIn は Claude Code 組み込みのスキルの合計。kerf からは変えられないが、起動時の量には入る
export function summarize(items, { builtIn = 0, builtInCount = 0 } = {}) {
  const byCategory = Object.fromEntries(CATEGORIES.map((c) => [c, { startup: 0, conditional: 0, lazy: 0, off: 0, count: 0 }]));
  let startup = 0;
  for (const it of items) {
    const c = byCategory[it.kind];
    c[it.load] += it.tokens;
    c.count++;
    if (it.load === 'startup') startup += it.tokens;
  }
  byCategory.builtin.startup = builtIn;
  byCategory.builtin.count = builtInCount;
  return { startup: startup + builtIn, byCategory };
}

// ---- 重複検出 ------------------------------------------------------------

export function normalizeLine(line) {
  return line
    .trim()
    .replace(/^(?:[-*+]|\d+[.)])\s+/, '') // 箇条書き記号
    .replace(/^>\s*/, '')
    .replace(/^\[[ xX]\]\s+/, '')
    .replace(/[*_`]/g, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function isTrivial(norm, raw) {
  if (norm.length < 8) return true;
  if (/^#+\s/.test(raw.trim()) && norm.length < 24) return true; // 短い見出しは重複しがち
  if (/^[\s|:\-=_*#>]+$/.test(norm)) return true; // 罫線・表の区切り
  // 表の見出し行のように短いセルだけの行は構造上どうしても重複する
  if (raw.trim().startsWith('|') && norm.split('|').every((c) => c.trim().length <= 8)) return true;
  return false;
}

function trigrams(s) {
  const set = new Set();
  const t = ` ${s} `;
  for (let i = 0; i < t.length - 2; i++) set.add(t.slice(i, i + 3));
  return set;
}

function jaccard(a, b) {
  let inter = 0;
  const [small, big] = a.size < b.size ? [a, b] : [b, a];
  for (const x of small) if (big.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

export function collectLines(items) {
  const lines = [];
  for (const it of items) {
    if (it.group !== 'memory' || it.load === 'off') continue;
    let inFence = false;
    // 先頭の frontmatter はメタデータなので比較対象から外す
    const fm = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(it.contextText);
    const skip = fm ? fm[0].split('\n').length - 1 : 0;
    it.contextText.split('\n').forEach((raw, i) => {
      if (i < skip) return;
      if (/^\s*(```|~~~)/.test(raw)) {
        inFence = !inFence;
        return;
      }
      if (inFence) return;
      const norm = normalizeLine(raw);
      if (isTrivial(norm, raw)) return;
      lines.push({ itemId: it.id, display: it.display, load: it.load, line: i + 1, text: raw, norm });
    });
  }
  return lines;
}

export function findDuplicates(items, { near = true, threshold = 0.82, maxLines = 4000 } = {}) {
  const lines = collectLines(items);
  const groups = [];
  const byNorm = new Map();
  for (const l of lines) {
    if (!byNorm.has(l.norm)) byNorm.set(l.norm, []);
    byNorm.get(l.norm).push(l);
  }
  for (const [norm, occ] of byNorm) {
    if (occ.length < 2) continue;
    groups.push({
      id: shortId('exact', norm),
      type: 'exact',
      similarity: 1,
      wasted: estimateTokens(occ[0].text) * (occ.length - 1),
      occurrences: occ,
    });
  }

  if (near) {
    // 完全一致グループの代表だけを比較対象にする
    const uniq = [...byNorm.entries()]
      .filter(([norm]) => norm.length >= 16)
      .slice(0, maxLines)
      .map(([norm, occ]) => ({ norm, occ, grams: trigrams(norm) }));
    const parent = uniq.map((_, i) => i);
    const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
    const sims = new Map();
    for (let i = 0; i < uniq.length; i++) {
      for (let j = i + 1; j < uniq.length; j++) {
        const a = uniq[i];
        const b = uniq[j];
        const ratio = Math.min(a.norm.length, b.norm.length) / Math.max(a.norm.length, b.norm.length);
        if (ratio < threshold) continue;
        const s = jaccard(a.grams, b.grams);
        if (s >= threshold) {
          const ri = find(i);
          const rj = find(j);
          if (ri !== rj) parent[rj] = ri;
          sims.set(find(i), Math.min(sims.get(find(i)) ?? 1, s));
        }
      }
    }
    const clusters = new Map();
    uniq.forEach((u, i) => {
      const r = find(i);
      if (!clusters.has(r)) clusters.set(r, []);
      clusters.get(r).push(u);
    });
    for (const [root, members] of clusters) {
      if (members.length < 2) continue;
      const occ = members.flatMap((m) => m.occ);
      groups.push({
        id: shortId('near', ...members.map((m) => m.norm)),
        type: 'near',
        similarity: Math.round((sims.get(root) ?? threshold) * 100) / 100,
        wasted: occ.slice(1).reduce((s, o) => s + estimateTokens(o.text), 0),
        occurrences: occ,
      });
    }
  }
  // 「必要時」のファイル同士だけの重複は起動時コストに影響しないので除く
  return groups.filter((g) => g.occurrences.some((o) => o.load !== 'lazy')).sort((a, b) => b.wasted - a.wasted);
}

// 同じ名前のスキルが複数の場所から読み込まれているもの
export function findSkillConflicts(items) {
  const by = new Map();
  for (const it of items) {
    if (it.group !== 'skills' || it.load !== 'startup') continue;
    const k = `${it.kind}:${it.shortName}`;
    if (!by.has(k)) by.set(k, []);
    by.get(k).push(it);
  }
  return [...by.values()]
    .filter((g) => g.length > 1)
    .map((g) => ({ name: g[0].shortName, kind: g[0].kind, itemIds: g.map((i) => i.id), tokens: g.reduce((s, i) => s + i.tokens, 0) }));
}

// 使われていないスキル候補
export function findUnused(items, { days = 30, now = Date.now() } = {}) {
  const cutoff = new Date(now - days * 86400_000).toISOString();
  return items
    .filter((it) => it.group === 'skills' && it.load === 'startup' && it.usage)
    .filter((it) => !it.usage.last || it.usage.last < cutoff)
    // この期間に作った（書き換えた）ものは、まだ使われていなくても当然なので除く
    .filter((it) => !it.created || it.created < cutoff)
    .sort((a, b) => b.tokens - a.tokens);
}

// ---- セクション別の内訳 ----------------------------------------------------

// 見出し（# 〜 ###）ごとにトークン数を出す。どの節が重いかを見て、削る場所を決めるため
export function splitSections(text, { maxLevel = 3 } = {}) {
  const lines = (text || '').split('\n');
  const sections = [];
  let cur = { title: null, level: 0, line: 1, body: [] };
  let inFence = false;
  lines.forEach((raw, i) => {
    if (/^\s*(```|~~~)/.test(raw)) inFence = !inFence;
    const m = !inFence && /^(#{1,6})\s+(.*)$/.exec(raw);
    if (m && m[1].length <= maxLevel) {
      sections.push(cur);
      cur = { title: m[2].trim(), level: m[1].length, line: i + 1, body: [] };
    }
    cur.body.push(raw);
  });
  sections.push(cur);
  return sections
    .filter((s) => s.body.some((l) => l.trim()))
    .map((s) => ({ title: s.title, level: s.level, line: s.line, lines: s.body.length, tokens: estimateTokens(s.body.join('\n')) }));
}
