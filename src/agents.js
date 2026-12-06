import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import readline from 'node:readline';
import path from 'node:path';
import { claudeHome, kerfHome, projectSlug } from './paths.js';
import { walk, readText } from './fsutil.js';
import { humanText } from './usage.js';

// サブエージェントの実行記録を集め、種別ごとの性能（速さ・トークン・ツールの成否）を出す。
//   - <slug>/<session>/subagents/agent-<id>.jsonl … サブエージェント自身の会話（ターンごとの usage・ツール呼び出し）
//   - <slug>/<session>/subagents/agent-<id>.meta.json … 種別・説明・完了フラグ
//   - <slug>/<session>.jsonl の toolUseResult … 親から見た所要時間・合計トークン・状態
//   - 同じく <agent-message from=…> … バックグラウンド実行の結果が親に届いた時刻
//   - 同じくユーザーの発言 … 結果を受け取った直後の反応（差し戻しの目安）
// 結果はファイルの mtime/size をキーに ~/.kerf/cache/agents.json へキャッシュする。

const CACHE_VERSION = 4;
// 結果を親へ返すためのハーネス内部のツール。毎回1回呼ばれるだけなので集計から外す
const INTERNAL_TOOLS = new Set(['SubagentHandback']);
const cachePath = () => path.join(kerfHome(), 'cache', 'agents.json');

async function readLines(file, fn) {
  const rl = readline.createInterface({ input: createReadStream(file, 'utf8'), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    fn(obj, line);
  }
}

// サブエージェントのトランスクリプト1本を集計する
export async function scanSubagent(file) {
  const meta = JSON.parse((await readText(file.replace(/\.jsonl$/, '.meta.json'))) || '{}');
  const run = {
    agentId: path.basename(file).replace(/^agent-/, '').replace(/\.jsonl$/, ''),
    agentType: meta.agentType || 'unknown',
    // 古い記録には isBuiltIn が無いので、無ければ null（不明）にする
    builtIn: typeof meta.isBuiltIn === 'boolean' ? meta.isBuiltIn : null,
    description: meta.description || '',
    toolUseId: meta.toolUseId || null,
    background: meta.requestShape ? meta.requestShape !== 'foreground' : null,
    finished: meta.finished ?? null,
    start: null,
    end: null,
    models: {},
    turns: 0,
    peakContext: 0,
    // 最初のターンの入力。システムプロンプトや定義など、起動するだけでかかる量
    firstContext: null,
    // 親へ返した報告の長さ。長いほど親のコンテキストを圧迫する
    reportChars: null,
    tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    toolCalls: 0,
    toolErrors: 0,
    tools: {},
  };
  // 1つのアシスタントメッセージがコンテンツブロックごとに複数行に分かれ、同じ usage が繰り返されるので id で重複を除く
  const seen = new Set();
  await readLines(file, (o) => {
    if (o.timestamp) {
      if (!run.start || o.timestamp < run.start) run.start = o.timestamp;
      if (!run.end || o.timestamp > run.end) run.end = o.timestamp;
    }
    const m = o.message;
    if (!m) return;
    if (o.type === 'assistant') {
      const key = m.id || o.uuid;
      if (!seen.has(key)) {
        seen.add(key);
        run.turns++;
        if (m.model) run.models[m.model] = (run.models[m.model] || 0) + 1;
        const u = m.usage || {};
        run.tokens.input += u.input_tokens || 0;
        run.tokens.cacheRead += u.cache_read_input_tokens || 0;
        run.tokens.cacheWrite += u.cache_creation_input_tokens || 0;
        run.tokens.output += u.output_tokens || 0;
        // 1ターンで読んだ入力の大きさ。最大値は「どこまでコンテキストが膨らんだか」の目安になる
        const ctx = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
        if (ctx > run.peakContext) run.peakContext = ctx;
        if (run.firstContext == null) run.firstContext = ctx;
      }
      for (const c of Array.isArray(m.content) ? m.content : []) {
        if (c?.type === 'tool_use' && c.name === 'SubagentHandback') {
          const msg = c.input?.message ?? c.input?.report ?? '';
          run.reportChars = (run.reportChars || 0) + String(msg).length;
        }
        if (c?.type !== 'tool_use' || INTERNAL_TOOLS.has(c.name)) continue;
        run.toolCalls++;
        run.tools[c.name] = (run.tools[c.name] || 0) + 1;
      }
    } else if (o.type === 'user' && Array.isArray(m.content)) {
      for (const c of m.content) if (c?.type === 'tool_result' && c.is_error) run.toolErrors++;
    }
  });
  return run;
}

// 親トランスクリプトから Agent/Task ツールの呼び出しと結果、結果が届いた時刻、ユーザーの発言を拾う
export async function scanParent(file) {
  const calls = {};
  const handbacks = {};
  const humans = [];
  await readLines(file, (o, line) => {
    const text = humanText(o)?.slice(0, 160);
    if (text) humans.push({ at: o.timestamp, text });
    if (o.type === 'queue-operation' && o.operation === 'enqueue' && typeof o.content === 'string') {
      const m = /^<agent-message from="([^"]+)">/.exec(o.content);
      if (m && !handbacks[m[1]]) handbacks[m[1]] = o.timestamp;
    }
    if (!line.includes('subagent_type') && !line.includes('totalDurationMs') && !line.includes('tool_result')) return;
    const content = Array.isArray(o.message?.content) ? o.message.content : [];
    for (const c of content) {
      if (c?.type === 'tool_use' && (c.name === 'Agent' || c.name === 'Task') && c.input?.subagent_type) {
        calls[c.id] = {
          ...(calls[c.id] || {}),
          agentType: c.input.subagent_type,
          description: c.input.description || '',
          promptChars: (c.input.prompt || '').length,
          requestedModel: c.input.model || null,
          background: Boolean(c.input.run_in_background),
          at: o.timestamp,
        };
      }
      if (c?.type === 'tool_result' && calls[c.tool_use_id]) {
        calls[c.tool_use_id].isError = Boolean(c.is_error);
        calls[c.tool_use_id].resultAt = o.timestamp;
      }
    }
    const r = o.toolUseResult;
    const id = content.find((c) => c?.type === 'tool_result')?.tool_use_id;
    if (r && typeof r === 'object' && id && (r.agentType || r.totalDurationMs !== undefined || r.status === 'async_launched')) {
      calls[id] = {
        ...(calls[id] || {}),
        agentId: r.agentId || null,
        status: r.status || null,
        resolvedModel: r.resolvedModel || null,
        durationMs: r.totalDurationMs ?? null,
        totalTokens: r.totalTokens ?? null,
        toolUseCount: r.totalToolUseCount ?? null,
      };
    }
  });
  for (const c of Object.values(calls)) if (c.agentId && handbacks[c.agentId]) c.handbackAt = handbacks[c.agentId];
  return { calls, humans };
}

export async function scanAgentRuns() {
  const root = path.join(claudeHome(), 'projects');
  const files = await walk(root, { match: (n) => n.endsWith('.jsonl'), maxDepth: 4, skipHidden: false });
  let cache = {};
  try {
    const c = JSON.parse(await fs.readFile(cachePath(), 'utf8'));
    if (c.version === CACHE_VERSION) cache = c.files;
  } catch {}
  const next = {};
  for (const f of files) {
    let st;
    try {
      st = await fs.stat(f);
    } catch {
      continue;
    }
    const sig = `${st.mtimeMs}:${st.size}`;
    if (cache[f]?.sig === sig) {
      next[f] = cache[f];
      continue;
    }
    const isSub = path.basename(path.dirname(f)) === 'subagents';
    next[f] = { sig, ...(isSub ? { sub: await scanSubagent(f) } : await scanParent(f)) };
  }
  await fs.mkdir(path.dirname(cachePath()), { recursive: true });
  await fs.writeFile(cachePath(), JSON.stringify({ version: CACHE_VERSION, files: next }));

  // 親側の情報を toolUseId / agentId で突き合わせる
  const byToolUse = {};
  const byAgentId = {};
  const humansBySession = {};
  for (const [f, r] of Object.entries(next)) {
    if (!r.calls) continue;
    const [slug, base] = path.relative(root, f).split(path.sep);
    const session = base.replace(/\.jsonl$/, '');
    humansBySession[session] = r.humans || [];
    for (const [id, c] of Object.entries(r.calls)) {
      const entry = { ...c, toolUseId: id, slug, session };
      byToolUse[id] = entry;
      if (c.agentId) byAgentId[c.agentId] = entry;
    }
  }
  const runs = [];
  const matched = new Set();
  for (const [f, r] of Object.entries(next)) {
    if (!r.sub) continue;
    const s = r.sub;
    const p = (s.toolUseId && byToolUse[s.toolUseId]) || byAgentId[s.agentId] || null;
    if (p) matched.add(p.toolUseId);
    const [slug, session] = path.relative(root, f).split(path.sep);
    runs.push(finalize(s, p, slug, session));
  }
  // サブエージェント側のファイルが残っていない実行も、親の記録だけで数える
  for (const p of Object.values(byToolUse)) {
    if (matched.has(p.toolUseId) || p.durationMs === undefined) continue;
    runs.push(finalize(null, p, p.slug, p.session));
  }
  markRework(runs, humansBySession);
  return runs.sort((a, b) => (b.start || '').localeCompare(a.start || ''));
}

// 結果を受け取ったあとの反応から「手戻り」を推定する
//   - retried   … ユーザーが何も言わないうちに、親が同じエージェントをもう一度起動した
//   - corrected … 結果のすぐ後のユーザー発言が否定・やり直しの依頼だった
// どちらも推定なので、発言の冒頭を followUp として残し、画面で確かめられるようにする
const RETRY_WINDOW = 15 * 60_000;
const REPLY_WINDOW = 30 * 60_000;
export const NEGATIVE =
  /違う|ちがう|そうじゃな|間違|まちが|やり直|やりなお|ダメ|だめ|おかしい|できてない|できていない|直ってない|なってない|じゃなくて|ではなく|足りない|不十分|微妙|いまいち|イマイチ|ヒアリングして|\b(wrong|incorrect|not what|that's not|not quite|nope|redo|try again|doesn't work|didn't work|not working|broken|you forgot|you missed)\b|^no\b/i;

export function markRework(runs, humansBySession) {
  const bySession = new Map();
  for (const r of runs) {
    if (!r.session) continue;
    if (!bySession.has(r.session)) bySession.set(r.session, []);
    bySession.get(r.session).push(r);
  }
  for (const [session, rs] of bySession) {
    const humans = humansBySession[session] || [];
    const ends = rs.map((r) => r.endAt).filter(Boolean).sort();
    for (const r of rs) {
      if (!r.endAt) continue;
      const end = Date.parse(r.endAt);
      const nextHuman = humans.find((h) => h.at > r.endAt);
      // 次の結果が届く前に発言していれば、この結果への反応とみなす
      const nextEnd = ends.find((e) => e > r.endAt);
      if (nextHuman && Date.parse(nextHuman.at) - end <= REPLY_WINDOW && (!nextEnd || nextHuman.at < nextEnd)) {
        r.followUp = nextHuman.text;
        r.corrected = NEGATIVE.test(nextHuman.text);
      }
      const again = rs.find((x) => x !== r && x.agentType === r.agentType && x.start > r.endAt && Date.parse(x.start) - end <= RETRY_WINDOW);
      if (again && !(nextHuman && nextHuman.at < again.start)) r.retried = true;
    }
  }
}

function finalize(s, p, slug, session) {
  const tokens = s?.tokens || { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  const sumTokens = tokens.input + tokens.cacheRead + tokens.cacheWrite + tokens.output;
  const wall = s?.start && s?.end ? Date.parse(s.end) - Date.parse(s.start) : null;
  let status = p?.status || null;
  if (p?.isError) status = 'error';
  if (!status) status = s?.finished === true ? 'completed' : s?.finished === false ? 'incomplete' : 'unknown';
  const models = s?.models || {};
  const model = Object.keys(models).sort((a, b) => models[b] - models[a])[0] || p?.resolvedModel || p?.requestedModel || null;
  const start = s?.start || p?.at || null;
  // 結果が親に届いた時刻。バックグラウンド実行は報告の到着、同期実行はツール結果の時刻
  const endAt = p?.handbackAt || (p?.status !== 'async_launched' && p?.resultAt) || s?.end || null;
  if (status === 'async_launched') status = s?.finished === false ? 'incomplete' : s ? 'completed' : 'unknown';
  return {
    id: s?.agentId || p?.agentId || p?.toolUseId,
    slug,
    session: session || null,
    endAt,
    corrected: false,
    retried: false,
    followUp: null,
    firstContext: s?.firstContext ?? null,
    reportChars: s?.reportChars ?? null,
    agentType: s?.agentType !== 'unknown' && s?.agentType ? s.agentType : p?.agentType || 'unknown',
    builtIn: s?.builtIn ?? null,
    description: s?.description || p?.description || '',
    start,
    durationMs: p?.durationMs ?? wall,
    status,
    model,
    background: s?.background ?? p?.background ?? null,
    turns: s?.turns ?? null,
    tokens,
    // 親の totalTokens は版によって最終ターン分だけのことがあるので、サブエージェント側の合計を優先する
    totalTokens: s ? sumTokens : (p?.totalTokens ?? null),
    peakContext: s ? s.peakContext : null,
    toolCalls: s ? s.toolCalls : (p?.toolUseCount ?? null),
    toolErrors: s ? s.toolErrors : null,
    tools: s?.tools || {},
    promptChars: p?.promptChars ?? null,
  };
}

// ---- 集計 ----------------------------------------------------------------

function quantile(sorted, q) {
  if (!sorted.length) return null;
  const i = (sorted.length - 1) * q;
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  return Math.round(sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo));
}

const avg = (xs) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null);

export function summarizeAgents(runs) {
  const groups = new Map();
  for (const r of runs) {
    if (!groups.has(r.agentType)) groups.set(r.agentType, []);
    groups.get(r.agentType).push(r);
  }
  const out = [];
  for (const [agentType, rs] of groups) {
    const durations = rs.map((r) => r.durationMs).filter((x) => x != null).sort((a, b) => a - b);
    const totals = rs.map((r) => r.totalTokens).filter((x) => x != null);
    const known = rs.filter((r) => r.status !== 'unknown');
    const ok = known.filter((r) => r.status === 'completed');
    const withTools = rs.filter((r) => r.toolErrors != null);
    const calls = withTools.reduce((a, r) => a + r.toolCalls, 0);
    const errors = withTools.reduce((a, r) => a + r.toolErrors, 0);
    const tk = rs.reduce(
      (a, r) => ({
        input: a.input + r.tokens.input,
        cacheRead: a.cacheRead + r.tokens.cacheRead,
        cacheWrite: a.cacheWrite + r.tokens.cacheWrite,
        output: a.output + r.tokens.output,
      }),
      { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    );
    const inTotal = tk.input + tk.cacheRead + tk.cacheWrite;
    const models = {};
    const tools = {};
    for (const r of rs) {
      if (r.model) models[r.model] = (models[r.model] || 0) + 1;
      for (const [k, v] of Object.entries(r.tools)) tools[k] = (tools[k] || 0) + v;
    }
    out.push({
      agentType,
      builtIn: rs.find((r) => r.builtIn != null)?.builtIn ?? null,
      runs: rs.length,
      successRate: known.length ? ok.length / known.length : null,
      failures: known.length - ok.length,
      durationP50: quantile(durations, 0.5),
      durationP90: quantile(durations, 0.9),
      tokensAvg: avg(totals),
      tokensTotal: totals.reduce((a, b) => a + b, 0),
      outputAvg: avg(rs.filter((r) => r.turns != null).map((r) => r.tokens.output)),
      peakContextAvg: avg(rs.map((r) => r.peakContext).filter((x) => x != null)),
      cacheHitRate: inTotal ? tk.cacheRead / inTotal : null,
      toolCallsAvg: avg(rs.map((r) => r.toolCalls).filter((x) => x != null)),
      toolErrorRate: calls ? errors / calls : null,
      turnsAvg: avg(rs.map((r) => r.turns).filter((x) => x != null)),
      toolCallsP50: quantile(rs.map((r) => r.toolCalls).filter((x) => x != null).sort((a, b) => a - b), 0.5),
      firstContextAvg: avg(rs.map((r) => r.firstContext).filter((x) => x != null)),
      reportCharsAvg: avg(rs.map((r) => r.reportChars).filter((x) => x != null)),
      retryRate: rs.length ? rs.filter((r) => r.retried).length / rs.length : null,
      correctionRate: rs.filter((r) => r.endAt).length ? rs.filter((r) => r.corrected).length / rs.filter((r) => r.endAt).length : null,
      reworkRate: rs.length ? rs.filter((r) => r.retried || r.corrected).length / rs.length : null,
      models,
      topTools: Object.entries(tools)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 5),
      last: rs.reduce((a, r) => (r.start && (!a || r.start > a) ? r.start : a), null),
    });
  }
  return out.sort((a, b) => b.tokensTotal - a.tokensTotal);
}

// プロジェクトで絞り込み（null なら全プロジェクト）
export function agentReport(runs, projectDir, { recent = 50 } = {}) {
  const slug = projectDir ? projectSlug(projectDir) : null;
  const rs = slug ? runs.filter((r) => r.slug === slug) : runs;
  return { scope: slug ? 'project' : 'all', total: rs.length, byType: summarizeAgents(rs), recent: rs.slice(0, recent) };
}
