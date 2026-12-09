import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectLang, translator } from './i18n.js';
import { scanProject } from './scan.js';
import { scanUsage, listProjects } from './usage.js';
import { scanAgentRuns, agentReport } from './agents.js';
import { CATEGORIES } from './analyze.js';
import { diagnoseAgents } from './tuning.js';
import { buildTodos, sortTodos, readIgnored, todoVars } from './todo.js';
import { runDoctor } from './doctor.js';
import { runCheck } from './check.js';
import { notifyStart, refreshNotices } from './notify.js';
import { plan, apply } from './actions.js';
import { loadConfig, flatten, userConfigPath, projectConfigPath, TEMPLATE } from './config.js';
import { tildify, kerfHome } from './paths.js';
import { collectReport, renderReport, FORMATS } from './report.js';
import { localDay } from './usage.js';

const pkg = JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'));

export function parseArgs(argv) {
  const args = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h') args.flags.help = true;
    else if (a === '-v') args.flags.version = true;
    else if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=');
      if (v !== undefined) args.flags[k] = v;
      else if (['lang', 'days', 'format', 'out'].includes(k)) args.flags[k] = argv[++i];
      else args.flags[k] = true;
    } else args._.push(a);
  }
  return args;
}

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code) => (s) => (color ? `\x1b[${code}m${s}\x1b[0m` : String(s));
const dim = c(2);
const bold = c(1);
const cyan = c(36);
const yellow = c(33);

// 全角文字の幅を考慮したパディング
function width(s) {
  let w = 0;
  for (const ch of s) w += /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/.test(ch) ? 2 : 1;
  return w;
}
const padEnd = (s, n) => s + ' '.repeat(Math.max(0, n - width(s)));
const padStart = (s, n) => ' '.repeat(Math.max(0, n - width(s))) + s;
const num = (n) => n.toLocaleString('en-US');
const bar = (v, max, len = 24) => '█'.repeat(Math.round((v / (max || 1)) * len)).padEnd(len, '·');

function progress(t) {
  if (!process.stderr.isTTY) return undefined;
  return (done, total) => {
    if (done % 25 === 0 || done === total) process.stderr.write(`\r${dim(t('cli.scanning', { done, total }))}`);
    if (done === total) process.stderr.write('\r\x1b[K');
  };
}

async function cmdScan(dir, flags, t) {
  const usage = await scanUsage({ onProgress: progress(t) });
  const s = await scanProject(dir, { usage, days: Number(flags.days) || 30, thresholds: flags.config.thresholds, measure: flags.measure });
  if (flags.json) {
    const { items, ...rest } = s;
    console.log(JSON.stringify({ ...rest, items: items.map(({ text, contextText, fullText, ...i }) => i) }, null, 2));
    return;
  }
  console.log(bold(t('cli.project', { dir: s.project.display })));
  console.log(t('cli.total', { tokens: bold(cyan(num(s.summary.startup))), kind: s.measured ? t('common.measured') : t('common.estimate') }));
  console.log();
  console.log(bold(t('cli.byCategory')));
  const max = Math.max(...CATEGORIES.map((k) => s.summary.byCategory[k].startup));
  for (const k of CATEGORIES) {
    const v = s.summary.byCategory[k];
    if (!v.count) continue;
    console.log(`  ${padEnd(t(`cat.${k}`), 14)} ${padStart(num(v.startup), 8)}  ${cyan(bar(v.startup, max))}  ${dim(`${v.count}`)}`);
  }
  console.log();
  console.log(bold(t('cli.topItems')));
  const top = s.items.filter((i) => i.load === 'startup').sort((a, b) => b.tokens - a.tokens).slice(0, 12);
  for (const i of top) {
    console.log(`  ${padStart(num(i.tokens), 7)}  ${padEnd(t(`cat.${i.kind}`), 12)} ${i.group === 'skills' ? i.name : i.display}`);
  }
  console.log();
  const wasted = s.duplicates.reduce((a, g) => a + g.wasted, 0);
  console.log(yellow(t('cli.dupes', { groups: s.duplicates.length, tokens: num(wasted) })));
  const unused = s.items.filter((i) => s.unused.includes(i.id));
  console.log(yellow(t('cli.unused', { count: unused.length, days: s.usageInfo.days, tokens: num(unused.reduce((a, i) => a + i.tokens, 0)) })));
}

async function cmdDupes(dir, flags, t) {
  const s = await scanProject(dir, { usage: await scanUsage({ onProgress: progress(t) }), measure: flags.measure });
  if (flags.json) return console.log(JSON.stringify(s.duplicates, null, 2));
  if (!s.duplicates.length) return console.log(t('dup.none'));
  for (const g of s.duplicates) {
    const label = g.type === 'exact' ? t('dup.exact') : t('dup.near', { pct: `${Math.round(g.similarity * 100)}%` });
    console.log(bold(`${yellow(label)}  ~${g.wasted} ${t('common.tokens')}`));
    for (const o of g.occurrences) console.log(`  ${dim(`${o.display}:${o.line}`)}  ${o.text.trim()}`);
    console.log();
  }
}

async function cmdUnused(dir, flags, t) {
  const days = Number(flags.days) || 30;
  const usage = await scanUsage({ onProgress: progress(t) });
  const s = await scanProject(dir, { usage, days, measure: flags.measure });
  const list = s.items.filter((i) => s.unused.includes(i.id));
  if (flags.json) return console.log(JSON.stringify(list.map(({ text, contextText, fullText, ...i }) => i), null, 2));
  console.log(t('cli.unused', { count: list.length, days, tokens: num(list.reduce((a, i) => a + i.tokens, 0)) }));
  for (const i of list) {
    const last = i.usage.last ? i.usage.last.slice(0, 10) : t('common.never');
    console.log(`  ${padStart(num(i.tokens), 6)}  ${padEnd(i.name, 40)} ${dim(`${t(`scope.${i.scope}`)} · ${last}`)}`);
  }
}

export const fmtMs = (ms) => {
  if (ms == null) return '—';
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  return m < 60 ? `${m}m${String(Math.round((ms % 60_000) / 1000)).padStart(2, '0')}s` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`;
};
const compact = (n) => (n == null ? '—' : Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(n));
const rate = (r) => (r == null ? '—' : `${Math.round(r * 100)}%`);

async function cmdTodo(dir, flags, t) {
  const days = Number(flags.days) || 30;
  const usage = await scanUsage({ onProgress: progress(t) });
  const s = await scanProject(dir, { usage, days, thresholds: flags.config.thresholds, measure: flags.measure });
  const diagnoses = diagnoseAgents({ runs: await scanAgentRuns(), items: s.items, projectDir: dir, days, thresholds: flags.config.thresholds });
  const ignored = await readIgnored(dir);
  const todos = sortTodos(buildTodos({ scan: s, diagnoses })).filter((x) => flags.all || !ignored.has(x.id));
  if (flags.json) return console.log(JSON.stringify(todos, null, 2));
  if (!todos.length) return console.log(t('todo.none'));
  const levelColor = { cut: c(31), fix: yellow, tune: cyan, warn: yellow };
  const lw = Math.max(...['cut', 'fix', 'tune', 'warn'].map((l) => width(t(`level.${l}`))));
  for (const td of todos) {
    const tokens = td.tokens ? `${td.size ? '' : '−'}${num(td.tokens)}` : '—';
    const line = `  ${levelColor[td.level](padEnd(t(`level.${td.level}`), lw))}  ${padStart(tokens, 7)}  ${t(`todo.${td.kind}.title`, todoVars(td))}`;
    console.log(ignored.has(td.id) ? dim(line) : line);
  }
}

async function cmdAgents(dir, flags, t) {
  const runs = await scanAgentRuns();
  const rep = agentReport(runs, flags.all ? null : dir);
  if (flags.json) return console.log(JSON.stringify(rep, null, 2));
  console.log(bold(t('cli.agents', { runs: rep.total, scope: flags.all ? t('agents.scope.all') : dir })));
  if (!rep.total) return console.log(t('agents.none'));
  const cols = [
    ['agents.type', (g) => g.agentType, padEnd],
    ['agents.runs', (g) => String(g.runs)],
    ['agents.success', (g) => rate(g.successRate)],
    ['agents.duration', (g) => `${fmtMs(g.durationP50)} / ${fmtMs(g.durationP90)}`],
    ['agents.tokens', (g) => compact(g.tokensAvg)],
    ['agents.peak', (g) => compact(g.peakContextAvg)],
    ['agents.cache', (g) => rate(g.cacheHitRate)],
    ['agents.toolCalls', (g) => String(g.toolCallsAvg ?? '—')],
    ['agents.toolErrors', (g) => rate(g.toolErrorRate)],
    ['agents.rework', (g) => rate(g.reworkRate)],
  ];
  // 判定は定義の場所で数える範囲が変わるので、このリポジトリを見ているときだけ出す
  if (!flags.all) {
    const s = await scanProject(dir, { usage: await scanUsage(), days: Number(flags.days) || 30, thresholds: flags.config.thresholds, measure: flags.measure });
    const diag = Object.fromEntries(diagnoseAgents({ runs, items: s.items, projectDir: dir, thresholds: flags.config.thresholds }).map((d) => [d.agentType, d]));
    cols.push(['agents.verdict', (g) => (diag[g.agentType] ? t(`verdict.${diag[g.agentType].level}`) : '')]);
  }
  // 列幅は見出しと値の長い方に合わせる
  const cells = rep.byType.map((g) => cols.map(([, f]) => f(g)));
  const widths = cols.map(([k], i) => Math.max(width(t(k)), ...cells.map((r) => width(r[i]))));
  const row = (vals) => vals.map((v, i) => (cols[i][2] || padStart)(v, widths[i])).join('  ');
  console.log(dim(row(cols.map(([k]) => t(k)))));
  rep.byType.forEach((g, i) => {
    const line = row(cells[i]);
    console.log(g.toolErrorRate >= 0.05 || (g.successRate != null && g.successRate < 0.9) ? yellow(line) : line);
  });
}

async function cmdProjects(flags, t) {
  const list = await listProjects(await scanUsage({ onProgress: progress(t) }), { all: Boolean(flags.all) });
  if (flags.json) return console.log(JSON.stringify(list, null, 2));
  if (!list.length) return console.log(t('cli.noProjects'));
  for (const p of list) console.log(`  ${(p.last || '').slice(0, 10)}  ${padStart(String(p.sessions), 4)}  ${p.exists ? p.display : dim(p.display)}`);
}

// Claude Code の形式が変わっていないか確かめる
async function cmdDoctor(dir, flags, t) {
  const checks = await runDoctor(dir);
  if (flags.json) return console.log(JSON.stringify(checks, null, 2));
  const mark = { ok: c(32)('✓'), warn: yellow('!'), fail: c(31)('✗') };
  for (const ch of checks) console.log(`  ${mark[ch.level]} ${t(`doctor.${ch.id}.${ch.level === 'ok' ? 'ok' : 'bad'}`, ch.vars)}`);
  const bad = checks.filter((x) => x.level !== 'ok').length;
  console.log(`\n${bad ? yellow(t('doctor.summaryBad', { n: bad })) : t('doctor.summaryOk')}`);
  if (checks.some((x) => x.level === 'fail')) process.exitCode = 1;
}

// CI や pre-commit 向けの検査。問題があれば終了コード 1。
// GitHub Actions の中では、PR の該当行に注釈が付く形式でも出す
async function cmdCheck(dir, flags, t) {
  const lim = flags.config.check || {};
  // 上限を自分で決めたときだけ落とす。決めていなければ「大きい」の目安（large_memory）で warning にとどめる
  const r = await runCheck(dir, {
    maxTokens: lim.max_tokens ?? flags.config.thresholds.large_memory,
    maxTotal: lim.max_total ?? null,
    sizeLevel: lim.max_tokens != null ? 'error' : 'warning',
  });
  const failing = r.problems.filter((p) => p.level === 'error' || flags.strict);
  if (flags.json) {
    console.log(JSON.stringify(r, null, 2));
  } else {
    // 上限を決めていないときの大きさは「目安」と言い分ける
    const msg = (p) => t(`check.${p.kind === 'size' && p.level === 'warning' ? 'sizeSoft' : p.kind}`, { ...p.vars, ...(p.vars.tokens != null && { tokens: num(p.vars.tokens), max: num(p.vars.max) }) });
    if (process.env.GITHUB_ACTIONS === 'true')
      for (const p of r.problems) console.log(`::${p.level === 'error' || flags.strict ? 'error' : 'warning'}${p.file ? ` file=${p.file},line=${p.line}` : ''}::${msg(p)}`);
    console.log(dim(t('check.files', { n: r.files.length, tokens: num(r.total) })));
    for (const p of r.problems) {
      const mark = p.level === 'error' || flags.strict ? c(31)('✗') : yellow('!');
      console.log(`  ${mark} ${p.file ? bold(`${p.file}:${p.line}`) + '  ' : ''}${msg(p)}`);
    }
    if (r.problems.some((p) => p.kind === 'size' || p.kind === 'total')) console.log(dim(`\n${t('check.sizeHint')}`));
    console.log(failing.length ? `\n${c(31)(t('check.failed', { n: failing.length }))}` : `\n${t(r.problems.length ? 'check.okWarnings' : 'check.ok', { n: r.problems.length })}`);
  }
  if (failing.length) process.exitCode = 1;
}

// 状況をまとめたレポート。HTML は ~/.kerf/reports に書き出してブラウザで開く。
// Markdown は --out が無ければ標準出力に出す（パイプやコピー向け）
async function cmdReport(dir, flags, t) {
  const format = flags.format === 'md' ? 'markdown' : flags.format || 'html';
  if (!FORMATS.includes(format)) {
    console.error(t('report.badFormat', { format }));
    process.exitCode = 1;
    return;
  }
  const r = await collectReport(dir, { days: Number(flags.days) || 30, thresholds: flags.config.thresholds, measure: flags.measure, onProgress: progress(t) });
  const text = renderReport(r, t, format);
  const out = typeof flags.out === 'string' ? flags.out : format === 'html' ? path.join(kerfHome(), 'reports', `${path.basename(dir)}-${localDay(Date.now())}.html`) : '-';
  if (out === '-') return void process.stdout.write(text);
  const file = path.resolve(out);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  console.log(t('report.written', { file: tildify(file) }));
  if (format === 'html' && !flags['no-open'] && process.stdout.isTTY) openFile(file);
}

// 既定のアプリで開く。開けなくてもパスは表示済みなので、失敗は無視する
function openFile(file) {
  const [cmd, args] = process.platform === 'darwin' ? ['open', [file]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', file]] : ['xdg-open', [file]];
  import('node:child_process').then(({ spawn }) => {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    child.on('error', () => {});
    child.unref();
  });
}

// SessionStart フックから呼ばれる通知。Claude Code は stdin に cwd などの JSON を渡す。
// セッションの開始を邪魔しないように、何があっても失敗せずに終わる
async function cmdNotify(dir, flags, t) {
  try {
    if (flags.refresh) return void (await refreshNotices(dir, t));
    let cwd = dir;
    if (!process.stdin.isTTY) {
      const input = await new Promise((resolve) => {
        let s = '';
        const timer = setTimeout(() => resolve(s), 1000);
        process.stdin.on('data', (d) => (s += d));
        process.stdin.on('end', () => (clearTimeout(timer), resolve(s)));
      });
      // 読み終わったら閉じる（開いたままだとプロセスが終わらない）
      process.stdin.destroy();
      try {
        cwd = JSON.parse(input).cwd || cwd;
      } catch {}
    }
    const lines = await notifyStart(cwd, t, { minIncrease: flags.config.notify?.min_increase ?? 1000 });
    // 普通の文字列は Claude のコンテキストに入るので、画面にだけ出る systemMessage で返す
    if (lines.length) console.log(JSON.stringify({ systemMessage: lines.map((l) => `kerf: ${l}`).join('\n') }));
  } catch {}
}

// kerf hook install / uninstall: ~/.claude/settings.json の SessionStart フックに kerf notify を足す／外す
async function cmdHook(sub, flags, t) {
  if (!['install', 'uninstall'].includes(sub)) {
    console.error(t('hook.usage'));
    process.exitCode = 1;
    return;
  }
  // nvm などで PATH が変わっても動くように、node と kerf を絶対パスで書く
  const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'kerf.js');
  const command = `"${process.execPath}" "${path.resolve(bin)}" notify`;
  const p = await plan(null, { type: 'hook', enabled: sub === 'install', command });
  const change = p.changes[0];
  if (!change.stats.added && !change.stats.removed) return console.log(t(sub === 'install' ? 'hook.already' : 'hook.notInstalled'));
  console.log(bold(change.display));
  for (const h of change.hunks) for (const l of h.lines) console.log(l.op === '+' ? c(32)(`+ ${l.text}`) : l.op === '-' ? c(31)(`- ${l.text}`) : dim(`  ${l.text}`));
  if (!flags.yes) {
    if (!process.stdin.isTTY) {
      console.error(t('hook.needsYes'));
      process.exitCode = 1;
      return;
    }
    const { createInterface } = await import('node:readline/promises');
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question(`\n${t('hook.confirm')} [y/N] `);
    rl.close();
    if (!/^y/i.test(answer.trim())) return console.log(t('hook.cancelled'));
  }
  await apply(p, { project: null });
  console.log(t(sub === 'install' ? 'hook.installed' : 'hook.uninstalled'));
}

// 設定の確認（kerf config）と、ひな形の作成（kerf config init [--project]）
function cmdConfig(dir, sub, flags, t) {
  if (sub === 'init') {
    const file = flags.project ? projectConfigPath(dir) : userConfigPath();
    if (fs.existsSync(file)) {
      console.error(t('config.exists', { file: tildify(file) }));
      process.exitCode = 1;
      return;
    }
    fs.writeFileSync(file, TEMPLATE);
    return console.log(t('config.created', { file: tildify(file) }));
  }
  const c = flags.config;
  if (flags.json) return console.log(JSON.stringify(c, null, 2));
  console.log(bold(t('config.files')));
  for (const f of [userConfigPath(), projectConfigPath(dir)]) console.log(`  ${c.sources.includes(f) ? '✓' : dim('·')} ${c.sources.includes(f) ? tildify(f) : dim(tildify(f))}`);
  for (const e of c.errors) console.log(yellow(`  ${t('config.badLine', { line: e })}`));
  console.log(`\n${bold(t('config.values'))}`);
  const rows = flatten(c);
  const w = Math.max(...rows.map(([k]) => k.length));
  for (const [k, v] of rows) console.log(`  ${k.padEnd(w)}  ${v == null ? dim('—') : v}`);
}

export async function main(argv) {
  const { _, flags } = parseArgs(argv);

  // 引数なし、またはディレクトリだけ渡されたら TUI を開く
  const known = ['scan', 'todo', 'dupes', 'unused', 'agents', 'projects', 'config', 'doctor', 'check', 'notify', 'hook', 'report', 'tui'];
  const cmd = known.includes(_[0]) ? _[0] : _.length <= 1 ? 'tui' : _[0];
  const sub = cmd === 'config' && _[1] === 'init' ? 'init' : cmd === 'hook' ? _[1] || '' : null;
  const target = cmd === 'tui' && _[0] !== 'tui' ? _[0] : sub ? _[2] : _[1];
  const dir = path.resolve(target || process.cwd());

  // 優先順位: 引数 → 環境変数 → リポジトリの .kerfconfig → ~/.kerfconfig → 既定値
  const config = loadConfig(dir);
  flags.config = config;
  if (flags.days == null && config.days) flags.days = config.days;
  // --estimate で実測をやめる。設定の measure = estimate でも同じ
  flags.measure = flags.estimate || config.measure === 'estimate' ? 'estimate' : 'claude';
  const t = translator(detectLang(flags.lang, config.lang));
  if (flags.version) return console.log(pkg.version);
  if (flags.help) return console.log(`kerf ${pkg.version} — ${t('app.tagline')}\n\n${t('cli.usage')}`);
  switch (cmd) {
    case 'config':
      return cmdConfig(dir, sub, flags, t);
    case 'doctor':
      return cmdDoctor(dir, flags, t);
    case 'check':
      return cmdCheck(dir, flags, t);
    case 'notify':
      return cmdNotify(dir, flags, t);
    case 'hook':
      return cmdHook(sub, flags, t);
    case 'scan':
      return cmdScan(dir, flags, t);
    case 'todo':
      return cmdTodo(dir, flags, t);
    case 'dupes':
      return cmdDupes(dir, flags, t);
    case 'unused':
      return cmdUnused(dir, flags, t);
    case 'projects':
      return cmdProjects(flags, t);
    case 'agents':
      return cmdAgents(dir, flags, t);
    case 'report':
      return cmdReport(dir, flags, t);
    case 'tui': {
      if (!process.stdout.isTTY || !process.stdin.isTTY) {
        console.error(t('cli.needsTty'));
        process.exitCode = 1;
        return;
      }
      const { runTui } = await import('./tui/index.js');
      return runTui({ project: dir, t, days: Number(flags.days) || 30, autofix: Boolean(flags.autofix), config: { ...config, measure: flags.measure } });
    }
    default:
      console.error(t('cli.unknownCommand', { cmd }));
      console.error(t('cli.usage'));
      process.exitCode = 1;
  }
}
