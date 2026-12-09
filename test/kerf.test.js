import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { makeFixture } from './helpers.js';
import { scanProject } from '../src/scan.js';
import { plan, apply, restore, readHistory } from '../src/actions.js';
import { diffLines, diffStats } from '../src/diff.js';
import { splitFrontmatter, setFrontmatterKey } from '../src/frontmatter.js';
import { estimateTokens } from '../src/tokens.js';
import { findImports } from '../src/discover.js';
import { resolveLang, availableLocales, loadLocale } from '../src/i18n.js';
import { scanAgentRuns, agentReport, markRework } from '../src/agents.js';
import { judge, diagnoseAgents, limitsFrom } from '../src/tuning.js';
import { parseConfig, loadConfig } from '../src/config.js';
import { parseContext, parseTokens } from '../src/context.js';
import { buildTodos, sortTodos } from '../src/todo.js';
import { findHabits, commandName } from '../src/habits.js';
import { findStale } from '../src/stale.js';
import { buildRequest, runClaude, toOps, startupDelta } from '../src/ai.js';
import { changeEffects } from '../src/effect.js';
import { runCheck } from '../src/check.js';
import { notifyStart, refreshNotices } from '../src/notify.js';
import { translator } from '../src/i18n.js';
import { projectSlug } from '../src/paths.js';
import { collectReport, renderReport } from '../src/report.js';

let fx;
before(async () => {
  fx = await makeFixture();
});
after(async () => {
  await fx.cleanup();
});

const byName = (s, kind, name) => s.items.find((i) => i.kind === kind && (i.name === name || i.display.endsWith(name)));

test('discovers memory files, imports, rules and auto memory', async () => {
  const s = await scanProject(fx.project);
  const disp = s.items.filter((i) => i.group === 'memory').map((i) => `${i.kind}:${i.load}:${path.basename(i.path)}`);
  assert.ok(disp.includes('memory:startup:CLAUDE.md'));
  assert.ok(disp.includes('import:startup:style.md'), 'follows @imports');
  assert.ok(!disp.some((d) => d.endsWith('import.md')), 'ignores @ inside code blocks');
  assert.ok(disp.includes('rule:conditional:ts.md'));
  assert.ok(disp.includes('rule:startup:general.md'));
  assert.ok(disp.includes('memory:lazy:CLAUDE.md'), 'nested CLAUDE.md is lazy');
  assert.ok(disp.includes('automemory:startup:MEMORY.md'));
  assert.ok(disp.includes('automemory:lazy:node.md'));
  assert.ok(s.summary.startup > 0);
});

test('discovers plugins synced from claude.ai as read-only', async () => {
  const s = await scanProject(fx.project);
  const jobs = s.items.find((i) => i.name === 'dbx:jobs');
  assert.ok(jobs, 'synced plugin skill');
  assert.equal(jobs.readOnly, true);
  assert.equal(jobs.scope, 'claude.ai');
  assert.ok(s.items.find((i) => i.kind === 'command' && i.name === 'dbx:setup'));
});

test('discovers skills, commands and plugin skills with usage', async () => {
  const s = await scanProject(fx.project);
  const pdf = byName(s, 'skill', 'pdf-tool');
  assert.equal(pdf.usage.count, 1);
  assert.equal(byName(s, 'skill', 'old-thing').description, 'An old skill that nobody uses anymore.');
  assert.equal(byName(s, 'skill', 'deploy').load, 'off');
  assert.equal(byName(s, 'command', 'review').usage.count, 1);
  const charts = byName(s, 'skill', 'toolkit:charts');
  assert.equal(charts.readOnly, true);
  assert.equal(charts.usage.count, 1);
  const unusedNames = s.unused.map((id) => s.items.find((i) => i.id === id).name);
  assert.deepEqual(unusedNames.sort(), ['dbx:jobs', 'dbx:setup', 'old-thing']);
});

test('finds exact and near duplicate lines across files', async () => {
  const s = await scanProject(fx.project);
  const exact = s.duplicates.find((g) => g.type === 'exact');
  assert.ok(exact);
  assert.equal(exact.occurrences.length, 2);
  assert.match(exact.occurrences[0].text, /pnpm for package/);
  const near = s.duplicates.find((g) => g.type === 'near');
  assert.ok(near, 'near duplicates detected');
});

test('remove duplicates: preview, apply, conflict detection, restore', async () => {
  let s = await scanProject(fx.project);
  const g = s.duplicates.find((x) => x.type === 'exact');
  const occ = g.occurrences[1];
  const p = await plan(s, { type: 'removeDuplicates', removals: [{ id: occ.itemId, line: occ.line }] });
  assert.equal(p.changes.length, 1);
  assert.deepEqual(p.changes[0].stats, { added: 0, removed: 1 });
  const original = await fs.readFile(p.changes[0].path, 'utf8');

  // プレビュー後に書き換えられたら適用しない
  await fs.writeFile(p.changes[0].path, original + '\nextra\n');
  await assert.rejects(apply(p), { code: 'E_CONFLICT' });
  await fs.writeFile(p.changes[0].path, original);

  const entry = await apply(p, { project: fx.project });
  const after = await fs.readFile(p.changes[0].path, 'utf8');
  assert.ok(!after.includes(occ.text));
  await restore(entry.id);
  assert.equal(await fs.readFile(p.changes[0].path, 'utf8'), original);
  const hist = await readHistory();
  assert.ok(hist.find((h) => h.id === entry.id).restoredAt);
  await assert.rejects(restore(entry.id), { code: 'E_ALREADY_RESTORED' });
});

test('trash a skill directory and restore it', async () => {
  const s = await scanProject(fx.project);
  const it = byName(s, 'skill', 'old-thing');
  const p = await plan(s, { type: 'trash', id: it.id });
  const entry = await apply(p);
  await assert.rejects(fs.access(it.dir));
  await restore(entry.id);
  await fs.access(path.join(it.dir, 'scripts', 'run.sh'));
});

test('read-only items cannot be changed', async () => {
  const s = await scanProject(fx.project);
  const it = byName(s, 'skill', 'toolkit:charts');
  await assert.rejects(plan(s, { type: 'trash', id: it.id }), { code: 'E_READ_ONLY' });
});

test('toggle invocation and plugin', async () => {
  const s = await scanProject(fx.project);
  const it = byName(s, 'skill', 'pdf-tool');
  const p = await plan(s, { type: 'toggleInvocation', id: it.id, disabled: true });
  assert.match(p.changes[0].after, /disable-model-invocation: true/);
  const pp = await plan(s, { type: 'togglePlugin', plugin: 'toolkit@mkt', enabled: false });
  assert.equal(JSON.parse(pp.changes[0].after).enabledPlugins['toolkit@mkt'], false);
  await apply(pp);
  const s2 = await scanProject(fx.project);
  assert.equal(byName(s2, 'skill', 'toolkit:charts').load, 'off');
});

test('diff', () => {
  const ops = diffLines('a\nb\nc\nd', 'a\nc\nd\ne');
  assert.deepEqual(diffStats(ops), { added: 1, removed: 1 });
  assert.deepEqual(
    ops.map((o) => o.op + o.text),
    [' a', '-b', ' c', ' d', '+e'],
  );
});

test('frontmatter', () => {
  const { data } = splitFrontmatter('---\nname: x\ndescription: "a: b"\nlist: [a, b]\n---\nbody');
  assert.deepEqual(data, { name: 'x', description: 'a: b', list: ['a', 'b'] });
  const t = setFrontmatterKey('---\nname: x\n---\nbody', 'disable-model-invocation', 'true');
  assert.equal(t, '---\nname: x\ndisable-model-invocation: true\n---\nbody');
  assert.equal(setFrontmatterKey(t, 'disable-model-invocation', null), '---\nname: x\n---\nbody');
});

test('imports ignore emails and inline code', () => {
  assert.deepEqual(findImports('mail me@example.com, see @a/b.md and `@c/d.md`\n@~/x.md'), ['a/b.md', '~/x.md']);
});

test('token estimate grows with text and handles CJK', () => {
  assert.ok(estimateTokens('hello world '.repeat(100)) > 250);
  assert.ok(estimateTokens('日本語の文章です') >= 8);
  assert.equal(estimateTokens(''), 0);
});

test('locales have identical keys', () => {
  const en = Object.keys(loadLocale('en')).sort();
  for (const l of availableLocales()) assert.deepEqual(Object.keys(loadLocale(l)).sort(), en, `locale ${l}`);
  assert.equal(resolveLang('ja_JP.UTF-8'), 'ja');
  assert.equal(resolveLang('en_US.UTF-8'), 'en');
  assert.deepEqual(availableLocales(), ['en', 'ja']);
  assert.equal(resolveLang('fr_FR'), null);
});

test('subagent runs: dedupes repeated usage lines and merges parent results', async () => {
  const runs = await scanAgentRuns();
  assert.equal(runs.length, 1);
  const r = runs[0];
  assert.equal(r.agentType, 'reviewer');
  assert.equal(r.status, 'completed');
  assert.equal(r.durationMs, 12000, 'uses the duration reported to the parent');
  assert.equal(r.turns, 2);
  assert.deepEqual(r.tokens, { input: 15, cacheRead: 1000, cacheWrite: 1200, output: 150 });
  assert.equal(r.totalTokens, 2365, 'sums the subagent turns, not the parent figure');
  assert.equal(r.peakContext, 1205);
  assert.equal(r.toolCalls, 2);
  assert.equal(r.toolErrors, 1);
  assert.equal(r.model, 'claude-haiku-5-5');

  const rep = agentReport(runs, fx.project);
  assert.equal(rep.total, 1);
  const g = rep.byType[0];
  assert.equal(g.toolErrorRate, 0.5);
  assert.equal(g.successRate, 1);
  assert.equal(Math.round(g.cacheHitRate * 1000), Math.round((1000 / 2215) * 1000));
  assert.equal(agentReport(runs, path.join(fx.home, 'elsewhere')).total, 0);
});

test('rework: a correction right after the result, and a re-run without user input', () => {
  const run = (id, start, endAt) => ({ id, session: 's1', agentType: 'designer', start, endAt });
  const runs = [run('a', '2026-01-01T00:00:00Z', '2026-01-01T00:05:00Z'), run('b', '2026-01-01T00:06:00Z', '2026-01-01T00:10:00Z'), run('c', '2026-01-01T01:00:00Z', '2026-01-01T01:05:00Z')];
  markRework(runs, {
    s1: [
      { at: '2026-01-01T00:11:00Z', text: 'ちょっと違うな、もっとシンプルに' },
      { at: '2026-01-01T01:06:00Z', text: 'いいね、コミットして' },
    ],
  });
  const [a, b, c] = runs;
  assert.equal(a.retried, true, 're-launched before the user said anything');
  assert.ok(!a.corrected, 'b finished before the user replied, so the reply belongs to b');
  assert.equal(b.corrected, true);
  assert.match(b.followUp, /違う/);
  assert.ok(!c.corrected);
  assert.equal(c.followUp, 'いいね、コミットして');
});

test('agent verdicts and the to-do list', async () => {
  const g = (o) => ({ runs: 10, successRate: 1, toolErrorRate: 0, reworkRate: 0, toolCallsP50: 20, reportCharsAvg: 2000, peakContextAvg: 40000, ...o });
  assert.equal(judge(null, { tokens: 80, load: 'startup' }).level, 'cut');
  assert.equal(judge(g({ toolCallsP50: 1 }), null).reasons[0].code, 'trivial');
  assert.equal(judge(g({ reworkRate: 0.4 }), null).level, 'fix');
  assert.equal(judge(g({ reportCharsAvg: 12000 }), null).level, 'tune');
  assert.equal(judge(g({}), null).level, 'ok');
  assert.equal(judge(g({ runs: 2, toolCallsP50: 1 }), null).level, 'few', 'rates need at least 3 runs');

  const s = await scanProject(fx.project);
  const todos = sortTodos(buildTodos({ scan: s, diagnoses: diagnoseAgents({ runs: [], items: s.items, projectDir: fx.project }) }));
  const idle = todos.find((x) => x.kind === 'idleSkill' && x.vars.name === 'old-thing');
  assert.ok(idle, 'unused skill becomes a to-do');
  assert.deepEqual(idle.action.op, { type: 'trash', id: byName(s, 'skill', 'old-thing').id });
  assert.ok(todos.some((x) => x.kind === 'duplicates'));
  const withTokens = todos.filter((x) => x.tokens != null).map((x) => x.tokens);
  assert.deepEqual(withTokens, [...withTokens].sort((a, b) => b - a), 'largest savings first');
});

test('habits: repeated rules and tasks across sessions', () => {
  const p = (session, text) => ({ session, at: '2026-01-01T00:00:00Z', text });
  const prompts = [
    p('a', 'ヒアリングして'),
    p('b', '決めることはヒアリングして'),
    p('c', '続けてヒアリングして\n実機に入れて'),
    p('a', '実機に入れて'),
    p('b', 'つないだので実機に入れて'),
    p('a', 'yes'),
    p('b', 'yes'),
    p('c', 'yes'),
    p('a', 'コミットして'),
  ];
  const hs = findHabits(prompts, { written: '' });
  const rule = hs.find((h) => h.kind === 'rule');
  assert.equal(rule.text, 'ヒアリングして');
  assert.equal(rule.sessions, 3);
  const task = hs.find((h) => h.kind === 'task');
  assert.equal(task.text, '実機に入れて');
  assert.equal(commandName(task.text), 'device');
  assert.ok(!hs.some((h) => h.key === 'yes'), 'acknowledgements are not habits');
  assert.ok(!hs.some((h) => h.text === 'コミットして'), 'needs 3 sessions');
  assert.equal(findHabits(prompts, { written: '- 決めることはヒアリングしてから進める' }).find((h) => h.kind === 'rule').alreadyWritten, true);
});

test('stale references: missing paths and scripts in CLAUDE.md', async () => {
  const dir = await fs.mkdtemp(path.join(fx.home, 'stale-'));
  await fs.mkdir(path.join(dir, 'server', 'internal', 'ids'), { recursive: true });
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ scripts: { lint: 'x' } }));
  const md = ['See `server/internal/ids` and `internal/ids`.', 'Old: `server/legacy/main.go`, `window.KD`, `works/[id]`.', '```sh', 'npm run lint', 'npm run gone', '```'].join('\n');
  const item = { id: 'm', group: 'memory', load: 'startup', path: path.join(dir, 'CLAUDE.md'), display: 'CLAUDE.md', contextText: md };
  const found = findStale([item], dir).map((x) => `${x.kind}:${x.ref}:${x.line}`);
  assert.deepEqual(found, ['path:server/legacy/main.go:2', 'script:npm run gone:5']);
});

test('write: appends or creates files only inside the project or the user CLAUDE.md', async () => {
  const s = await scanProject(fx.project);
  const cmd = path.join(fx.project, '.claude', 'commands', 'deploy-x.md');
  const p = await plan(s, { type: 'write', path: cmd, content: 'deploy\n', create: true });
  await apply(p, { project: fx.project });
  assert.equal(await fs.readFile(cmd, 'utf8'), 'deploy\n');
  await assert.rejects(plan(s, { type: 'write', path: cmd, content: 'x', create: true }), /E_EXISTS/);
  await assert.rejects(plan(s, { type: 'write', path: path.join(fx.home, 'elsewhere.md'), content: 'x' }), /E_READ_ONLY/);
  await plan(s, { type: 'write', path: path.join(fx.claude, 'CLAUDE.md'), content: 'x' });
  // 取り消すと新しく作ったファイルは消える
  await restore((await readHistory())[0].id);
  await assert.rejects(fs.access(cmd));
});

test('AI fixes: prompt with evidence, parse the answer, only allowed paths', async () => {
  const s = await scanProject(fx.project);
  const memory = s.items.find((i) => i.path === path.join(fx.project, 'CLAUDE.md'));
  const todo = { id: 'large:x', kind: 'large', vars: {}, target: { tab: 'memory', key: memory.id } };
  s.habits = [{ kind: 'rule', text: 'ヒアリングして', sessions: 4, otherProjects: 1 }];
  s.corrections = [{ text: 'そうじゃなくて、ネイティブアプリ感を出したい' }];
  s.areas = [{ area: 'app/lib/', read: 10, edit: 5 }];
  const req = buildRequest(s, todo, { lang: 'ja' });
  assert.match(req.prompt, /app\/lib\/: read 10, edited 5/);
  assert.match(req.prompt, /do NOT add it here/);
  assert.match(req.prompt, /ネイティブアプリ感/);
  assert.match(req.prompt, /<original path="CLAUDE.md">/);

  // 偽の claude で応答を返す
  const bin = path.join(fx.home, 'fake-claude.mjs');
  const answer = [
    '<summary>\n- テストの節を .claude/rules/testing.md に移しました\n</summary>',
    '<file path="CLAUDE.md">\n# Project\n\nKeep only what every session needs.\n</file>',
    '<file path=".claude/rules/testing.md">\n---\npaths:\n  - "test/**"\n---\n\nRun tests.\n</file>',
  ].join('\n');
  await fs.writeFile(bin, `#!/usr/bin/env node\nprocess.stdin.resume();process.stdin.on('end',()=>console.log(JSON.stringify({result:${JSON.stringify(answer)},total_cost_usd:0.01})));\n`, { mode: 0o755 });
  const prevBin = process.env.KERF_CLAUDE_BIN;
  process.env.KERF_CLAUDE_BIN = bin;
  try {
    const res = await runClaude(req.prompt);
    const { ops, summary } = toOps(s, req, res.text);
    assert.match(summary, /testing\.md/);
    assert.deepEqual(
      ops.map((o) => [path.relative(fx.project, o.path), Boolean(o.create)]),
      [
        ['CLAUDE.md', false],
        ['.claude/rules/testing.md', true],
      ],
    );
    assert.equal(startupDelta(ops[1]), 0, 'a rule with paths: does not load at startup');
    assert.ok(startupDelta(ops[0], req.original) > 0);
    assert.throws(() => toOps(s, req, '<file path="../outside.md">x</file>'), /AI_BAD_PATH/);
    assert.throws(() => toOps(s, req, 'no files here'), /AI_BAD_OUTPUT/);
  } finally {
    process.env.KERF_CLAUDE_BIN = prevBin;
  }
});

test('AI fixes: an agent suggestion targets its definition file', async () => {
  const def = path.join(fx.project, '.claude', 'agents', 'reviewer.md');
  await fs.mkdir(path.dirname(def), { recursive: true });
  await fs.writeFile(def, '---\nname: reviewer\ndescription: Reviews a diff.\n---\nYou are the reviewer.\n');
  try {
    const s = await scanProject(fx.project);
    const item = s.items.find((i) => i.path === def);
    // 実際の候補と同じく、target.key はエージェント名、action.item が定義ファイル
    const todo = { id: 'agent:reviewer:rework', kind: 'agent.rework', vars: { name: 'reviewer' }, reasons: [{ code: 'rework', value: 0.5 }], target: { tab: 'agents', key: 'reviewer' }, action: { key: 'e', item: item.id } };
    const req = buildRequest(s, todo, { lang: 'ja' });
    assert.equal(req.item.path, def);
    assert.match(req.prompt, /subagent definition/);
    assert.match(req.prompt, /<original path=".claude\/agents\/reviewer.md">/);
    assert.throws(() => buildRequest(s, { ...todo, action: { key: 'e', item: 'missing' } }), /AI_NO_TARGET/);
  } finally {
    await fs.rm(def);
  }
});

test('effect: compare an agent and the sessions before and after a change', async () => {
  const def = path.join(fx.project, '.claude', 'agents', 'helper.md');
  await fs.mkdir(path.dirname(def), { recursive: true });
  await fs.writeFile(def, '---\nname: helper-agent\ndescription: Helps.\n---\nHelp.\n');
  const at = Date.parse('2026-03-01T00:00:00Z');
  const iso = (d) => new Date(at + d * 86400_000).toISOString();
  const slug = projectSlug(fx.project);
  // 変更前は手戻りが多く報告が長い、変更後は直っている
  const run = (d, bad) => ({ slug, agentType: 'helper-agent', start: iso(d), status: 'completed', corrected: bad, retried: false, reportChars: bad ? 9000 : 2000, totalTokens: 100_000 });
  const runs = [run(-5, true), run(-4, true), run(-3, false), run(-2, true), run(1, false), run(2, false), run(3, false)];
  const prompt = (d, session, text) => ({ at: iso(d), session, text });
  const usage = {
    projects: [
      {
        slug,
        activity: {
          prompts: [prompt(-3, 'a', 'fix the build'), prompt(-3, 'a', "no, that's wrong"), prompt(-2, 'b', 'add tests'), prompt(1, 'c', 'ship it')],
          compactions: [{ at: iso(-2), session: 'b', trigger: 'auto' }],
        },
      },
    ],
  };
  const entry = { id: 'x', ts: iso(0), op: 'autofix', project: fx.project, files: [{ path: def, backup: null }, { path: path.join(fx.project, 'CLAUDE.md'), backup: null }], trashed: [] };
  try {
    const [agent, memory] = changeEffects(entry, { runs, usage, now: at + 10 * 86400_000 });
    assert.equal(agent.name, 'helper-agent', 'the name comes from the frontmatter');
    assert.deepEqual([agent.before, agent.after, agent.ready], [4, 3, true]);
    const m = Object.fromEntries(agent.metrics.map((x) => [x.key, x]));
    assert.equal(m.rework.verdict, 'better');
    assert.equal(m.reportChars.verdict, 'better');
    assert.equal(m.tokensPerRun.verdict, 'same');
    // セッションは変更後が1つしかないので、まだ比べない
    assert.deepEqual([memory.kind, memory.before, memory.after, memory.ready, memory.need], ['memory', 2, 1, false, 2]);
    assert.equal(memory.metrics.find((x) => x.key === 'corrections').before, 0.5);
    assert.deepEqual(changeEffects({ ...entry, restoredAt: iso(1) }, { runs, usage }), [], 'undone changes are not compared');
  } finally {
    await fs.rm(def);
  }
});

test('check: size limit, missing paths and scripts, duplicates inside the repository only', async () => {
  const repo = path.join(fx.home, 'src', 'check-repo');
  await fs.mkdir(path.join(repo, '.claude', 'rules'), { recursive: true });
  await fs.mkdir(path.join(repo, 'src'), { recursive: true });
  await fs.writeFile(path.join(repo, 'src', 'main.js'), '');
  await fs.writeFile(path.join(repo, 'package.json'), JSON.stringify({ scripts: { build: 'x' } }));
  const filler = Array.from({ length: 60 }, (_, i) => `- Rule number ${i} keeps the code base tidy and readable for everyone.`).join('\n');
  await fs.writeFile(path.join(repo, 'CLAUDE.md'), `# Repo\n\nEntry point: \`src/main.js\`. Old notes: \`docs/gone.md\`.\nRun \`npm run build\` and \`npm run deploy\`.\n- Always use the shared logger for errors.\n${filler}\n`);
  await fs.writeFile(path.join(repo, '.claude', 'rules', 'style.md'), '- Always use the shared logger for errors.\n');
  const r = await runCheck(repo, { maxTokens: 500 });
  // 上限を決めていなければ、大きさは warning にとどめる
  assert.equal((await runCheck(repo, { maxTokens: 500, sizeLevel: 'warning' })).problems.find((p) => p.kind === 'size').level, 'warning');
  const kinds = r.problems.map((p) => `${p.level}:${p.kind}:${p.file}:${p.line}`);
  assert.ok(kinds.includes('error:size:CLAUDE.md:1'), kinds.join(' '));
  assert.ok(kinds.includes('error:stalePath:CLAUDE.md:3'));
  assert.ok(kinds.includes('error:staleScript:CLAUDE.md:4'));
  assert.ok(kinds.includes('warning:duplicate:.claude/rules/style.md:1'));
  assert.ok(!kinds.some((k) => k.includes('src/main.js') || k.includes('npm run build')), 'existing paths and scripts pass');
  assert.equal(r.files.length, 2);
  // 上限を上げれば大きさの問題は消え、合計の上限は別に効く
  const r2 = await runCheck(repo, { maxTokens: 100000, maxTotal: 10 });
  assert.ok(!r2.problems.some((p) => p.kind === 'size'));
  assert.ok(r2.problems.some((p) => p.kind === 'total'));
});

test('notify: tell once when startup context grows, and once when an effect is ready', async () => {
  const t = translator('en');
  const state = path.join(process.env.KERF_HOME, 'notify.json');
  const now = Date.parse('2026-05-20T10:00:00');
  await fs.rm(state, { force: true });
  // 初めての日は比べる相手がないので黙る
  assert.deepEqual(await notifyStart(fx.project, t, { now, spawnRefresh: false }), []);
  const saved = JSON.parse(await fs.readFile(state, 'utf8'));
  const repo = Object.values(saved.repos)[0];
  const today = Object.keys(repo.daily)[0];
  // 9日前は今より 2,000 少なかったことにする
  repo.daily = { '2026-05-11': repo.daily[today] - 2000 };
  await fs.writeFile(state, JSON.stringify(saved));
  const lines = await notifyStart(fx.project, t, { now, minIncrease: 1000, spawnRefresh: false });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /grew by 2,000 tokens over 9 days/);
  assert.deepEqual(await notifyStart(fx.project, t, { now: now + 3600_000, minIncrease: 1000, spawnRefresh: false }), [], 'only once');

  // 前後比較の結果が出た変更は、次の起動で1回だけ知らせる
  const at = now - 10 * 86400_000;
  const prev = await fs.readFile(path.join(process.env.KERF_HOME, 'history.jsonl'), 'utf8').catch(() => '');
  await fs.appendFile(path.join(process.env.KERF_HOME, 'history.jsonl'), JSON.stringify({ id: 'n1', ts: new Date(at).toISOString(), op: 'edit', project: fx.project, files: [{ path: path.join(fx.project, 'CLAUDE.md'), backup: null }], trashed: [] }) + '\n');
  try {
    const slug = projectSlug(fx.project);
    const usage = await (await import('../src/usage.js')).scanUsage();
    const proj = usage.projects.find((p) => p.slug === slug);
    // 前後に3セッションずつ。変更前は訂正が多い
    proj.activity.prompts = [-3, -2, -1, 1, 2, 3].map((d, i) => ({ at: new Date(at + d * 86400_000).toISOString(), session: `s${i}`, text: d < 0 ? "no, that's wrong" : 'ok next' }));
    proj.activity.compactions = [];
    const texts = await refreshNotices(fx.project, t, { now, usage, runs: [] });
    assert.equal(texts.length, 1);
    assert.match(texts[0], /Corrections\/session 1\.0 → 0\.0/);
    assert.deepEqual(await refreshNotices(fx.project, t, { now, usage, runs: [] }), [], 'reported only once');
    const shown = await notifyStart(fx.project, t, { now, spawnRefresh: false });
    assert.ok(shown.some((l) => /Corrections/.test(l)));
  } finally {
    await fs.writeFile(path.join(process.env.KERF_HOME, 'history.jsonl'), prev);
  }
});

test('hook: install and remove kerf notify without touching other SessionStart hooks', async () => {
  const file = path.join(fx.claude, 'settings.json');
  const before = await fs.readFile(file, 'utf8').catch(() => null);
  await fs.writeFile(file, JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo other' }] }] } }, null, 2));
  try {
    const cmd = '"node" "/x/kerf/bin/kerf.js" notify';
    await apply(await plan(null, { type: 'hook', enabled: true, command: cmd }), { project: null });
    let json = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.deepEqual(json.hooks.SessionStart.map((g) => g.hooks[0].command), ['echo other', cmd]);
    assert.equal(json.hooks.SessionStart[1].matcher, 'startup');
    // 2回入れても1つのまま
    const again = await plan(null, { type: 'hook', enabled: true, command: cmd });
    assert.equal(again.changes[0].stats.added + again.changes[0].stats.removed, 0);
    await apply(await plan(null, { type: 'hook', enabled: false, command: cmd }), { project: null });
    json = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.deepEqual(json.hooks.SessionStart.map((g) => g.hooks[0].command), ['echo other']);
  } finally {
    if (before == null) await fs.rm(file, { force: true });
    else await fs.writeFile(file, before);
  }
});

test('.kerfconfig: user and project files, project wins, thresholds take effect', async () => {
  const { values, errors } = parseConfig('editor = nvim  # comment\nlang = "ja"\n\n[thresholds]\nlarge-memory = 1_000\nrework = 0.4\nnonsense line\n');
  assert.deepEqual(values, { editor: 'nvim', lang: 'ja', thresholds: { large_memory: 1000, rework: 0.4 } });
  assert.equal(errors.length, 1);

  await fs.writeFile(path.join(fx.home, '.kerfconfig'), 'editor = vim\ndays = 60\n[thresholds]\nlarge_memory = 1\n');
  await fs.writeFile(path.join(fx.project, '.kerfconfig'), 'editor = nvim\n');
  try {
    const c = loadConfig(fx.project);
    assert.equal(c.editor, 'nvim', 'the repository file wins');
    assert.equal(c.days, 60);
    assert.equal(c.thresholds.large_memory, 1);
    assert.equal(c.thresholds.rework, 0.25, 'unset keys keep their defaults');
    assert.equal(c.sources.length, 2);

    // しきい値を下げると、小さな CLAUDE.md も「大きい」として出る
    const s = await scanProject(fx.project, { thresholds: c.thresholds });
    assert.ok(buildTodos({ scan: s }).some((x) => x.kind === 'large'));
    const plain = await scanProject(fx.project);
    assert.ok(!buildTodos({ scan: plain }).some((x) => x.kind === 'large'));
    // エージェントの判定にも効く
    const g = { runs: 10, successRate: 1, toolErrorRate: 0, reworkRate: 0.3, toolCallsP50: 20 };
    assert.equal(judge(g, null, limitsFrom({ rework: 0.5 })).level, 'ok');
    assert.equal(judge(g, null, limitsFrom({})).level, 'fix');
  } finally {
    await fs.rm(path.join(fx.home, '.kerfconfig'));
    await fs.rm(path.join(fx.project, '.kerfconfig'));
  }
});

test('measured by Claude Code: /context tables replace the estimates', async () => {
  assert.equal(parseTokens('3.1k'), 3100);
  assert.equal(parseTokens('~120'), 120);
  assert.equal(parseTokens('< 20'), 10);
  assert.equal(parseTokens('288'), 288);

  const s0 = await scanProject(fx.project);
  const memory = s0.items.find((i) => i.path === path.join(fx.project, 'CLAUDE.md'));
  const md = [
    '## Context Usage',
    '### Estimated usage by category',
    '| Category | Tokens | Percentage |',
    '|---|---|---|',
    '| Skills | 1.2k | 0.1% |',
    '### Memory Files',
    '| Type | Path | Tokens |',
    '|------|------|--------|',
    `| Project | ${memory.path} | 1.5k |`,
    '### Skills',
    '| Skill | Source | Tokens |',
    '|-------|--------|--------|',
    '| pdf-tool | User | ~40 |',
    '| dataviz | Built-in | ~480 |',
    '| code-review | Built-in | ~330 |',
  ].join('\n');
  const ctx = parseContext(md);
  assert.equal(ctx.memory.get(memory.path), 1500);
  assert.equal(ctx.categories.Skills, 1200);

  // 偽の claude で /context を返し、スキャンに反映されることを確かめる
  const bin = path.join(fx.home, 'fake-context.mjs');
  await fs.writeFile(bin, `#!/usr/bin/env node\nconsole.log(JSON.stringify({ is_error: false, result: ${JSON.stringify(md)} }));\n`, { mode: 0o755 });
  const prev = process.env.KERF_CLAUDE_BIN;
  process.env.KERF_CLAUDE_BIN = bin;
  try {
    const s = await scanProject(fx.project);
    assert.equal(s.measured, true);
    const m = s.items.find((i) => i.id === memory.id);
    assert.equal(m.tokens, 1500);
    assert.equal(m.measured, true);
    assert.equal(s.items.find((i) => i.name === 'pdf-tool').tokens, 40);
    assert.equal(s.summary.byCategory.builtin.startup, 810, 'built-in skills count toward the total');
    assert.equal(s.summary.byCategory.builtin.count, 2);
    // --estimate なら claude を呼ばない
    assert.equal((await scanProject(fx.project, { measure: 'estimate' })).measured, false);
  } finally {
    process.env.KERF_CLAUDE_BIN = prev;
  }
  assert.equal(s0.measured, false, 'falls back to estimates when claude is missing');
});

test('a skill written recently is not reported as unused', async () => {
  const dir = path.join(fx.claude, 'skills', 'brand-new');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'SKILL.md'), '---\nname: brand-new\ndescription: Just written today.\n---\nBody.\n');
  try {
    const s = await scanProject(fx.project);
    const it = s.items.find((i) => i.name === 'brand-new');
    assert.ok(it.created);
    assert.ok(!s.unused.includes(it.id));
    assert.ok(s.unused.includes(s.items.find((i) => i.name === 'old-thing').id), 'old unused skills are still reported');
  } finally {
    await fs.rm(dir, { recursive: true });
  }
});

test('report: startup breakdown, agent verdicts and changes in HTML and Markdown', async () => {
  const now = Date.now();
  const iso = (d) => new Date(now + d * 86400_000).toISOString();
  const slug = projectSlug(fx.project);
  // 手戻りが多いエージェント。名前に < を入れて、HTML で escape されるか確かめる
  const run = (d) => ({ slug, agentType: 'fixer<x>', start: iso(d), status: 'completed', corrected: true, retried: false, reportChars: 500, totalTokens: 1000, toolCalls: 5, toolErrors: 0, tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, tools: {} });
  const runs = [run(-3), run(-2), run(-1)];
  const history = [
    { id: 'h2', ts: iso(-1), op: 'removeDuplicates', project: fx.project, files: [{ path: path.join(fx.project, 'CLAUDE.md'), backup: null }], trashed: [] },
    { id: 'h1', ts: iso(-2), op: 'edit', project: path.join(fx.home, 'elsewhere'), files: [], trashed: [] },
  ];
  const r = await collectReport(fx.project, { measure: 'estimate', runs, history, now });
  assert.equal(r.daily.length, 30, 'fills every day of the period');
  assert.deepEqual(r.changes.map((c) => c.h.id), ['h2'], 'only changes to this repository');
  assert.equal(r.agents.find((d) => d.agentType === 'fixer<x>').level, 'fix');
  assert.ok(r.categories.some((c) => c.key === 'memory'));

  const t = translator('en');
  const html = renderReport(r, t, 'html');
  assert.match(html, /^<!doctype html>/);
  for (const id of ['startup', 'usage', 'agents', 'history']) assert.ok(html.includes(`id="${id}"`), id);
  assert.ok(html.includes('fixer&lt;x&gt;') && !html.includes('fixer<x>'), 'escapes names');
  assert.ok(html.includes(t('reason.rework')));
  assert.ok(html.includes('#1'), 'numbers the change');

  const md = renderReport(r, t, 'markdown');
  assert.match(md, /^# kerf Report: /);
  assert.ok(md.includes(`## ${t('report.agents.title')}`));
  assert.ok(md.includes(`| fixer<x> | ${t('verdict.fix')} |`));
  assert.ok(md.includes(`### #1 `));
});
