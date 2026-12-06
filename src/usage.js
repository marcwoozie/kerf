import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import readline from 'node:readline';
import path from 'node:path';
import { claudeHome, kerfHome, tildify, projectSlug } from './paths.js';
import { walk } from './fsutil.js';

// ~/.claude/projects/**/*.jsonl（セッションのトランスクリプト）を走査し、
// スキル・スラッシュコマンド・サブエージェントがいつ何回使われたかを集計する。
// あわせて、日ごとのトークン消費・コンテキストの自動要約・ユーザーの発言も拾う。
// 結果はファイルの mtime/size をキーに ~/.kerf/cache/usage.json へキャッシュする。

const CACHE_VERSION = 4;
const cachePath = () => path.join(kerfHome(), 'cache', 'usage.json');
const COMMAND_RE = /<command-name>\/?([^<\s]+)<\/command-name>/g;

function bump(map, name, kind, ts, cwd) {
  const key = `${kind}:${name}`;
  const e = (map[key] ||= { name, kind, count: 0, last: null, first: null, projects: {} });
  e.count++;
  if (ts && (!e.last || ts > e.last)) e.last = ts;
  if (ts && (!e.first || ts < e.first)) e.first = ts;
  if (cwd) e.projects[cwd] = (e.projects[cwd] || 0) + 1;
}

function textsOf(content) {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content.filter((c) => c?.type === 'text' && typeof c.text === 'string').map((c) => c.text);
}

// ローカル時刻での日付（YYYY-MM-DD）
export function localDay(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// ユーザーが打った発言だけを拾う（コマンド出力・要約・割り込み通知・エージェントの報告は除く）
export function humanText(o) {
  let text = null;
  if (o.attachment?.type === 'queued_command' && typeof o.attachment.prompt === 'string') text = o.attachment.prompt;
  else if (o.type === 'user' && !o.isMeta && !o.isSidechain && !o.isCompactSummary) {
    const c = o.message?.content;
    if (typeof c === 'string') text = c;
    else if (Array.isArray(c) && !c.some((b) => b?.type === 'tool_result')) text = textsOf(c).join('\n');
  }
  const s = text?.trim();
  if (!s || /^(<|\[Request interrupted|This session is being continued|Caveat:)/.test(s)) return null;
  return s;
}

const usageNum = (line, key, from) => {
  const m = new RegExp(`"${key}":(\\d+)`).exec(line.slice(from));
  return m ? Number(m[1]) : 0;
};

export async function scanTranscript(file) {
  const uses = {};
  let cwd = null;
  let first = null;
  let last = null;
  // 日ごとのトークン（同じメッセージが複数行に分かれて usage が繰り返されるので id で重複を除く）
  const daily = {};
  const seenMsg = new Set();
  const compactions = [];
  const prompts = [];
  // Claude が読んだ・書いたファイル（どこで作業しているかの根拠に使う）
  const touched = {};
  const rl = readline.createInterface({ input: createReadStream(file, 'utf8'), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!cwd) {
      const m = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(line);
      if (m) cwd = JSON.parse(`"${m[1]}"`);
    }
    const tm = /"timestamp":"([^"]+)"/.exec(line);
    const ts = tm ? tm[1] : null;
    if (ts) {
      if (!first || ts < first) first = ts;
      if (!last || ts > last) last = ts;
    }
    // usage は行全体をパースせずに数字だけ抜く（巨大な行が多いため）
    const u = line.indexOf('"usage":');
    if (u >= 0 && line.includes('"type":"assistant"')) {
      const id = /"id":"(msg_[^"]+)"/.exec(line)?.[1];
      const day = ts && localDay(ts);
      if (day && (!id || !seenMsg.has(id))) {
        if (id) seenMsg.add(id);
        const d = (daily[day] ||= { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, turns: 0 });
        d.input += usageNum(line, 'input_tokens', u);
        d.cacheRead += usageNum(line, 'cache_read_input_tokens', u);
        d.cacheWrite += usageNum(line, 'cache_creation_input_tokens', u);
        d.output += usageNum(line, 'output_tokens', u);
        d.turns++;
      }
    }
    if (line.includes('"file_path"') && line.includes('"tool_use"')) {
      for (const m of line.matchAll(/"name":"(Read|Edit|Write|MultiEdit|NotebookEdit)","input":\{[^}]*?"file_path":"((?:[^"\\]|\\.)*)"/g)) {
        let f;
        try {
          f = JSON.parse(`"${m[2]}"`);
        } catch {
          continue;
        }
        const e = (touched[f] ||= [0, 0]);
        e[m[1] === 'Read' ? 0 : 1]++;
      }
    }
    if (line.includes('"compact_boundary"')) {
      try {
        const o = JSON.parse(line);
        if (o.subtype === 'compact_boundary') compactions.push({ at: o.timestamp, trigger: o.compactMetadata?.trigger || null, preTokens: o.compactMetadata?.preTokens ?? null });
      } catch {}
    }
    if ((line.includes('"type":"user"') && !line.includes('"tool_result"')) || line.includes('"queued_command"')) {
      try {
        const text = humanText(JSON.parse(line));
        if (text) prompts.push({ at: ts, text: text.slice(0, 400) });
      } catch {}
    }
    // 高速化のため、関係しそうな行だけ JSON パースする
    if (!line.includes('"Skill"') && !line.includes('command-name') && !line.includes('subagent_type')) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const at = obj.timestamp || ts;
    const lineCwd = obj.cwd || cwd;
    const content = obj.message?.content;
    if (Array.isArray(content)) {
      for (const c of content) {
        if (c?.type !== 'tool_use') continue;
        if (c.name === 'Skill' && typeof c.input?.skill === 'string') bump(uses, c.input.skill, 'skill', at, lineCwd);
        if ((c.name === 'Agent' || c.name === 'Task') && typeof c.input?.subagent_type === 'string')
          bump(uses, c.input.subagent_type, 'agent', at, lineCwd);
      }
    }
    if (obj.type === 'user') {
      for (const t of textsOf(content)) for (const m of t.matchAll(COMMAND_RE)) bump(uses, m[1], 'command', at, lineCwd);
    }
  }
  return { uses, cwd, first, last, daily, compactions, prompts, touched };
}

export async function scanUsage({ onProgress } = {}) {
  const root = path.join(claudeHome(), 'projects');
  const files = await walk(root, { match: (n) => n.endsWith('.jsonl'), maxDepth: 4, skipHidden: false });
  let cache = {};
  try {
    const c = JSON.parse(await fs.readFile(cachePath(), 'utf8'));
    if (c.version === CACHE_VERSION) cache = c.files;
  } catch {}
  const next = {};
  let done = 0;
  for (const f of files) {
    let st;
    try {
      st = await fs.stat(f);
    } catch {
      continue;
    }
    const sig = `${st.mtimeMs}:${st.size}`;
    next[f] = cache[f]?.sig === sig ? cache[f] : { sig, ...(await scanTranscript(f)) };
    onProgress?.(++done, files.length);
  }
  await fs.mkdir(path.dirname(cachePath()), { recursive: true });
  await fs.writeFile(cachePath(), JSON.stringify({ version: CACHE_VERSION, files: next }));

  // 全ファイル分を合算
  const total = {};
  let since = null;
  // プロジェクトは ~/.claude/projects/<slug> 単位でまとめる。表示名には slug と一致する cwd を使う
  const projects = {};
  for (const [file, r] of Object.entries(next)) {
    if (r.first && (!since || r.first < since)) since = r.first;
    const rel = path.relative(root, file).split(path.sep)[0];
    const p = (projects[rel] ||= { slug: rel, dir: null, cwds: {}, sessions: 0, last: null, activity: { daily: {}, compactions: [], prompts: [], touched: {} } });
    // サブエージェントのトランスクリプトは <slug>/<session>/subagents/ の下にある
    const isMain = path.dirname(file) === path.join(root, rel);
    if (isMain) p.sessions++;
    const act = p.activity;
    // 読み書きの記録は、サブエージェントの分も含めて数える（日付は使わないので期間では絞れない）
    if (r.last) for (const [f, [rd, ed]] of Object.entries(r.touched || {})) {
      const e = (act.touched[f] ||= { read: 0, edit: 0, last: null });
      e.read += rd;
      e.edit += ed;
      if (!e.last || r.last > e.last) e.last = r.last;
    }
    for (const [day, d] of Object.entries(r.daily || {})) {
      const a = (act.daily[day] ||= { main: 0, sub: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, turns: 0, sessions: 0, compactions: 0 });
      const total = d.input + d.cacheRead + d.cacheWrite + d.output;
      a[isMain ? 'main' : 'sub'] += total;
      for (const k of ['input', 'cacheRead', 'cacheWrite', 'output', 'turns']) a[k] += d[k];
    }
    if (isMain) {
      const session = path.basename(file, '.jsonl');
      const day = r.first && localDay(r.first);
      if (day) (act.daily[day] ||= { main: 0, sub: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, turns: 0, sessions: 0, compactions: 0 }).sessions++;
      for (const c of r.compactions || []) {
        act.compactions.push({ ...c, session });
        const cd = c.at && localDay(c.at);
        if (cd && act.daily[cd]) act.daily[cd].compactions++;
      }
      for (const pr of r.prompts || []) act.prompts.push({ ...pr, session });
    }
    if (r.cwd) p.cwds[r.cwd] = (p.cwds[r.cwd] || 0) + 1;
    if (r.last && (!p.last || r.last > p.last)) p.last = r.last;
    for (const [k, u] of Object.entries(r.uses)) {
      const e = (total[k] ||= { name: u.name, kind: u.kind, count: 0, last: null, first: null, projects: {} });
      e.count += u.count;
      if (u.last && (!e.last || u.last > e.last)) e.last = u.last;
      if (u.first && (!e.first || u.first < e.first)) e.first = u.first;
      for (const [p, n] of Object.entries(u.projects)) e.projects[p] = (e.projects[p] || 0) + n;
    }
  }
  for (const p of Object.values(projects)) {
    const cwds = Object.entries(p.cwds).sort((a, b) => b[1] - a[1]).map(([c]) => c);
    p.dir = cwds.find((c) => projectSlug(c) === p.slug) || cwds[0] || null;
    delete p.cwds;
  }
  return { uses: total, since, transcripts: files.length, projects: Object.values(projects).filter((p) => p.dir) };
}

// discover() の項目に使用状況を付与する。"plugin:skill" と "skill" の両方の呼ばれ方を許容する
export function attachUsage(items, usage, projectDir) {
  const index = {};
  for (const u of Object.values(usage.uses)) {
    for (const key of new Set([u.name, u.name.split(':').pop()])) (index[key] ||= []).push(u);
  }
  for (const it of items) {
    if (it.group !== 'skills') continue;
    const names = new Set([it.name, it.shortName]);
    const hits = new Set();
    for (const n of names) for (const u of index[n] || []) hits.add(u);
    // 同名の別スキルを拾わないよう、プレフィックス付きで呼ばれた記録はプレフィックスが一致するものだけ数える
    const relevant = [...hits].filter((u) => !u.name.includes(':') || u.name === it.name);
    let count = 0;
    let here = 0;
    let last = null;
    for (const u of relevant) {
      count += u.count;
      here += u.projects[projectDir] || 0;
      if (u.last && (!last || u.last > last)) last = u.last;
    }
    it.usage = { count, here, last };
  }
}

// プロジェクト一覧。worktree（.claude/worktrees 配下）と消えたディレクトリは all=true のときだけ含める
export async function listProjects(usage, { all = false } = {}) {
  const out = [];
  for (const p of usage.projects) {
    let alive = true;
    try {
      await fs.access(p.dir);
    } catch {
      alive = false;
    }
    const worktree = /[\\/]\.claude[\\/]worktrees[\\/]/.test(p.dir);
    if (!all && (!alive || worktree)) continue;
    out.push({ ...p, display: tildify(p.dir), exists: alive, worktree });
  }
  return out.sort((a, b) => (b.last || '').localeCompare(a.last || ''));
}
