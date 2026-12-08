import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { estimateTokens } from './tokens.js';
import { splitFrontmatter } from './frontmatter.js';
import { splitSections } from './analyze.js';
import { claudeHome } from './paths.js';

// 判断が要る修正（CLAUDE.md の整理、エージェント定義の書き直しなど）を、手元の Claude Code（claude -p）に作らせる。
// kerf は結果をファイル単位で受け取り、ほかの変更と同じく差分を見せてから書き込む。
//   - API キーは不要。普段の Claude Code のログインをそのまま使う
//   - 空の作業ディレクトリで、ツールなし・セッションを残さずに実行する（kerf が読む会話記録に混ざらないように）

export class AiError extends Error {
  constructor(code, detail) {
    super(code);
    this.code = code;
    this.detail = detail;
  }
}

// テストでは KERF_CLAUDE_BIN で偽の claude を使う
const claudeBin = () => process.env.KERF_CLAUDE_BIN || 'claude';

export function claudeAvailable() {
  try {
    return spawnSync(claudeBin(), ['--version'], { timeout: 5000, stdio: 'ignore' }).status === 0;
  } catch {
    return false;
  }
}

export function runClaude(prompt, { signal, model } = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'kerf-ai-'));
  return new Promise((resolve, reject) => {
    const child = spawn(claudeBin(), ['-p', '--output-format', 'json', '--tools', '', '--no-session-persistence', ...(model ? ['--model', model] : [])], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const done = (fn) => {
      fs.rmSync(cwd, { recursive: true, force: true });
      fn();
    };
    signal?.addEventListener('abort', () => child.kill('SIGTERM'));
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => done(() => reject(new AiError(e.code === 'ENOENT' ? 'AI_UNAVAILABLE' : 'AI_FAILED', e.message))));
    child.on('close', (code) =>
      done(() => {
        if (signal?.aborted) return reject(new AiError('AI_CANCELLED'));
        let json;
        try {
          json = JSON.parse(out);
        } catch {
          return reject(new AiError('AI_FAILED', (err || out).trim().slice(0, 200) || `exit ${code}`));
        }
        if (json.is_error) return reject(new AiError('AI_FAILED', String(json.result || json.subtype).slice(0, 200)));
        resolve({ text: json.result || '', costUsd: json.total_cost_usd ?? null });
      }),
    );
    child.stdin.end(prompt);
  });
}

// <summary>…</summary> と <file path="…">…</file> を取り出す
export function parseResponse(text) {
  const summary = /<summary>([\s\S]*?)<\/summary>/.exec(text)?.[1].trim() || '';
  const files = [...text.matchAll(/<file path="([^"]+)">\n?([\s\S]*?)<\/file>/g)].map((m) => ({ path: m[1].trim(), content: m[2].replace(/\n?$/, '\n') }));
  return { summary, files };
}

// ---- 依頼の組み立て ---------------------------------------------------------

// AI に任せられる改善候補か
export function aiCapable(todo, scan) {
  const byId = (id) => scan.items.find((i) => i.id === id);
  if (todo.kind === 'large' || todo.kind === 'stale') return Boolean(byId(todo.target.key) && !byId(todo.target.key).readOnly);
  if (todo.kind === 'habitSkillIdle') return Boolean(byId(todo.target.key) && !byId(todo.target.key).readOnly);
  if (todo.kind.startsWith('agent.') && todo.kind !== 'agent.unused') return Boolean(todo.action?.item);
  return false;
}

const OUTPUT_RULES = (lang) => `
Return nothing but this format:
<summary>
One line per change, at most 8 lines, written in ${lang === 'ja' ? 'Japanese' : 'English'}. Each line says what you changed and the evidence behind it, e.g. "Moved the testing section to .claude/rules/testing.md (only needed when editing app/test/)" or "Added a rule to ask before deciding (said in 9 sessions)".
</summary>
<file path="RELATIVE/OR/ABSOLUTE/PATH">
the complete new content of the file
</file>
(one <file> block per file you change or create)

Write file contents in the same language as the original file. Keep the original Markdown style. Do not wrap the output in code fences.

Write like the person who maintains this repository, not like an assistant. This applies to the summary and to every file:
- Match the tone, wording and level of detail of the original file. Short, direct sentences; state the rule, then the reason only if it is not obvious.
- No preamble, closing remarks or restating what a section is about. No "not X but Y" or "X, Y and Z" phrasing used for rhythm.
- No filler or inflated words, e.g. "crucial", "comprehensive", "robust", "seamless", "leverage", "streamline", "ensure that", "it is important to"; in Japanese 「〜することができます」「〜と言えるでしょう」「重要です」「適切に」「包括的」「シームレス」「活用する」「〜を実現する」.
- Do not add bold, emoji or headings for decoration that the original does not use.`;

function listDir(dir, depth = 2) {
  const out = [];
  const walk = (d, rel, n) => {
    let ents = [];
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      out.push(e.isDirectory() ? `${r}/` : r);
      if (e.isDirectory() && n > 1) walk(path.join(d, e.name), r, n - 1);
    }
  };
  walk(dir, '', depth);
  return out;
}

// 返ってきたファイルが書いてよい場所か。target はそのまま上書き、それ以外は新規作成だけ許す
function allowedNew(projectDir, abs) {
  const rel = path.relative(projectDir, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return false;
  return /^(\.claude\/rules\/[\w./-]+\.md|\.claude\/skills\/[\w-]+\/SKILL\.md|\.claude\/commands\/[\w./-]+\.md|docs\/[\w./-]+\.md)$/.test(rel);
}

// 過去のやり取りから集めた根拠。会話を丸ごと渡さず、kerf が集計したものと代表的な発言だけにする
function evidence(scan) {
  const out = [];
  const days = scan.usageInfo?.days ?? 30;
  const daily = scan.activity?.daily || [];
  out.push(`Period: last ${days} days, ${daily.reduce((a, d) => a + d.sessions, 0)} sessions, ${daily.reduce((a, d) => a + d.turns, 0)} turns.`);
  const comp = (scan.activity?.compactions || []).filter((c) => c.trigger !== 'manual').length;
  if (comp) out.push(`The context filled up and was auto-compacted ${comp} times, so startup context and long sessions matter.`);
  if (scan.areas?.length)
    out.push(`Where Claude worked (files read / edited, grouped by directory):\n${scan.areas.map((a) => `- ${a.area}: read ${a.read}, edited ${a.edit}`).join('\n')}`);
  const rules = (scan.habits || []).filter((h) => h.kind === 'rule');
  const tasks = (scan.habits || []).filter((h) => h.kind === 'task');
  if (rules.length) out.push(`Instructions the user repeats across sessions (candidates for a short rule here):\n${rules.map((h) => `- "${h.text}" (${h.sessions} sessions${h.alreadyWritten ? ', already written but still repeated: make it clearer' : ''}${h.otherProjects ? ', also said in other repositories: do NOT add it here, it belongs in the user-level file' : ''})`).join('\n')}`);
  if (tasks.length) out.push(`Tasks the user repeats (better as skills or commands than as text here):\n${tasks.map((h) => `- "${h.text}" (${h.sessions} sessions)`).join('\n')}`);
  if (scan.corrections?.length)
    out.push(`Recent user messages that corrected Claude. Most are one-off feedback on a specific change and must be ignored. Only turn a correction into a rule if it states a lasting preference or policy:\n${scan.corrections.map((c) => `- "${c.text.replace(/\s+/g, ' ').slice(0, 200)}"`).join('\n')}`);
  return out.join('\n\n');
}

export function buildRequest(scan, todo, { lang = 'en', runs = [] } = {}) {
  const dir = scan.project.dir;
  // 直す対象のファイル。エージェントの候補は target.key がエージェント名なので、編集先の action.item を先に見る
  const id = todo.action?.item || todo.target?.key;
  const item = scan.items.find((i) => i.id === id);
  if (!item) throw new AiError('AI_NO_TARGET', todo.vars?.name || id);
  const original = fs.readFileSync(item.path, 'utf8');
  const show = (p) => (p.startsWith(dir + path.sep) ? path.relative(dir, p) : p);
  let task;
  if (todo.kind === 'large') {
    const sections = splitSections(original)
      .map((s) => `- L${s.line} ${'#'.repeat(s.level)} ${s.title || '(top)'}: ~${s.tokens} tokens`)
      .join('\n');
    const stale = (scan.stale || []).filter((x) => x.itemId === item.id).map((x) => `- line ${x.line}: ${x.ref}`);
    task = `You are trimming a Claude Code memory file. Claude Code sends this whole file with every turn of every session (~${item.tokens} tokens), so every line costs tokens all the time.

How Claude Code loads files:
- CLAUDE.md: always loaded at startup.
- .claude/rules/<name>.md with YAML frontmatter \`paths:\` (a list of globs): loaded only when Claude works on matching files. Without \`paths:\` it loads at startup like CLAUDE.md.
- .claude/skills/<name>/SKILL.md with frontmatter \`name:\` and \`description:\`: only the description loads at startup; the body loads when the skill is used. Good for procedures.
- Plain file paths mentioned in CLAUDE.md (not @imports) are not loaded; Claude reads them when needed. Good for background, history and status notes, e.g. docs/<name>.md.

Goal: cut the startup cost of ${show(item.path)} substantially while keeping every piece of information reachable.
- Keep in it only what is needed in nearly every session: what the project is, the current goal, non-negotiable rules, the most used commands, and a short index of where the moved content now lives.
- Move guidance that only applies to part of the codebase into rules with \`paths:\`.
- Move step-by-step procedures into skills.
- Move status, history and long background into docs/ files and link them by plain path.
- Remove content that is duplicated or obviously outdated. Do not invent new rules.
- New files must not overwrite existing ones. Existing files under .claude/: ${listDir(path.join(dir, '.claude')).join(', ') || 'none'}. Existing docs/: ${listDir(path.join(dir, 'docs'), 1).join(', ') || 'none'}.
${stale.length ? `- These references no longer exist in the repository; fix or remove them:\n${stale.join('\n')}` : ''}

Sections and their size:
${sections}

Evidence from the user's past sessions in this repository. Use it to decide what to keep, what to move, and what is missing:
- Keep or strengthen guidance for areas Claude works in constantly; move guidance for areas it rarely touches into rules with \`paths:\`.
- Add a short rule for a repeated instruction or a lasting preference, only if it is not already covered.
- If there is little evidence, change less.

${evidence(scan)}

Use paths relative to the repository root (${dir}).`;
  } else if (todo.kind === 'stale') {
    const refs = (scan.stale || []).filter((x) => x.itemId === item.id).map((x) => `- line ${x.line}: ${x.ref}`);
    let scripts = '';
    try {
      scripts += `Makefile targets: ${[...fs.readFileSync(path.join(dir, 'Makefile'), 'utf8').matchAll(/^([\w.-]+)\s*:(?!=)/gm)].map((m) => m[1]).join(', ')}\n`;
    } catch {}
    try {
      scripts += `package.json scripts: ${Object.keys(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).scripts || {}).join(', ')}\n`;
    } catch {}
    task = `This Claude Code memory file mentions paths or commands that no longer exist in the repository:
${refs.join('\n')}

${scripts}Repository top level: ${listDir(dir, 1).join(', ')}

Fix only those lines: point them at what exists now if the replacement is obvious from the lists above, otherwise remove the outdated part. Leave everything else exactly as it is. Return the whole file as ${show(item.path)}.`;
  } else if (todo.kind === 'habitSkillIdle') {
    task = `The user keeps asking Claude for this in their own words, but Claude never picks the skill below:
${(todo.examples || []).map((e) => `- "${e}"`).join('\n')}

Claude decides whether to use a skill from its \`description\` in the frontmatter. Rewrite only the description so that it clearly covers these requests, using the user's own phrasing. Keep it short (one or two sentences). Do not change the body. Return the whole file as ${show(item.path)}.`;
  } else {
    const d = todo.reasons || [];
    const mine = runs.filter((r) => r.agentType === todo.vars.name);
    const followUps = mine.filter((r) => r.corrected && r.followUp).slice(0, 5);
    const tasks = [...new Set(mine.map((r) => r.description).filter(Boolean))].slice(0, 12);
    const lines = d.map((x) => `- ${x.code}: ${x.value}`).join('\n');
    task = `This is a Claude Code subagent definition. The main agent delegates work to it. Its recent runs show these problems:
${lines}

Meaning of the codes:
- longReport: the report it returns averages this many characters. The whole report goes into the main agent's context, so long reports are expensive. Ask for a short, structured result (what was done, key findings, files changed, open questions).
- heavy: its context peaks at this many tokens on average. Narrow what it reads, give it a tighter scope, or tell it to stop and report when the task grows.
- rework: share of runs that the user corrected or that had to be re-run. Make the instructions and the expected output more specific.
- failing: share of runs that completed. Clarify the task boundary and when to stop.
- toolErrors: share of tool calls that failed. Check tool names, paths and commands in the definition.
- trivial: median tool calls per run. If the agent rarely does real work, narrow its description so it is only used for larger tasks.
${tasks.length ? `\nTasks it was recently given (${mine.length} runs):\n${tasks.map((x) => `- ${x}`).join('\n')}\n` : ''}${followUps.length ? `\nWhat the user said right after some of its results:\n${followUps.map((r) => `- "${r.followUp.slice(0, 160)}"`).join('\n')}\n` : ''}
Rewrite the definition to address these problems. Keep its purpose, frontmatter keys and tools unless a problem requires changing them. Return the whole file as ${show(item.path)}.`;
  }
  const prompt = `${task}

<original path="${show(item.path)}">
${original}
</original>
${OUTPUT_RULES(lang)}`;
  return { prompt, item, original };
}

// 応答をファイル単位の write op にする。書いてよい場所以外や、既存ファイルの上書きは拒否する
export function toOps(scan, req, response) {
  const dir = scan.project.dir;
  const { summary, files } = parseResponse(response);
  if (!files.length) throw new AiError('AI_BAD_OUTPUT', response.slice(0, 200));
  const ops = [];
  for (const f of files) {
    const abs = path.isAbsolute(f.path) ? f.path : path.resolve(dir, f.path);
    if (abs === req.item.path) {
      if (f.content.trim().length < 20) throw new AiError('AI_BAD_OUTPUT', f.path);
      ops.push({ type: 'write', path: abs, content: f.content });
    } else if (allowedNew(dir, abs) && !fs.existsSync(abs)) {
      ops.push({ type: 'write', path: abs, content: f.content, create: true });
    } else {
      throw new AiError('AI_BAD_PATH', f.path);
    }
  }
  return { ops, summary };
}

// 起動時コンテキストへの影響（減るなら正）。paths: 付きのルールや docs は起動時には読まれない
export function startupDelta(op, before = '') {
  const rel = op.path;
  if (!op.create) return estimateTokens(before) - estimateTokens(op.content);
  if (/\/\.claude\/rules\//.test(rel)) return splitFrontmatter(op.content).data.paths ? 0 : -estimateTokens(op.content);
  if (/\/SKILL\.md$/.test(rel)) {
    const { data } = splitFrontmatter(op.content);
    return -estimateTokens(`${data.name || ''}: ${data.description || ''}`);
  }
  if (/\/\.claude\/commands\//.test(rel)) return -estimateTokens(splitFrontmatter(op.content).data.description || '');
  if (rel === path.join(claudeHome(), 'CLAUDE.md')) return -estimateTokens(op.content);
  return 0;
}
