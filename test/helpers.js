import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// 一時ディレクトリに架空の ~/.claude とプロジェクトを作り、環境変数で kerf をそこへ向ける
export async function makeFixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'kerf-test-')));
  const home = path.join(root, 'home');
  const claude = path.join(home, '.claude');
  const project = path.join(home, 'work', 'app');
  const w = async (p, text) => {
    await fs.mkdir(path.dirname(p), { recursive: true });
    await fs.writeFile(p, text);
  };

  await w(path.join(claude, 'CLAUDE.md'), '# Global\n\n- Always answer in Japanese.\n- Use pnpm for package management.\n');
  await w(
    path.join(project, 'CLAUDE.md'),
    '# App\n\n- Use pnpm for package management.\n- Run tests with `pnpm test` before committing.\n\nSee @docs/style.md for style.\n\n```\n@not/an/import.md\n```\n',
  );
  await w(path.join(project, 'docs', 'style.md'), '- Prefer named exports.\n- Run tests with pnpm test before committing!\n');
  await w(path.join(project, 'CLAUDE.local.md'), '- My local note here.\n');
  await w(path.join(project, 'packages', 'api', 'CLAUDE.md'), '- API package rules apply here.\n');
  await w(path.join(project, '.claude', 'rules', 'ts.md'), '---\npaths:\n  - "src/**/*.ts"\n---\n- Use strict TypeScript everywhere.\n');
  await w(path.join(project, '.claude', 'rules', 'general.md'), '- Keep functions small and focused.\n');

  await w(path.join(claude, 'skills', 'pdf-tool', 'SKILL.md'), '---\nname: pdf-tool\ndescription: Work with PDF files. Use when the user mentions PDFs.\n---\nBody text.\n');
  await w(path.join(claude, 'skills', 'old-thing', 'SKILL.md'), '---\nname: old-thing\ndescription: >\n  An old skill that nobody\n  uses anymore.\n---\nBody.\n');
  await w(path.join(claude, 'skills', 'old-thing', 'scripts', 'run.sh'), 'echo hi\n');
  await w(path.join(project, '.claude', 'skills', 'deploy', 'SKILL.md'), '---\nname: deploy\ndescription: Deploy the app.\ndisable-model-invocation: true\n---\nSteps.\n');
  await w(path.join(project, '.claude', 'commands', 'review.md'), '---\ndescription: Review the diff\n---\nReview it.\n');

  const pluginPath = path.join(claude, 'plugins', 'cache', 'mkt', 'toolkit', '1.0.0');
  await w(path.join(pluginPath, 'skills', 'charts', 'SKILL.md'), '---\nname: charts\ndescription: Draw charts.\n---\n');
  await w(
    path.join(claude, 'plugins', 'installed_plugins.json'),
    JSON.stringify({ version: 2, plugins: { 'toolkit@mkt': [{ scope: 'user', installPath: pluginPath, version: '1.0.0' }] } }),
  );
  // claude.ai から同期されるプラグイン
  const synced = path.join(claude, 'plugins', 'synced', 'org_1', 'plug_1');
  await w(path.join(synced, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'dbx', version: '1.0.0' }));
  await w(path.join(synced, 'skills', 'jobs', 'SKILL.md'), '---\nname: jobs\ndescription: Run data jobs.\n---\n');
  await w(path.join(synced, 'commands', 'setup.md'), '---\ndescription: Set up the CLI\n---\n');
  await w(path.join(claude, 'settings.json'), JSON.stringify({ enabledPlugins: { 'toolkit@mkt': true } }, null, 2) + '\n');

  const slug = project.replace(/[^a-zA-Z0-9]/g, '-');
  await w(path.join(claude, 'projects', slug, 'memory', 'MEMORY.md'), '- [Node](node.md) — use nvm\n');
  await w(path.join(claude, 'projects', slug, 'memory', 'node.md'), '---\nname: node\ndescription: node via nvm\n---\nUse nvm.\n');
  const now = new Date().toISOString();
  const lines = [
    { type: 'user', cwd: project, timestamp: now, message: { role: 'user', content: '<command-name>/review</command-name>' } },
    { type: 'assistant', cwd: project, timestamp: now, message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Skill', input: { skill: 'pdf-tool' } }] } },
    { type: 'assistant', cwd: project, timestamp: now, message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Skill', input: { skill: 'toolkit:charts' } }] } },
  ];
  // サブエージェント呼び出し（親側）と、その結果
  lines.push(
    { type: 'assistant', cwd: project, timestamp: now, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_A', name: 'Agent', input: { subagent_type: 'reviewer', description: 'Review the diff', prompt: 'review it' } }] } },
    {
      type: 'user',
      cwd: project,
      timestamp: now,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_A', content: 'ok' }] },
      toolUseResult: { status: 'completed', agentId: 'a1', agentType: 'reviewer', totalDurationMs: 12000, totalTokens: 999, totalToolUseCount: 2 },
    },
  );
  await w(path.join(claude, 'projects', slug, 'session-1.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  // サブエージェント側。1つのメッセージが2行に分かれて同じ usage が繰り返される実際の形式を再現する
  const usage = (i, r, c, o) => ({ input_tokens: i, cache_read_input_tokens: r, cache_creation_input_tokens: c, output_tokens: o });
  const sub = [
    { type: 'user', timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'review it' } },
    { type: 'assistant', timestamp: '2026-01-01T00:00:01.000Z', message: { id: 'm1', model: 'claude-haiku-5-5', usage: usage(10, 0, 1000, 50), content: [{ type: 'text', text: 'Looking' }] } },
    { type: 'assistant', timestamp: '2026-01-01T00:00:01.000Z', message: { id: 'm1', model: 'claude-haiku-5-5', usage: usage(10, 0, 1000, 50), content: [{ type: 'tool_use', name: 'Read', input: {} }] } },
    { type: 'user', timestamp: '2026-01-01T00:00:02.000Z', message: { role: 'user', content: [{ type: 'tool_result', is_error: true, content: 'nope' }] } },
    { type: 'assistant', timestamp: '2026-01-01T00:00:03.000Z', message: { id: 'm2', model: 'claude-haiku-5-5', usage: usage(5, 1000, 200, 100), content: [{ type: 'tool_use', name: 'Grep', input: {} }, { type: 'tool_use', name: 'SubagentHandback', input: {} }] } },
    { type: 'user', timestamp: '2026-01-01T00:00:04.000Z', message: { role: 'user', content: [{ type: 'tool_result', content: 'found' }] } },
  ];
  const subDir = path.join(claude, 'projects', slug, 'session-1', 'subagents');
  await w(path.join(subDir, 'agent-a1.jsonl'), sub.map((l) => JSON.stringify(l)).join('\n') + '\n');
  await w(path.join(subDir, 'agent-a1.meta.json'), JSON.stringify({ agentType: 'reviewer', isBuiltIn: false, description: 'Review the diff', toolUseId: 'toolu_A', finished: true }));

  // スキルは前から置いてあったことにする（作ったばかりのものは未使用と判定しないため）
  const old = new Date(Date.now() - 90 * 86400_000);
  for (const f of [path.join(claude, 'skills', 'pdf-tool', 'SKILL.md'), path.join(claude, 'skills', 'old-thing', 'SKILL.md'), path.join(project, '.claude', 'skills', 'deploy', 'SKILL.md'), path.join(project, '.claude', 'commands', 'review.md')])
    await fs.utimes(f, old, old);

  process.env.CLAUDE_CONFIG_DIR = claude;
  process.env.KERF_HOME = path.join(root, 'kerf');
  process.env.KERF_HOME_DIR = home;
  process.env.KERF_MANAGED_MEMORY = path.join(root, 'none', 'CLAUDE.md');
  // 本物の claude は呼ばない（実測は推定に戻る）
  process.env.KERF_CLAUDE_BIN = path.join(root, 'no-claude');
  return { root, home, claude, project, cleanup: () => fs.rm(root, { recursive: true, force: true }) };
}
