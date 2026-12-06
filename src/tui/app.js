// kerf の TUI 本体。今いるリポジトリについて、起動時に読み込まれるものを見て、その場で削る
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Fragment, useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useApp, useInput, useWindowSize, useAnimation } from 'ink';
import { html, Box, Text, theme, catColor, fmt, compact, rate, day, fmtMs, Bar, StackBar, Spinner, Hint, hintWidth, Panel, Cell, Row, windowed, ScrollInfo } from './ui.js';
import { scanProject } from '../scan.js';
import { scanUsage } from '../usage.js';
import { scanAgentRuns, agentReport } from '../agents.js';
import { diagnoseAgents } from '../tuning.js';
import { buildTodos, sortTodos, readIgnored, toggleIgnored, reasonValue, todoVars } from '../todo.js';
import { plan, planBatch, apply, restore, readHistory } from '../actions.js';
import { buildFixes } from '../autofix.js';
import { aiCapable, claudeAvailable, buildRequest, runClaude, toOps, startupDelta } from '../ai.js';
import { CATEGORIES, splitSections } from '../analyze.js';
import { readText } from '../fsutil.js';
import { tildify } from '../paths.js';

const TABS = ['overview', 'memory', 'skills', 'duplicates', 'agents', 'usage', 'history'];
const WINDOW = 200_000;
const SKILL_FILTERS = ['all', 'unused', 'deletable'];
// 記録に isBuiltIn が無い古いセッション向けに、Claude Code 組み込みのエージェント名で補う
const BUILT_IN_AGENTS = new Set(['general-purpose', 'Explore', 'Plan', 'fork', 'statusline-setup', 'claude-code-guide', 'web-fetch', 'output-style-setup']);
const shortPath = (p) => p.replace(/^.*\/projects\/[^/]+\//, '…/');
const clip = (s, n) => (s && s.length > n ? `${s.slice(0, n).trimEnd()}…` : s);
const LEVEL_COLOR = { cut: theme.red, fix: theme.yellow, tune: theme.blue, warn: theme.yellow, ok: theme.green, few: theme.dim };
const actionLabel = (a) =>
  !a ? null : a.op?.type === 'trash' ? 'keys.trash' : a.op?.type === 'togglePlugin' ? 'keys.disablePlugin' : a.write ? (a.write.create ? 'keys.createCommand' : 'keys.append') : 'keys.edit';

export function App({ project, t, exact: exactInit = false, model, days = 30, exactAvailable, autofix = false, config = {} }) {
  const thresholds = config.thresholds || {};
  const { exit, suspendTerminal } = useApp();
  const { columns, rows } = useWindowSize();

  const [data, setData] = useState(null);
  const [progress, setProgress] = useState(null);
  const [exact, setExact] = useState(exactInit);
  const [tab, setTab] = useState('overview');
  const [cursor, setCursor] = useState({});
  const [overlay, setOverlay] = useState(null);
  const [toast, setToast] = useState(null);
  const [skillFilter, setSkillFilter] = useState('all');
  const [query, setQuery] = useState('');
  const [typing, setTyping] = useState(false);
  const [dupChecks, setDupChecks] = useState(new Map());
  const [agentScope, setAgentScope] = useState('project');
  const [busy, setBusy] = useState(false);
  const [ignored, setIgnored] = useState(new Set());
  const [pendingJump, setPendingJump] = useState(null);
  const usageRef = useRef(null);
  const runsRef = useRef(null);

  const say = useCallback((text, kind = 'ok') => {
    setToast({ text, kind });
    setTimeout(() => setToast((cur) => (cur?.text === text ? null : cur)), kind === 'error' ? 6000 : 3500);
  }, []);
  const sayError = useCallback(
    (e) => {
      const key = `error.${e.code || e.message}`;
      const msg = t(key, { detail: e.detail ?? '' });
      say(msg === key ? t('error.generic', { detail: e.detail || e.message }) : msg, 'error');
    },
    [t, say],
  );

  // ---- データ読み込み ----
  const load = useCallback(
    async ({ refresh = false, exactCount = exact } = {}) => {
      setBusy(true);
      try {
        if (refresh || !usageRef.current) usageRef.current = await scanUsage({ onProgress: (done, total) => setProgress({ done, total }) });
        setProgress(null);
        const scan = await scanProject(project, { exact: exactCount, model, usage: usageRef.current, days, thresholds });
        if (refresh || !runsRef.current) runsRef.current = await scanAgentRuns();
        const history = await readHistory();
        setIgnored(await readIgnored(project));
        setData({ scan, history });
        setDupChecks(defaultDupChecks(scan));
        return scan;
      } catch (e) {
        if (exactCount) {
          setExact(false);
          sayError(e);
          return load({ exactCount: false });
        }
        sayError(e);
      } finally {
        setBusy(false);
      }
    },
    [project, model, days, exact, sayError],
  );

  useEffect(() => {
    load();
  }, []);

  // ---- 変更: プレビュー → 確認 → 書き込み ----
  const review = useCallback(
    async (op) => {
      try {
        const p = await plan(data.scan, op);
        setOverlay({ kind: 'diff', plan: p, scroll: 0 });
      } catch (e) {
        sayError(e);
      }
    },
    [data, sayError],
  );

  const write = useCallback(async () => {
    const p = overlay?.plan;
    if (!p) return;
    try {
      const entry = await apply(p, { project });
      setOverlay(null);
      if (overlay.autofix) {
        // 自動修正は、適用後に数え直して前後を比べる画面を出す
        const before = data.scan;
        const after = await load();
        if (after) setOverlay({ kind: 'result', before, after, applied: overlay.autofix, historyId: entry.id });
        return;
      }
      const saved = p.changes.reduce((a, c) => a + c.tokensBefore - c.tokensAfter, 0) + p.trash.reduce((a, x) => a + (x.tokens || 0), 0);
      say(saved > 0 ? `${t('diff.applied')}  −${fmt(saved)} ${t('common.tokens')}` : t('diff.applied'));
      await load();
    } catch (e) {
      sayError(e);
    }
  }, [overlay, data, project, load, say, sayError, t]);

  // $EDITOR で一時ファイルを開き、閉じたあとの内容を返す（起動できなければ null）
  const openEditor = useCallback(
    async (initial, name) => {
      const tmp = path.join(os.tmpdir(), `kerf-${process.pid}-${name}`);
      await fs.writeFile(tmp, initial);
      // kerf だけ別のエディタにしたいときは KERF_EDITOR か .kerfconfig の editor。なければふだんの VISUAL / EDITOR
      const [cmd, ...args] = (process.env.KERF_EDITOR || config.editor || process.env.VISUAL || process.env.EDITOR || 'vi').split(/\s+/).filter(Boolean);
      let failed = null;
      await suspendTerminal(async () => {
        const r = spawnSync(cmd, [...args, tmp], { stdio: 'inherit' });
        if (r.error) failed = r.error;
      });
      const next = (await readText(tmp)) ?? initial;
      await fs.rm(tmp, { force: true });
      if (failed) {
        say(t('edit.failed', { cmd }), 'error');
        return null;
      }
      return next;
    },
    [suspendTerminal, say, t],
  );

  // 既存のファイルを編集し、閉じたら差分の確認へ進む
  const edit = useCallback(
    async (it) => {
      if (it.readOnly) return say(t('error.E_READ_ONLY', { detail: it.display }), 'error');
      const original = (await readText(it.path)) ?? '';
      const next = await openEditor(original, `${it.id}-${path.basename(it.path)}`);
      if (next == null) return;
      if (next === original) return say(t('edit.unchanged'));
      review({ type: 'edit', id: it.id, content: next });
    },
    [openEditor, review, say, t],
  );

  // 追記や新規作成。下書きを入れた状態でエディタを開き、言い回しを直してから確認へ進む
  const draft = useCallback(
    async (w) => {
      const original = (await readText(w.path)) ?? '';
      if (w.create && original) return say(t('error.E_EXISTS', { detail: tildify(w.path) }), 'error');
      const initial = w.create ? w.content : `${original}${original && !original.endsWith('\n') ? '\n' : ''}${w.append}\n`;
      const next = await openEditor(initial, path.basename(w.path));
      if (next == null) return;
      if (next === original) return say(t('edit.unchanged'));
      review({ type: 'write', path: w.path, content: next, create: Boolean(w.create) });
    },
    [openEditor, review, say, t],
  );

  const view = useCallback(async (it) => {
    const text = (await readText(it.path)) ?? '';
    setOverlay({ kind: 'view', item: it, lines: text.split('\n'), scroll: 0 });
  }, []);

  // ---- 表示用のデータ ----
  const scan = data?.scan;
  const report = useMemo(() => (runsRef.current ? agentReport(runsRef.current, agentScope === 'all' ? null : project, { recent: Infinity }) : null), [data, agentScope, project]);
  const diagnoses = useMemo(() => (scan && runsRef.current ? diagnoseAgents({ runs: runsRef.current, items: scan.items, projectDir: project, days, thresholds }) : []), [data, project, days]);
  const todos = useMemo(() => (scan ? sortTodos(buildTodos({ scan, diagnoses }), ignored) : []), [scan, diagnoses, ignored]);
  const lists = useMemo(
    () => (scan ? buildLists({ scan, history: data.history, report, diagnoses, todos, ignored, skillFilter, query }) : null),
    [scan, data, report, diagnoses, todos, ignored, skillFilter, query],
  );
  const list = lists?.[tab] || [];
  const cur = Math.max(0, Math.min(list.length - 1, cursor[tab] ?? 0));
  const item = list[cur];
  const moveTo = (i) => setCursor((c) => ({ ...c, [tab]: Math.max(0, Math.min(list.length - 1, i)) }));
  const byId = useMemo(() => Object.fromEntries((scan?.items || []).map((i) => [i.id, i])), [scan]);

  // TODO から対象のタブ・行へ移動する。一覧が組み直されてから行を探す
  const jump = (target) => {
    if (target.tab === 'skills') {
      setSkillFilter('all');
      setQuery('');
    }
    if (target.tab === 'agents') setAgentScope('project');
    setTab(target.tab);
    setPendingJump(target);
  };
  useEffect(() => {
    if (!pendingJump || !lists) return;
    const l = lists[pendingJump.tab] || [];
    const i = pendingJump.key == null ? 0 : l.findIndex((r) => rowKey(pendingJump.tab, r) === pendingJump.key);
    setCursor((c) => ({ ...c, [pendingJump.tab]: Math.max(0, i) }));
    setPendingJump(null);
  }, [lists, pendingJump]);

  // ---- AI の修正案 ----
  // 選んだ改善候補について claude -p で修正案を作り、ほかの変更（extraOps）とまとめて差分の確認へ進む
  const aiAbort = useRef(null);
  async function runAi(targets, { extraOps = [], extraSaved = 0, autofix: chosen = null, back = null } = {}) {
    if (!claudeAvailable()) return sayError({ code: 'AI_UNAVAILABLE' });
    const ctrl = new AbortController();
    aiAbort.current = ctrl;
    const jobs = targets.map((td) => ({ id: td.id, label: t(`todo.${td.kind}.title`, todoVars(td)), status: 'running' }));
    const started = Date.now();
    const show = () => setOverlay({ kind: 'generating', jobs: jobs.map((j) => ({ ...j })), started, back });
    show();
    const lang = t('cli.langCode');
    const results = [];
    // 同時に動かすのは3件まで
    let next = 0;
    const worker = async () => {
      while (next < targets.length && !ctrl.signal.aborted) {
        const i = next++;
        try {
          const req = buildRequest(scan, targets[i], { lang, runs: runsRef.current || [] });
          const res = await runClaude(req.prompt, { signal: ctrl.signal, model: config.ai?.model || undefined });
          const out = toOps(scan, req, res.text);
          results.push({ ...out, req });
          jobs[i].status = 'done';
        } catch (e) {
          jobs[i].status = 'error';
          jobs[i].error = e;
        }
        if (!ctrl.signal.aborted) show();
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, targets.length) }, worker));
    aiAbort.current = null;
    if (ctrl.signal.aborted) return;
    const failed = jobs.filter((j) => j.status === 'error');
    if (!results.length && !extraOps.length) {
      setOverlay(back);
      return sayError(failed[0]?.error || { code: 'AI_FAILED' });
    }
    if (failed.length) say(t('ai.partial', { n: failed.length }), 'error');
    try {
      const aiOps = results.flatMap((r) => r.ops);
      const p = await planBatch(scan, [...extraOps, ...aiOps]);
      // 起動時コンテキストへの影響。paths: 付きのルールや docs への移動は起動時には読まれない
      p.saved = extraSaved + results.reduce((a, r) => a + r.ops.reduce((b, op) => b + startupDelta(op, op.create ? '' : r.req.original), 0), 0);
      p.notes = results.flatMap((r) => r.summary.split('\n').map((l) => l.replace(/^[-・*]\s*/, '').trim()).filter(Boolean));
      setOverlay({ kind: 'diff', plan: p, scroll: 0, autofix: chosen, back });
    } catch (e) {
      setOverlay(back);
      sayError(e);
    }
  }

  // kerf --autofix で起動したら、最初の読み込みのあとに自動修正の画面を開く
  const autofixOpened = useRef(false);
  useEffect(() => {
    if (!autofix || autofixOpened.current || !scan || overlay) return;
    autofixOpened.current = true;
    openAutofix();
  }, [scan]);

  function openAutofix() {
    // 判断が要るものは AI の修正案として並べる（時間と使用量がかかるので最初は選ばない）
    const aiFixes = todos
      .filter((td) => !ignored.has(td.id) && aiCapable(td, scan))
      .map((td) => ({ id: `ai:${td.id}`, kind: td.kind, vars: td.vars, reasons: td.reasons, fix: AI_FIX[td.kind] || 'aiAgent', tokens: null, on: false, ai: td }));
    const fixes = [...buildFixes(scan, todos, ignored), ...aiFixes];
    if (!fixes.length) return say(t('autofix.none'));
    setOverlay({ kind: 'autofix', fixes, cur: 0 });
  }

  async function reviewAutofix(o) {
    const chosen = o.fixes.filter((f) => f.on);
    if (!chosen.length) return say(t('autofix.nothingSelected'), 'error');
    const ai = chosen.filter((f) => f.ai);
    if (ai.length) {
      // CLAUDE.md の整理には古い記述の修正も含まれるので、同じファイルの古い記述の修正は外す
      const slim = new Set(ai.filter((f) => f.kind === 'large').map((f) => f.ai.target.key));
      const targets = ai.filter((f) => !(f.kind === 'stale' && slim.has(f.ai.target.key))).map((f) => f.ai);
      const plain = chosen.filter((f) => !f.ai);
      return runAi(targets, { extraOps: plain.flatMap((f) => f.ops), extraSaved: plain.reduce((a, f) => a + f.tokens, 0), autofix: chosen, back: o });
    }
    try {
      const p = await planBatch(scan, chosen.flatMap((f) => f.ops));
      setOverlay({ kind: 'diff', plan: p, scroll: 0, autofix: chosen, back: o });
    } catch (e) {
      sayError(e);
    }
  }

  const runAction = (a) => {
    if (a.op) return review(a.op);
    if (a.write) return draft(a.write);
    if (a.item && byId[a.item]) return edit(byId[a.item]);
  };

  // ---- キー入力 ----
  useInput((input, key) => {
    if (typing) {
      if (key.return || key.escape) return setTyping(false);
      if (key.backspace || key.delete) return setQuery((q) => q.slice(0, -1));
      if (input && !key.ctrl && !key.meta) {
        setQuery((q) => q + input);
        setCursor((c) => ({ ...c, skills: 0 }));
      }
      return;
    }
    if (overlay) return overlayKey(input, key);
    if (input === 'q' || (key.ctrl && input === 'c')) return exit();
    if (!scan) return;
    const page = Math.max(1, rows - 10);
    if (key.downArrow || input === 'j') return moveTo(cur + 1);
    if (key.upArrow || input === 'k') return moveTo(cur - 1);
    if (key.pageDown) return moveTo(cur + page);
    if (key.pageUp) return moveTo(cur - page);
    if (input === 'g') return moveTo(0);
    if (input === 'G') return moveTo(list.length - 1);
    if (key.rightArrow || (key.tab && !key.shift) || input === 'l') return setTab(TABS[(TABS.indexOf(tab) + 1) % TABS.length]);
    if (key.leftArrow || (key.tab && key.shift) || input === 'h') return setTab(TABS[(TABS.indexOf(tab) + TABS.length - 1) % TABS.length]);
    if (input >= '1' && input <= String(TABS.length)) return setTab(TABS[Number(input) - 1]);
    if (input === '?') return setOverlay({ kind: 'help', scroll: 0 });
    if (input === 'r') return load({ refresh: true }).then(() => say(t('toast.rescanned')));
    if (input === 't') {
      if (!exactAvailable) return say(t('header.exactUnavailable'), 'error');
      setExact(!exact);
      return load({ exactCount: !exact });
    }
    tabKey(input, key);
  });

  function tabKey(input, key) {
    const it = item?.item;
    switch (tab) {
      case 'overview': {
        const td = item?.todo;
        if (!td) break;
        if (key.return) return td.target ? jump(td.target) : td.action && runAction(td.action);
        if (td.action && input === td.action.key) return runAction(td.action);
        if (input === 'F') return openAutofix();
        if (input === 'i' && aiCapable(td, scan)) return runAi([td]);
        if (input === 'x')
          return toggleIgnored(project, td.id).then((set) => {
            setIgnored(set);
            say(set.has(td.id) ? t('todo.ignored') : t('todo.unignored'));
          });
        break;
      }
      case 'memory':
        if ((key.return || input === 'v') && it) return view(it);
        if (input === 'e' && it) return edit(it);
        if (input === 'd' && it) return it.readOnly ? say(t('error.E_READ_ONLY', { detail: it.display }), 'error') : review({ type: 'trash', id: it.id });
        break;
      case 'skills':
        if (input === '/') return setTyping(true);
        if (input === 'f') {
          setSkillFilter(SKILL_FILTERS[(SKILL_FILTERS.indexOf(skillFilter) + 1) % SKILL_FILTERS.length]);
          return setCursor((c) => ({ ...c, skills: 0 }));
        }
        if (key.escape && query) return setQuery('');
        if (!it) break;
        if (key.return || input === 'v') return view(it);
        if (input === 'e') return edit(it);
        if (input === 'x') return it.readOnly ? say(readOnlyReason(it, t), 'error') : review({ type: 'toggleInvocation', id: it.id, disabled: it.load !== 'off' });
        if (input === 'd') return it.readOnly ? say(readOnlyReason(it, t), 'error') : review({ type: 'trash', id: it.id });
        if (input === 'p') {
          if (!it.plugin) return say(t('skills.noPlugin'), 'error');
          const pl = scan.plugins.find((p) => p.id === it.plugin);
          return review({ type: 'togglePlugin', plugin: it.plugin, enabled: !pl?.enabled });
        }
        break;
      case 'duplicates':
        if (input === ' ' && item && !item.ro) {
          const next = new Map(dupChecks);
          next.set(item.key, !next.get(item.key));
          return setDupChecks(next);
        }
        if (key.return) {
          const removals = [...dupChecks.entries()].filter(([, v]) => v).map(([k]) => ({ id: k.split(':')[0], line: Number(k.split(':')[1]) }));
          return removals.length ? review({ type: 'removeDuplicates', removals }) : say(t('dup.nothingSelected'), 'error');
        }
        break;
      case 'agents': {
        if (input === 'a') {
          setAgentScope((s) => (s === 'all' ? 'project' : 'all'));
          return setCursor((c) => ({ ...c, agents: 0 }));
        }
        const def = item?.diag?.def;
        if (!def) break;
        if (key.return || input === 'v') return view(def);
        if (input === 'e') return edit(def);
        if (input === 'd') return def.readOnly ? say(readOnlyReason(def, t), 'error') : review({ type: 'trash', id: def.id });
        break;
      }
      case 'history':
        if (input === 'u' && item) {
          if (item.h.restoredAt || item.h.op === 'restore') return say(t('error.E_ALREADY_RESTORED'), 'error');
          return setOverlay({ kind: 'confirm', text: t('history.confirmUndo', { op: item.h.op, when: item.h.ts.slice(0, 16).replace('T', ' ') }), onYes: () => undo(item.h.id) });
        }
        break;
    }
  }

  async function undo(id) {
    setOverlay(null);
    try {
      await restore(id);
      say(t('history.restored'));
      await load();
    } catch (e) {
      sayError(e);
    }
  }

  function overlayKey(input, key) {
    const o = overlay;
    if (o.kind === 'generating') {
      if (key.escape || input === 'q') {
        aiAbort.current?.abort();
        setOverlay(o.back || null);
        say(t('error.AI_CANCELLED'));
      }
      return;
    }
    if (o.kind === 'autofix') {
      const n = o.fixes.length;
      if (key.downArrow || input === 'j') return setOverlay({ ...o, cur: Math.min(n - 1, o.cur + 1) });
      if (key.upArrow || input === 'k') return setOverlay({ ...o, cur: Math.max(0, o.cur - 1) });
      if (input === ' ') return setOverlay({ ...o, fixes: o.fixes.map((f, i) => (i === o.cur ? { ...f, on: !f.on } : f)) });
      if (input === 'a') {
        const all = o.fixes.every((f) => f.on);
        return setOverlay({ ...o, fixes: o.fixes.map((f) => ({ ...f, on: !all })) });
      }
      if (key.return) return reviewAutofix(o);
      if (key.escape || input === 'q') return setOverlay(null);
      return;
    }
    if (o.kind === 'result') {
      if (input === 'u') return setOverlay({ kind: 'confirm', text: t('autofix.confirmUndo'), onYes: () => undo(o.historyId) });
      if (key.return || key.escape || input === 'q') return setOverlay(null);
      return;
    }
    const total = o.kind === 'diff' ? diffLines(o.plan, t).length : o.kind === 'view' ? o.lines.length : 999;
    const scroll = (d) => setOverlay({ ...o, scroll: Math.max(0, Math.min(Math.max(0, total - 3), o.scroll + d)) });
    if (key.downArrow || input === 'j') return scroll(1);
    if (key.upArrow || input === 'k') return scroll(-1);
    if (key.pageDown || input === ' ') return scroll(rows - 8);
    if (key.pageUp) return scroll(-(rows - 8));
    if (o.kind === 'diff') {
      if (input === 'y' || key.return) return write();
      if (input === 'n' || key.escape || input === 'q') return setOverlay(o.back || null);
    } else if (o.kind === 'confirm') {
      if (input === 'y' || key.return) return o.onYes();
      if (input === 'n' || key.escape || input === 'q') return setOverlay(null);
    } else if (o.kind === 'view') {
      if (input === 'e') {
        setOverlay(null);
        return edit(o.item);
      }
      if (key.escape || input === 'q' || key.return) return setOverlay(null);
    } else if (key.escape || input === 'q' || input === '?') return setOverlay(null);
  }

  // ---- 描画 ----
  const bodyH = Math.max(8, rows - 4);
  const wide = columns >= 112;
  // 詳細欄の置き場所。広ければ右、狭くても高さがあれば下に置く
  const detailAt = wide ? 'side' : rows >= 24 ? 'below' : null;
  const counts = scan ? { overview: todos.filter((x) => !ignored.has(x.id)).length, skills: scan.unused.length, duplicates: scan.duplicates.length } : {};

  let body;
  if (!scan) body = html`<${Loading} t=${t} progress=${progress} height=${bodyH} />`;
  else if (overlay?.kind === 'generating') body = html`<${GeneratingScreen} o=${overlay} t=${t} height=${bodyH} />`;
  else if (overlay?.kind === 'autofix') body = html`<${AutofixScreen} o=${overlay} scan=${scan} t=${t} height=${bodyH} width=${columns} />`;
  else if (overlay?.kind === 'result') body = html`<${ResultScreen} o=${overlay} todos=${todos} ignored=${ignored} t=${t} height=${bodyH} width=${columns} />`;
  else if (overlay) body = html`<${Overlay} o=${overlay} t=${t} height=${bodyH} width=${columns} />`;
  else if (tab === 'overview') body = html`<${Overview} scan=${scan} list=${list} cur=${cur} t=${t} height=${bodyH} width=${columns} wide=${wide} detailAt=${detailAt} byId=${byId} />`;
  else
    body = html`<${ListScreen}
      tab=${tab} list=${list} cur=${cur} t=${t} height=${bodyH} width=${columns} wide=${wide} detailAt=${detailAt}
      scan=${scan} report=${report} skillFilter=${skillFilter} query=${query} typing=${typing} dupChecks=${dupChecks} agentScope=${agentScope}
    />`;

  return html`<${Box} flexDirection="column" width=${columns} height=${rows}>
    <${Header} project=${project} scan=${scan} exact=${exact} busy=${busy} t=${t} />
    <${Tabs} tab=${tab} counts=${counts} t=${t} />
    ${body}
    <${Footer} t=${t} tab=${tab} overlay=${overlay} toast=${toast} typing=${typing} item=${item} width=${columns} aiOk=${Boolean(item?.todo && scan && aiCapable(item.todo, scan))} />
  </${Box}>`;
}

const localDayOf = (ts) => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const weekday = (day, t) => t(`usage.wd${new Date(`${day}T00:00:00`).getDay()}`);

function readOnlyReason(it, t) {
  if (it.scope === 'plugin') return t('skills.pluginManaged', { plugin: it.plugin });
  if (it.scope === 'claude.ai') return t('skills.syncedManaged');
  return t('error.E_READ_ONLY', { detail: it.display });
}

function defaultDupChecks(scan) {
  const m = new Map();
  const ro = new Set(scan.items.filter((i) => i.readOnly).map((i) => i.id));
  // 既定では最初の出現を残し、書き込める行だけ選ぶ
  for (const g of scan.duplicates) g.occurrences.forEach((o, i) => i > 0 && !ro.has(o.itemId) && m.set(`${o.itemId}:${o.line}`, true));
  return m;
}

// 各タブの一覧（カーソルが動く対象）
function rowKey(tab, r) {
  if (tab === 'agents') return r.g.agentType;
  if (tab === 'memory' || tab === 'skills') return r.item.id;
  return null;
}

const emptyStats = (agentType) => ({ agentType, runs: 0, models: {}, topTools: [] });

function buildLists({ scan, history, report, diagnoses, todos, ignored, skillFilter, query }) {
  const memory = scan.items.filter((i) => i.group === 'memory');
  const children = new Map();
  for (const i of memory) if (i.parentId) (children.get(i.parentId) || children.set(i.parentId, []).get(i.parentId)).push(i);
  const memRows = [];
  const pushTree = (i, depth) => {
    memRows.push({ item: i, depth });
    for (const c of children.get(i.id) || []) pushTree(c, depth + 1);
  };
  for (const i of memory) if (!i.parentId) pushTree(i, 0);

  const idle = new Set(scan.unused);
  const q = query.toLowerCase();
  let skills = scan.items.filter((i) => i.group === 'skills');
  if (skillFilter === 'unused') skills = skills.filter((i) => idle.has(i.id));
  if (skillFilter === 'deletable') skills = skills.filter((i) => !i.readOnly);
  if (q) skills = skills.filter((i) => `${i.name} ${i.description}`.toLowerCase().includes(q));
  skills.sort((a, b) => b.tokens - a.tokens);

  const ro = new Set(scan.items.filter((i) => i.readOnly).map((i) => i.id));
  const dups = [];
  scan.duplicates.forEach((g, gi) => g.occurrences.forEach((o, oi) => dups.push({ key: `${o.itemId}:${o.line}`, occ: o, group: g, gi, first: oi === 0, ro: ro.has(o.itemId) })));

  return {
    overview: todos.map((todo) => ({ todo, ignored: ignored.has(todo.id) })),
    memory: memRows,
    skills: skills.map((item) => ({ item, idle: idle.has(item.id) })),
    duplicates: dups,
    agents: agentRows(report, diagnoses),
    usage: (scan.activity?.daily || []).map((d) => ({ d })),
    history: history.map((h) => ({ h })),
  };
}

// ---- 枠 ----

function Header({ project, scan, exact, busy, t }) {
  const disp = tildify(project);
  const i = disp.lastIndexOf('/');
  return html`<${Box} paddingX=${1} justifyContent="space-between">
    <${Box}>
      <${Text} backgroundColor=${theme.accent} color="black" bold> kerf </${Text}>
      <${Text} color=${theme.dim}>  ${disp.slice(0, i + 1)}</${Text}><${Text} bold>${disp.slice(i + 1)}</${Text}>
    </${Box}>
    <${Box}>
      ${busy && html`<${Box} marginRight=${1}><${Spinner} /></${Box}>`}
      ${scan &&
      html`<${Text}><${Text} bold>${fmt(scan.summary.startup)}</${Text}><${Text} color=${theme.dim}> ${t('common.tokens')} · ${exact ? t('common.exact') : t('common.estimate')}</${Text}></${Text}>`}
    </${Box}>
  </${Box}>`;
}

function Tabs({ tab, counts, t }) {
  return html`<${Box} paddingX=${1} marginTop=${0}>
    ${TABS.map((x, i) => {
      const on = x === tab;
      const n = counts[x];
      return html`<${Box} key=${x} marginRight=${1}>
        <${Text} backgroundColor=${on ? theme.selBg : undefined} color=${on ? theme.accent : theme.dim} bold=${on}> ${i + 1} ${t(`nav.${x}`)}${n ? html`<${Text} color=${theme.yellow}> ${n}</${Text}>` : ''} </${Text}>
      </${Box}>`;
    })}
  </${Box}>`;
}

function Footer({ t, tab, overlay, toast, typing, item, width, aiOk }) {
  if (toast)
    return html`<${Box} paddingX=${1}><${Text} color=${toast.kind === 'error' ? theme.red : theme.green}>${toast.kind === 'error' ? '✗' : '✓'} ${toast.text}</${Text}></${Box}>`;
  let hints;
  if (typing) hints = [['enter', 'keys.done'], ['esc', 'keys.done']];
  else if (overlay?.kind === 'generating') hints = [['esc', 'keys.cancel']];
  else if (overlay?.kind === 'autofix') hints = [['↑↓', 'keys.move'], ['space', 'keys.toggle'], ['a', 'keys.all'], ['enter', 'keys.review'], ['esc', 'keys.cancel']];
  else if (overlay?.kind === 'result') hints = [['enter', 'keys.close'], ['u', 'keys.undoAll']];
  else if (overlay?.kind === 'diff') hints = [['y', 'keys.write'], ['n', overlay.back ? 'keys.back' : 'keys.cancel'], ['↑↓', 'keys.scroll']];
  else if (overlay?.kind === 'confirm') hints = [['y', 'keys.yes'], ['n', 'keys.cancel']];
  else if (overlay?.kind === 'view') hints = [['e', 'keys.edit'], ['↑↓', 'keys.scroll'], ['esc', 'keys.close']];
  else if (overlay) hints = [['esc', 'keys.close']];
  else {
    const it = item?.item;
    const td = item?.todo;
    const per = {
      overview: td
        ? [...(td.target ? [['enter', 'keys.go']] : []), ...(aiOk ? [['i', 'keys.ai']] : []), ...(td.action ? [[td.action.key, actionLabel(td.action)]] : []), ['x', item.ignored ? 'keys.unignore' : 'keys.ignore'], ['F', 'keys.autofix']]
        : [],
      memory: [['enter', 'keys.view'], ['e', 'keys.edit'], ['d', 'keys.trash']],
      skills: it?.readOnly
        ? [['enter', 'keys.view'], ...(it?.plugin ? [['p', 'keys.plugin']] : []), ['f', 'keys.filter'], ['/', 'keys.search']]
        : [['enter', 'keys.view'], ['e', 'keys.edit'], ['x', it?.load === 'off' ? 'keys.unhide' : 'keys.hide'], ['d', 'keys.trash'], ['f', 'keys.filter'], ['/', 'keys.search']],
      duplicates: [['space', 'keys.toggle'], ['enter', 'keys.review']],
      agents: item?.diag?.def && !item.diag.def.readOnly ? [['enter', 'keys.view'], ['e', 'keys.edit'], ['d', 'keys.trash'], ['a', 'keys.scope']] : [['a', 'keys.scope']],
      usage: [],
      history: [['u', 'keys.undo']],
    }[tab];
    // 幅に収まらないときは、画面ごとのキーを後ろから省く（? と q は残す）
    const fixed = [['?', 'keys.help'], ['q', 'keys.quit']];
    const head = [['↑↓', 'keys.move'], ...per, ['←→', 'keys.tabs']];
    const room = width - 2 - fixed.reduce((a, [k, l]) => a + hintWidth(k, t(l)), 0);
    let used = 0;
    const shown = [];
    for (const h of head) {
      used += hintWidth(h[0], t(h[1]));
      if (used > room) break;
      shown.push(h);
    }
    hints = [...shown, ...fixed];
  }
  return html`<${Box} paddingX=${1}>${hints.map(([k, l]) => html`<${Hint} key=${k + l} k=${k} label=${t(l)} />`)}</${Box}>`;
}

function Loading({ t, progress, height }) {
  return html`<${Box} height=${height} flexDirection="column" alignItems="center" justifyContent="center">
    <${Box}><${Spinner} /><${Text}> ${t('common.loading')}</${Text}></${Box}>
    ${progress &&
    html`<${Box} marginTop=${1}><${Bar} value=${progress.done} max=${progress.total} width=${30} /><${Text} color=${theme.dim}> ${progress.done}/${progress.total} ${t('loading.transcripts')}</${Text}></${Box}>`}
  </${Box}>`;
}

// ---- 概要 ----

function agentRows(report, diagnoses) {
  const diag = Object.fromEntries(diagnoses.map((d) => [d.agentType, d]));
  const rows = (report?.byType || []).map((g) => ({ g, diag: diag[g.agentType] }));
  const seen = new Set(rows.map((r) => r.g.agentType));
  // 定義はあるのに実行記録がないもの（削除候補）も並べる
  for (const d of diagnoses) if (d.def && !seen.has(d.agentType)) rows.push({ g: emptyStats(d.agentType), diag: d });
  return rows;
}


// 狭い画面で詳細を一覧の下に置くときの高さ
const belowHeight = (height) => Math.max(8, Math.floor(height * 0.45));

function Overview({ scan, list, cur, t, height, width, wide, detailAt, byId }) {
  const aiOk = (td) => aiCapable(td, scan);
  const total = scan.summary.startup;
  const segs = CATEGORIES.map((k) => ({ key: k, value: scan.summary.byCategory[k].startup, count: scan.summary.byCategory[k].count, color: catColor[k] })).filter((s) => s.value > 0);
  const active = list.filter((r) => !r.ignored);
  // 「削れる量」は、改善候補のうち「削れる」の項目の合計
  const cutRows = active.filter((r) => r.todo.level === 'cut' && r.todo.tokens);
  const cutN = cutRows.length;
  const cut = Math.min(total, cutRows.reduce((a, r) => a + r.todo.tokens, 0));
  const barW = Math.max(20, width - 6);
  const maxSeg = Math.max(1, ...segs.map((s) => s.value));
  // カテゴリ別の内訳は、幅があれば2列に並べて縦を詰める
  const cols = wide && segs.length > 3 ? 2 : 1;
  const segRows = Math.ceil(segs.length / cols);
  // 詳細を下に置くときは、起動時コンテキストは合計とバーだけにして縦を空ける
  const compactTop = detailAt === 'below';
  const topH = compactTop ? 5 : Math.min(height - 6, segRows + 6);
  const detailW = detailAt === 'side' ? Math.max(44, Math.floor(width * 0.38)) : 0;
  const detailH = detailAt === 'below' ? belowHeight(height - topH) : 0;
  const listH = height - topH - detailH;
  const rowsAvail = Math.max(1, listH - 3);
  const { start, slice } = windowed(list, cur, rowsAvail);
  const sel = list[cur];
  const segW = Math.floor((width - 4) / cols);

  return html`<${Box} flexDirection="column" height=${height}>
    <${Panel} title=${t('summary.startup')} meta=${t('summary.ofWindow', { pct: `${((total / WINDOW) * 100).toFixed(1)}%`, window: '200k' })} height=${topH}>
      <${Box}>
        <${Text} bold color=${theme.accent}>${fmt(total)}</${Text}><${Text} color=${theme.dim}> ${t('common.tokens')}</${Text}>
        ${cut > 0 && html`<${Text}><${Text} color=${theme.red}>   ▚ ${t('summary.cut')} ${fmt(cut)}</${Text}><${Text} color=${theme.dim}>  ${t('summary.cutFrom', { n: cutN })}</${Text}></${Text}>`}
      </${Box}>
      <${StackBar} segments=${segs} total=${total} cut=${cut} width=${barW} />
      ${!compactTop && html`<${Box} marginTop=${1}>
        ${Array.from({ length: cols }, (_, c) => html`<${Box} key=${c} flexDirection="column" width=${segW}>
          ${segs.slice(c * segRows, (c + 1) * segRows).map(
            (s) => html`<${Box} key=${s.key}>
              <${Text} color=${s.color}>■ </${Text}>
              <${Box} width=${14}><${Text} wrap="truncate-end">${t(`cat.${s.key}`)}</${Text}></${Box}>
              <${Box} width=${5}><${Text} color=${theme.dim}>×${s.count}</${Text}></${Box}>
              <${Bar} value=${s.value} max=${maxSeg} width=${Math.max(8, Math.min(36, segW - 34))} color=${s.color} />
              <${Box} width=${9} justifyContent="flex-end"><${Text}>${fmt(s.value)}</${Text}></${Box}>
            </${Box}>`,
          )}
        </${Box}>`)}
      </${Box}>`}
    </${Panel}>
    <${Box} height=${listH}>
      <${Panel} title=${t('todo.title')} meta=${html`<${Text}>${t('todo.count', { n: active.length })}  <${ScrollInfo} start=${start} size=${rowsAvail} total=${list.length} /></${Text}>`} width=${width - detailW} active>
        ${list.length === 0 && html`<${Box} paddingY=${1} paddingLeft=${1}><${Text} color=${theme.green}>✓ ${t('todo.none')}</${Text}></${Box}>`}
        ${slice.map((r, n) => {
          const td = r.todo;
          return html`<${Row} key=${td.id} selected=${start + n === cur}>
            <${Cell} width=${2} color=${r.ignored ? theme.dim : LEVEL_COLOR[td.level]}>${r.ignored ? '○' : '●'}</${Cell}>
            <${Cell} width=${8} color=${r.ignored ? theme.dim : LEVEL_COLOR[td.level]}>${t(`level.${td.level}`)}</${Cell}>
            <${Cell} grow dim=${r.ignored}>${t(`todo.${td.kind}.title`, todoVars(td))}</${Cell}>
            <${Cell} width=${8} align="right" color=${r.ignored || td.size ? theme.dim : td.tokens ? theme.green : theme.dim}>${td.tokens ? `${td.size ? '' : '−'}${fmt(td.tokens)}` : '—'}</${Cell}>
            <${Cell} width=${3} align="right" dim>${td.action ? td.action.key : '↵'}</${Cell}>
          </${Row}>`;
        })}
      </${Panel}>
      ${detailAt === 'side' && html`<${Panel} title=${sel ? t(`level.${sel.todo.level}`) : ''} width=${detailW}>${sel ? todoDetail(sel, t, byId, aiOk(sel.todo)) : null}</${Panel}>`}
    </${Box}>
    ${detailAt === 'below' && html`<${Panel} title=${sel ? t(`level.${sel.todo.level}`) : ''} height=${detailH}>${sel ? todoDetail(sel, t, byId, aiOk(sel.todo)) : null}</${Panel}>`}
  </${Box}>`;
}

function todoDetail(r, t, byId, aiOk) {
  const td = r.todo;
  const v = todoVars(td);
  const target = td.action?.item ? byId[td.action.item] : td.action?.op?.id ? byId[td.action.op.id] : null;
  return html`<${Box} flexDirection="column">
    <${Text} bold wrap="wrap">${t(`todo.${td.kind}.title`, v)}</${Text}>
    ${td.kind === 'large' && target && html`<${Sections} item=${target} t=${t} limit=${8} byWeight />`}
    <${Box} marginTop=${1}><${Text} wrap="wrap" color=${theme.dim}>${t(`todo.${td.kind}.detail`, v)}</${Text}></${Box}>
    <${Box} flexDirection="column" marginTop=${1}>
      ${td.tokens ? html`<${KV} k=${td.size ? t('common.tokens') : t('summary.cut')} v=${`${fmt(td.tokens)} ${t('common.tokens')}`} color=${td.size ? undefined : theme.green} />` : null}
      ${td.vars.names && html`<${KV} k=${t('skills.name')} v=${td.vars.names} />`}
      ${td.reasons?.map((x) => html`<${KV} key=${x.code} k=${t(`reason.${x.code}`)} v=${x.code === 'unused' ? t('common.never') : reasonValue(x.code, x.value)} color=${LEVEL_COLOR[x.level]} />`)}
      ${td.reasons && html`<${KV} k=${t('agents.runs')} v=${fmt(td.vars.runs)} />`}
      ${td.vars.n != null && td.kind.startsWith('habit') && html`<${KV} k=${t('habit.sessions')} v=${fmt(td.vars.n)} />`}
      ${td.action?.write && html`<${KV} k=${t('habit.file')} v=${tildify(td.action.write.path)} />`}
      ${target && html`<${KV} k=${t('memory.path')} v=${tildify(target.path)} />`}
    </${Box}>
    ${td.refs &&
    html`<${Section} title=${t('stale.refs')}>
      ${td.refs.slice(0, 8).map((x) => html`<${Box} key=${x.line + x.ref}><${Box} width=${6} flexShrink=${0}><${Text} color=${theme.dim}>L${x.line}</${Text}></${Box}><${Text} color=${theme.yellow} wrap="truncate-end">${x.ref}</${Text}></${Box}>`)}
    </${Section}>`}
    ${td.examples &&
    html`<${Section} title=${t('habit.examples')}>
      ${td.examples.map((x) => html`<${Text} key=${x} wrap="truncate-end">「${x}」</${Text}>`)}
    </${Section}>`}
    ${r.ignored && html`<${Box} marginTop=${1}><${Text} color=${theme.dim}>○ ${t('todo.ignoredNote')}</${Text}></${Box}>`}
    <${Box} marginTop=${1}>
      ${td.target && html`<${Hint} k="enter" label=${t('keys.go')} />`}
      ${aiOk && html`<${Hint} k="i" label=${t('keys.ai')} />`}
      ${td.action && html`<${Hint} k=${td.action.key} label=${t(actionLabel(td.action))} />`}
      <${Hint} k="x" label=${t(r.ignored ? 'keys.unignore' : 'keys.ignore')} />
    </${Box}>
  </${Box}>`;
}

// ---- 一覧系タブ ----

function ListScreen(props) {
  const { tab, list, cur, t, height, width, detailAt } = props;
  const detailW = detailAt === 'side' ? Math.max(40, Math.floor(width * 0.36)) : 0;
  const detailH = detailAt === 'below' ? belowHeight(height) : 0;
  const listW = width - detailW;
  const listH = height - detailH;
  const spec = SCREENS[tab](props);
  const headerRows = (spec.toolbar ? 1 : 0) + (spec.columns ? 1 : 0);
  const rowsAvail = Math.max(1, listH - 3 - headerRows);
  const { start, slice } = windowed(list, cur, rowsAvail);
  const item = list[cur];
  const detail = (extra) => html`<${Panel} title=${item ? (spec.detailTitle?.(item) ?? '') : ''} ...${extra}>${item ? spec.detail(item) : null}</${Panel}>`;
  return html`<${Box} height=${height} flexDirection=${detailAt === 'below' ? 'column' : 'row'}>
    <${Panel} height=${listH} title=${spec.title} meta=${html`<${Text}>${spec.meta}${list.length > rowsAvail ? html`<${Text}>  </${Text}>` : ''}<${ScrollInfo} start=${start} size=${rowsAvail} total=${list.length} /></${Text}>`} width=${listW} active>
      ${spec.toolbar}
      ${spec.columns && html`<${Box} paddingLeft=${1}>${spec.columns}</${Box}>`}
      ${list.length === 0 && html`<${Box} paddingY=${1} paddingLeft=${1}><${Text} color=${theme.dim}>${spec.empty}</${Text}></${Box}>`}
      ${slice.map((r, n) => html`<${Row} key=${spec.key(r)} selected=${start + n === cur}>${spec.row(r, start + n === cur)}</${Row}>`)}
    </${Panel}>
    ${detailAt === 'side' && detail({ width: detailW })}
    ${detailAt === 'below' && detail({ height: detailH })}
  </${Box}>`;
}

const KV = ({ k, v, color }) => html`<${Box}><${Box} width=${14}><${Text} color=${theme.dim}>${k}</${Text}></${Box}><${Text} color=${color} wrap="truncate-end">${v}</${Text}></${Box}>`;
const Section = ({ title, children }) => html`<${Box} flexDirection="column" marginTop=${1}><${Text} color=${theme.dim} bold>${title}</${Text}>${children}</${Box}>`;
const Head = ({ cols }) =>
  html`<${Box} flexGrow=${1}>${cols.map(([label, w, align, grow], i) => html`<${Cell} key=${i} width=${w || undefined} grow=${grow} align=${align} dim>${label}</${Cell}>`)}</${Box}>`;

const SCREENS = {
  memory: ({ list, t }) => {
    const items = list.map((r) => r.item);
    const startup = items.filter((i) => i.load === 'startup').reduce((a, i) => a + i.tokens, 0);
    const max = Math.max(1, ...items.map((i) => i.tokens));
    return {
      title: t('memory.title'),
      meta: t('memory.count', { n: items.length, tokens: fmt(startup) }),
      empty: t('common.none'),
      columns: html`<${Head} cols=${[[t('memory.file'), 0, 'left', true], [t('memory.kind'), 12], [t('memory.load'), 10], ['', 12], [t('common.tokens'), 7, 'right']]} />`,
      key: (r) => r.item.id,
      row: (r) => {
        const i = r.item;
        const off = i.load === 'off';
        return html`<${Fragment}>
          <${Cell} grow dim=${off}>${r.depth ? `${'  '.repeat(r.depth - 1)}└ ` : ''}${i.scope === 'auto' ? shortPath(i.display) : i.display}</${Cell}>
          <${Cell} width=${12} color=${catColor[i.kind]}>${t(`cat.${i.kind}`)}</${Cell}>
          <${Cell} width=${10} color=${i.load === 'startup' ? theme.accent : theme.dim}>${t(`load.${i.load}`)}</${Cell}>
          <${Box} width=${12} marginRight=${1}><${Bar} value=${i.tokens} max=${max} width=${12} color=${catColor[i.kind]} /></${Box}>
          <${Cell} width=${7} align="right">${fmt(i.tokens)}</${Cell}></${Fragment}>`;
      },
      detailTitle: (r) => r.item.display.split('/').pop(),
      detail: (r) => memoryDetail(r.item, t),
    };
  },

  skills: ({ list, t, scan, skillFilter, query, typing }) => {
    const items = list.map((r) => r.item);
    const startup = items.filter((i) => i.load === 'startup').reduce((a, i) => a + i.tokens, 0);
    const max = Math.max(1, ...items.map((i) => i.tokens));
    const ui = scan.usageInfo;
    return {
      title: t('skills.title'),
      meta: t('skills.count', { n: items.length, tokens: fmt(startup) }),
      empty: query ? t('skills.noMatch', { query }) : t('common.none'),
      toolbar: html`<${Box} paddingLeft=${1}>
        ${SKILL_FILTERS.map(
          (f) => html`<${Box} key=${f} marginRight=${1}><${Text} backgroundColor=${skillFilter === f ? theme.selBg : undefined} color=${skillFilter === f ? theme.accent : theme.dim}> ${t(`skills.filter.${f}`)} </${Text}></${Box}>`,
        )}
        <${Text} color=${theme.dim}>  / </${Text}>
        <${Text} color=${typing ? theme.accent : query ? undefined : theme.dim}>${query || (typing ? '' : t('common.search'))}${typing ? '▏' : ''}</${Text}>
      </${Box}>`,
      columns: html`<${Head} cols=${[[t('skills.name'), 0, 'left', true], [t('memory.kind'), 9], ['', 9], [t('skills.listing'), 7, 'right'], [t('skills.uses'), 6, 'right'], [t('skills.lastUsed'), 10]]} />`,
      key: (r) => r.item.id,
      row: (r) => {
        const i = r.item;
        const u = i.usage || {};
        const off = i.load === 'off';
        return html`<${Fragment}>
          <${Box} flexGrow=${1} flexShrink=${1} flexBasis=${0} marginRight=${1} overflow="hidden">
            <${Text} wrap="truncate-end"><${Text} color=${off ? theme.dim : undefined} strikethrough=${off}>${i.name}</${Text}>${r.idle ? html`<${Text} color=${theme.yellow}> ●</${Text}>` : ''}${i.readOnly ? html`<${Text} color=${theme.dim}> ${i.scope === 'plugin' ? '⧉' : '☁'}</${Text}>` : ''}</${Text}>
          </${Box}>
          <${Cell} width=${9} color=${catColor[i.kind]}>${t(`cat.${i.kind}`)}</${Cell}>
          <${Box} width=${9} marginRight=${1}><${Bar} value=${i.tokens} max=${max} width=${9} color=${catColor[i.kind]} /></${Box}>
          <${Cell} width=${7} align="right" dim=${off}>${fmt(i.tokens)}</${Cell}>
          <${Cell} width=${6} align="right" color=${u.count ? undefined : theme.dim}>${fmt(u.count)}</${Cell}>
          <${Cell} width=${10} dim>${u.last ? day(u.last) : '—'}</${Cell}></${Fragment}>`;
      },
      detailTitle: (r) => r.item.name,
      detail: (r) => skillDetail(r.item, r.idle, t, scan, ui),
    };
  },

  duplicates: ({ list, t, scan, dupChecks }) => {
    const wasted = scan.duplicates.reduce((a, g) => a + g.wasted, 0);
    const n = [...dupChecks.values()].filter(Boolean).length;
    return {
      title: t('dup.title'),
      meta: t('dup.count', { groups: scan.duplicates.length, tokens: fmt(wasted), n }),
      empty: t('dup.none'),
      key: (r) => r.key,
      row: (r) => {
        const on = dupChecks.get(r.key);
        const label = r.group.type === 'exact' ? t('dup.exact') : t('dup.near', { pct: `${Math.round(r.group.similarity * 100)}%` });
        return html`<${Fragment}>
          <${Cell} width=${4} color=${r.ro ? theme.dim : on ? theme.red : theme.dim}>${r.ro ? '[-]' : on ? '[✕]' : '[ ]'}</${Cell}>
          <${Cell} width=${10} color=${r.first ? (r.group.type === 'exact' ? theme.yellow : theme.blue) : theme.border}>${r.first ? label : '│'}</${Cell}>
          <${Cell} grow strike=${on} color=${on ? theme.dim : undefined}>${r.occ.text.trim()}</${Cell}>
          <${Cell} width=${28} dim>${shortPath(r.occ.display).split('/').slice(-2).join('/')}:${r.occ.line}</${Cell}></${Fragment}>`;
      },
      detailTitle: () => t('dup.group'),
      detail: (r) => html`<${Box} flexDirection="column">
        <${KV} k=${t('dup.kind')} v=${r.group.type === 'exact' ? t('dup.exact') : t('dup.near', { pct: `${Math.round(r.group.similarity * 100)}%` })} />
        <${KV} k=${t('dup.wasted')} v=${`~${fmt(r.group.wasted)} ${t('common.tokens')}`} />
        <${Section} title=${t('dup.where')}>
          ${r.group.occurrences.map((o) => {
            const on = dupChecks.get(`${o.itemId}:${o.line}`);
            return html`<${Box} key=${o.itemId + o.line} flexDirection="column" marginTop=${1}>
              <${Text} color=${on ? theme.red : theme.green}>${on ? `✕ ${t('dup.remove')}` : `✓ ${t('dup.keep')}`}<${Text} color=${theme.dim}>  ${shortPath(o.display)}:${o.line}</${Text}></${Text}>
              <${Text} wrap="wrap" color=${on ? theme.dim : undefined}>${o.text.trim()}</${Text}>
            </${Box}>`;
          })}
        </${Section}>
      </${Box}>`,
    };
  },

  agents: ({ list, t, report, agentScope, scan }) => {
    const defs = {};
    for (const i of scan.items) if (i.kind === 'agent') defs[i.shortName] = defs[i.name] = i;
    const maxTok = Math.max(1, ...list.map((r) => r.g.tokensAvg || 0));
    const errColor = (r) => (r != null && r >= 0.05 ? theme.red : r != null && r >= 0.03 ? theme.yellow : undefined);
    return {
      title: t('agents.title'),
      meta: report ? t('agents.count', { runs: fmt(report.total), types: report.byType.length }) : '',
      empty: t('agents.none'),
      toolbar: html`<${Box} paddingLeft=${1}>
        ${['project', 'all'].map(
          (s) => html`<${Box} key=${s} marginRight=${1}><${Text} backgroundColor=${agentScope === s ? theme.selBg : undefined} color=${agentScope === s ? theme.accent : theme.dim}> ${t(`agents.scope.${s}`)} </${Text}></${Box}>`,
        )}
      </${Box}>`,
      columns: html`<${Head} cols=${[[t('agents.type'), 0, 'left', true], [t('agents.runs'), 5, 'right'], [t('agents.time'), 8, 'right'], ['', 10], [t('agents.tokens'), 7, 'right'], [t('agents.rework'), 6, 'right'], [t('agents.toolErrors'), 6, 'right'], [t('agents.verdict'), 9]]} />`,
      key: (r) => r.g.agentType,
      row: (r) => {
        const g = r.g;
        const kind = defs[g.agentType] ? 'custom' : (g.builtIn ?? BUILT_IN_AGENTS.has(g.agentType)) ? 'builtIn' : null;
        return html`<${Fragment}>
          <${Box} flexGrow=${1} flexShrink=${1} flexBasis=${0} marginRight=${1} overflow="hidden"><${Text} wrap="truncate-end">${g.agentType}${kind ? html`<${Text} color=${theme.dim}> ${t(`agents.${kind}`)}</${Text}>` : ''}</${Text}></${Box}>
          <${Cell} width=${5} align="right">${fmt(g.runs)}</${Cell}>
          <${Cell} width=${8} align="right">${fmtMs(g.durationP50)}</${Cell}>
          <${Box} width=${10} marginRight=${1}><${Bar} value=${g.tokensAvg || 0} max=${maxTok} width=${10} color=${theme.green} /></${Box}>
          <${Cell} width=${7} align="right">${compact(g.tokensAvg)}</${Cell}>
          <${Cell} width=${6} align="right" color=${g.reworkRate >= 0.25 ? theme.yellow : undefined}>${rate(g.reworkRate)}</${Cell}>
          <${Cell} width=${6} align="right" color=${errColor(g.toolErrorRate)}>${rate(g.toolErrorRate)}</${Cell}>
          <${Cell} width=${9} color=${LEVEL_COLOR[r.diag?.level] || theme.dim}>${r.diag ? t(`verdict.${r.diag.level}`) : ''}</${Cell}></${Fragment}>`;
      },
      detailTitle: (r) => r.g.agentType,
      detail: (r) => agentDetail(r.g, r.diag, report, defs, t),
    };
  },

  usage: ({ list, t, scan }) => {
    const days = list.map((r) => r.d);
    const sum = (k) => days.reduce((a, d) => a + (d[k] || 0), 0);
    const total = sum('main') + sum('sub');
    const turns = sum('turns');
    const inTotal = sum('input') + sum('cacheRead') + sum('cacheWrite');
    const max = Math.max(1, ...days.map((d) => d.main + d.sub));
    const startup = scan.summary.startup;
    return {
      title: t('usage.title'),
      meta: t('usage.count', { days: days.length, sessions: fmt(sum('sessions')) }),
      empty: t('usage.none'),
      // 起動時コンテキストは毎ターン送られるので、実際の負担は 起動時トークン × ターン数
      toolbar: html`<${Box} paddingLeft=${1} flexDirection="column">
        <${Text}><${Text} bold>${compact(total)}</${Text}><${Text} color=${theme.dim}> ${t('common.tokens')}  </${Text}><${Text} color=${theme.dim}>${t('agents.cache')} </${Text}>${rate(inTotal ? sum('cacheRead') / inTotal : null)}<${Text} color=${theme.dim}>  ${t('usage.compactions')} </${Text}><${Text} color=${sum('compactions') ? theme.yellow : undefined}>${fmt(sum('compactions'))}</${Text}></${Text}>
        <${Text} wrap="truncate-end"><${Text} color=${theme.dim}>${t('usage.startupLoad')} </${Text}><${Text} color=${theme.accent} bold>${compact(startup * turns)}</${Text}><${Text} color=${theme.dim}>  = ${fmt(startup)} × ${fmt(turns)} ${t('usage.turns')}</${Text}></${Text}>
      </${Box}>`,
      columns: html`<${Head} cols=${[[t('usage.day'), 11], [t('usage.sessionsShort'), 6, 'right'], [t('usage.turnsShort'), 6, 'right'], ['', 0, 'left', true], [t('usage.tokensShort'), 7, 'right'], [t('usage.outputShort'), 7, 'right'], [t('usage.compactionsShort'), 6, 'right']]} />`,
      key: (r) => r.d.day,
      row: (r) => {
        const d = r.d;
        const all = d.main + d.sub;
        return html`<${Fragment}>
          <${Cell} width=${11}>${d.day.slice(5)} ${weekday(d.day, t)}</${Cell}>
          <${Cell} width=${6} align="right" dim=${!d.sessions}>${fmt(d.sessions)}</${Cell}>
          <${Cell} width=${6} align="right">${fmt(d.turns)}</${Cell}>
          <${Box} flexGrow=${1} flexBasis=${0} marginRight=${1} overflow="hidden"><${Bar} value=${all} max=${max} width=${30} color=${theme.blue} /></${Box}>
          <${Cell} width=${7} align="right">${compact(all)}</${Cell}>
          <${Cell} width=${7} align="right" dim>${compact(d.output)}</${Cell}>
          <${Cell} width=${6} align="right" color=${d.compactions ? theme.yellow : theme.dim}>${d.compactions || '·'}</${Cell}></${Fragment}>`;
      },
      detailTitle: (r) => r.d.day,
      detail: (r) => {
        const d = r.d;
        const inT = d.input + d.cacheRead + d.cacheWrite;
        const comps = (scan.activity.compactions || []).filter((c) => c.at && localDayOf(c.at) === d.day);
        return html`<${Box} flexDirection="column">
          <${KV} k=${t('usage.sessions')} v=${fmt(d.sessions)} />
          <${KV} k=${t('usage.turns')} v=${fmt(d.turns)} />
          <${KV} k=${t('common.tokens')} v=${fmt(d.main + d.sub)} />
          <${KV} k=${t('usage.main')} v=${fmt(d.main)} />
          <${KV} k=${t('usage.sub')} v=${fmt(d.sub)} />
          <${KV} k=${t('agents.mix.output')} v=${fmt(d.output)} />
          <${KV} k=${t('agents.cache')} v=${rate(inT ? d.cacheRead / inT : null)} />
          <${KV} k=${t('usage.startupLoadShort')} v=${`${fmt(startup * d.turns)}`} color=${theme.accent} />
          ${comps.length > 0 &&
          html`<${Section} title=${t('usage.compactions')}>
            ${comps.map((c) => html`<${Text} key=${c.at} color=${theme.yellow}>${c.at.slice(11, 16)}  ${c.preTokens ? `${compact(c.preTokens)} ${t('common.tokens')}` : ''}  ${c.trigger === 'manual' ? t('usage.manual') : t('usage.auto')}</${Text}>`)}
          </${Section}>`}
        </${Box}>`;
      },
    };
  },

  history: ({ list, t }) => ({
    title: t('history.title'),
    meta: t('history.count', { n: list.length }),
    empty: t('history.none'),
    key: (r) => r.h.id,
    row: (r) => {
      const h = r.h;
      const undone = h.restoredAt || h.op === 'restore';
      return html`<${Fragment}>
        <${Cell} width=${17} dim>${h.ts.slice(0, 16).replace('T', ' ')}</${Cell}>
        <${Cell} width=${16} color=${undone ? theme.dim : theme.accent}>${t(`op.${h.op}`)}</${Cell}>
        <${Cell} grow dim=${undone}>${[...h.files.map((f) => tildify(f.path)), ...h.trashed.map((x) => tildify(x.from))].join(', ')}</${Cell}>
        <${Cell} width=${10} color=${theme.yellow}>${h.restoredAt ? t('history.restored') : ''}</${Cell}></${Fragment}>`;
    },
    detailTitle: (r) => t(`op.${r.h.op}`),
    detail: (r) => html`<${Box} flexDirection="column">
      <${KV} k=${t('history.when')} v=${r.h.ts.slice(0, 19).replace('T', ' ')} />
      ${r.h.restoredAt && html`<${KV} k=${t('history.restored')} v=${r.h.restoredAt.slice(0, 19).replace('T', ' ')} color=${theme.yellow} />`}
      ${r.h.files.length > 0 &&
      html`<${Section} title=${t('history.files', { n: r.h.files.length })}>${r.h.files.map((f) => html`<${Text} key=${f.path} wrap="truncate-start">${tildify(f.path)}</${Text}>`)}</${Section}>`}
      ${r.h.trashed.length > 0 &&
      html`<${Section} title=${t('history.trashed', { n: r.h.trashed.length })}>${r.h.trashed.map((x) => html`<${Text} key=${x.from} wrap="truncate-start">${tildify(x.from)}</${Text}>`)}</${Section}>`}
      <${Section} title=${t('history.backup')}><${Text} color=${theme.dim} wrap="truncate-start">${tildify(r.h.files[0]?.backup || r.h.trashed[0]?.to || '—')}</${Text}></${Section}>
    </${Box}>`,
  }),
};

function memoryDetail(i, t) {
  const preview = (i.contextText || '').split('\n').filter((l) => l.trim()).slice(0, 12);
  const hasSections = splitSections(i.contextText).length > 1;
  return html`<${Box} flexDirection="column">
    ${hasSections && html`<${Sections} item=${i} t=${t} limit=${14} first />`}
    ${hasSections && html`<${Box} height=${1} />`}
    <${KV} k=${t('memory.kind')} v=${t(`cat.${i.kind}`)} color=${catColor[i.kind]} />
    <${KV} k=${t('memory.scope')} v=${t(`scope.${i.scope}`)} />
    <${KV} k=${t('memory.load')} v=${t(`load.${i.load}`)} color=${i.load === 'startup' ? theme.accent : undefined} />
    <${KV} k=${t('common.tokens')} v=${fmt(i.tokens)} />
    <${KV} k=${t('memory.lines')} v=${fmt(i.lines)} />
    ${i.note?.startsWith('truncated:') && html`<${Text} color=${theme.yellow}>${t('memory.truncated', { n: i.note.split(':')[1] })}</${Text}>`}
    ${i.note && !i.note.startsWith('truncated:') && html`<${KV} k=${t('memory.appliesTo')} v=${i.note} />`}
    ${i.readOnly && html`<${Text} color=${theme.dim}>${t('common.readOnly')}</${Text}>`}
    ${!hasSections &&
    html`<${Section} title=${t('memory.preview')}>
      ${preview.map((l, n) => html`<${Text} key=${n} wrap="truncate-end" color=${/^#/.test(l.trim()) ? theme.accentSoft : undefined}>${l}</${Text}>`)}
    </${Section}>`}
  </${Box}>`;
}

// 見出しごとのトークン内訳。重い上位3つを強調し、どこを削ればよいかを示す
// byWeight なら重い順、そうでなければファイル内の順（多すぎるときは重いものだけ残す）
function Sections({ item, t, limit, byWeight, first }) {
  const all = splitSections(item.contextText);
  const heavy = [...all].sort((a, b) => b.tokens - a.tokens);
  const top = new Set(heavy.slice(0, 3));
  const keep = new Set(heavy.slice(0, limit));
  const list = byWeight ? heavy.slice(0, limit) : all.filter((x) => keep.has(x));
  const max = Math.max(1, ...all.map((x) => x.tokens));
  return html`<${Box} flexDirection="column" marginTop=${first ? 0 : 1}>
    <${Text} color=${theme.dim} bold>${t('memory.sections', { n: all.length })}</${Text}>
    ${list.map(
      (x) => html`<${Box} key=${x.line}>
        <${Box} flexGrow=${1} flexShrink=${1} flexBasis=${0} overflow="hidden" marginRight=${1}>
          <${Text} wrap="truncate-end" color=${top.has(x) ? undefined : theme.dim} bold=${top.has(x)}>${byWeight ? '' : '  '.repeat(Math.max(0, x.level - 1))}${x.title || t('memory.intro')}</${Text}>
        </${Box}>
        <${Box} flexShrink=${0} marginRight=${1}><${Bar} value=${x.tokens} max=${max} width=${8} color=${top.has(x) ? theme.accent : theme.border} /></${Box}>
        <${Box} width=${6} flexShrink=${0} justifyContent="flex-end"><${Text} color=${top.has(x) ? theme.accent : theme.dim}>${fmt(x.tokens)}</${Text}></${Box}>
        <${Box} width=${6} flexShrink=${0} justifyContent="flex-end"><${Text} color=${theme.dim}>L${x.line}</${Text}></${Box}>
      </${Box}>`,
    )}
    ${list.length < all.length && html`<${Text} color=${theme.dim}>${t('memory.moreSections', { n: all.length - list.length })}</${Text}>`}
  </${Box}>`;
}

function skillDetail(i, idle, t, scan, ui) {
  const u = i.usage || {};
  const plugin = i.plugin ? scan.plugins.find((p) => p.id === i.plugin) : null;
  return html`<${Box} flexDirection="column">
    <${Text} wrap="wrap" color=${theme.dim}>${clip(i.description, 240) || '—'}</${Text}>
    <${Box} flexDirection="column" marginTop=${1}>
      <${KV} k=${t('memory.kind')} v=${t(`cat.${i.kind}`)} color=${catColor[i.kind]} />
      <${KV} k=${t('memory.scope')} v=${plugin ? `${t('scope.plugin')} ${plugin.id}` : t(`scope.${i.scope}`)} />
      <${KV} k=${t('skills.listing')} v=${i.load === 'off' ? t('skills.hidden') : `${fmt(i.tokens)} ${t('common.tokens')}`} color=${i.load === 'off' ? theme.dim : theme.accent} />
      <${KV} k=${t('skills.body')} v=${`${fmt(i.fullTokens)} ${t('common.tokens')}`} />
      <${KV} k=${t('skills.uses')} v=${u.count ? `${fmt(u.count)}  (${t('skills.usesHere', { n: u.here })})` : t('common.never')} color=${idle ? theme.yellow : undefined} />
      <${KV} k=${t('skills.lastUsed')} v=${u.last ? day(u.last) : '—'} />
    </${Box}>
    ${idle && html`<${Box} marginTop=${1}><${Text} color=${theme.yellow}>● ${t('skills.idleNote', { days: ui.days })}</${Text}></${Box}>`}
    ${i.readOnly && html`<${Box} marginTop=${1}><${Text} color=${theme.dim}>${i.scope === 'plugin' ? `⧉ ${t('skills.pluginManaged', { plugin: i.plugin })}` : `☁ ${t('skills.syncedManaged')}`}</${Text}></${Box}>`}
    <${Section} title=${t('memory.path')}><${Text} wrap="truncate-start" color=${theme.dim}>${i.display}</${Text}></${Section}>
    <${Box} marginTop=${1}><${Text} color=${theme.dim} wrap="truncate-end">${t('skills.historyNote', { count: ui.transcripts, since: day(ui.since) })}</${Text}></${Box}>
  </${Box}>`;
}

function agentDetail(g, diag, report, defs, t) {
  const tokRows = report.recent.filter((r) => r.agentType === g.agentType);
  const tk = tokRows.reduce((a, r) => ({ input: a.input + r.tokens.input, cacheRead: a.cacheRead + r.tokens.cacheRead, cacheWrite: a.cacheWrite + r.tokens.cacheWrite, output: a.output + r.tokens.output }), { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
  const tkTotal = tk.input + tk.cacheRead + tk.cacheWrite + tk.output || 1;
  const def = defs[g.agentType];
  const parts = [
    ['cacheRead', theme.blue],
    ['cacheWrite', theme.magenta],
    ['input', theme.yellow],
    ['output', theme.green],
  ];
  const corrected = tokRows.filter((r) => r.corrected && r.followUp).slice(0, 3);
  return html`<${Box} flexDirection="column">
    ${diag &&
    html`<${Box} flexDirection="column" marginBottom=${1}>
      <${Text} bold color=${LEVEL_COLOR[diag.level]}>● ${t(`verdict.${diag.level}`)}</${Text}>
      ${diag.reasons.map(
        (x) => html`<${Box} key=${x.code} flexDirection="column">
          <${Text} color=${LEVEL_COLOR[x.level]}>  ${t(`reason.${x.code}`)}  <${Text} bold>${x.code === 'unused' ? t('common.never') : reasonValue(x.code, x.value)}</${Text}></${Text}>
          <${Text} color=${theme.dim} wrap="wrap">  ${t(`advice.${x.code}`)}</${Text}>
        </${Box}>`,
      )}
      ${diag.level === 'few' && html`<${Text} color=${theme.dim}>  ${t('advice.few')}</${Text}>`}
    </${Box}>`}
    <${KV} k=${t('agents.runs')} v=${fmt(g.runs)} />
    <${KV} k=${t('agents.rework')} v=${g.runs ? `${rate(g.reworkRate)}  (${t('agents.retried')} ${rate(g.retryRate)} / ${t('agents.corrected')} ${rate(g.correctionRate)})` : '—'} color=${g.reworkRate >= 0.25 ? theme.yellow : undefined} />
    <${KV} k=${t('agents.success')} v=${rate(g.successRate)} color=${g.successRate != null && g.successRate < 0.9 ? theme.red : undefined} />
    <${KV} k=${t('agents.duration')} v=${`${fmtMs(g.durationP50)} / ${fmtMs(g.durationP90)}`} />
    <${KV} k=${t('agents.tokens')} v=${compact(g.tokensAvg)} />
    <${KV} k=${t('agents.output')} v=${compact(g.outputAvg)} />
    <${KV} k=${t('agents.peak')} v=${compact(g.peakContextAvg)} />
    <${KV} k=${t('agents.cache')} v=${rate(g.cacheHitRate)} />
    <${KV} k=${t('agents.startCost')} v=${compact(g.firstContextAvg)} />
    <${KV} k=${t('agents.report')} v=${g.reportCharsAvg != null ? `${compact(g.reportCharsAvg)} ${t('agents.chars')}` : '—'} />
    <${KV} k=${t('agents.toolCalls')} v=${g.toolCallsAvg ?? '—'} />
    <${KV} k=${t('agents.toolErrors')} v=${rate(g.toolErrorRate)} color=${g.toolErrorRate >= 0.05 ? theme.red : undefined} />
    <${KV} k=${t('agents.model')} v=${Object.keys(g.models).map((m) => m.replace(/^claude-/, '')).join(', ') || '—'} />
    ${def && html`<${KV} k=${t('agents.definition')} v=${`${fmt(def.tokens)} ${t('common.tokens')}`} />`}
    ${tokRows.length > 0 &&
    html`<${Section} title=${t('agents.tokenMix')}>
      <${Text}>${parts.map(([k, c]) => html`<${Text} key=${k} color=${c}>${'█'.repeat(Math.max(tk[k] > 0 ? 1 : 0, Math.round((tk[k] / tkTotal) * 30)))}</${Text}>`)}</${Text}>
      <${Text}>${parts.map(([k, c]) => html`<${Text} key=${k}><${Text} color=${c}>■</${Text}><${Text} color=${theme.dim}> ${t(`agents.mix.${k}`)} ${rate(tk[k] / tkTotal)}  </${Text}></${Text}>`)}</${Text}>
    </${Section}>`}
    ${corrected.length > 0 &&
    html`<${Section} title=${t('agents.followUps')}>
      ${corrected.map((r) => html`<${Text} key=${r.id} color=${theme.yellow} wrap="truncate-end">↩ ${r.followUp.replace(/\s+/g, ' ')}</${Text}>`)}
    </${Section}>`}
    ${g.topTools.length > 0 && html`<${Section} title=${t('agents.topTools')}><${Text} wrap="wrap">${g.topTools.map(([n, c]) => `${n} ${c}`).join('   ')}</${Text}></${Section}>`}
    <${Section} title=${t('agents.recent')}>
      ${tokRows.slice(0, 6).map(
        (r) => html`<${Box} key=${r.id}>
          <${Box} width=${12} flexShrink=${0}><${Text} color=${theme.dim}>${r.start ? r.start.slice(5, 16).replace('T', ' ') : '—'}</${Text}></${Box}>
          <${Box} width=${8} flexShrink=${0} justifyContent="flex-end" marginRight=${1}><${Text}>${fmtMs(r.durationMs)}</${Text}></${Box}>
          <${Box} width=${2} flexShrink=${0}><${Text} color=${theme.yellow}>${r.corrected ? '↩' : r.retried ? '↻' : ' '}</${Text}></${Box}>
          <${Box} flexGrow=${1} overflow="hidden"><${Text} wrap="truncate-end" color=${r.status === 'completed' ? undefined : theme.yellow}>${r.description}</${Text}></${Box}>
        </${Box}>`,
      )}
    </${Section}>
  </${Box}>`;
}

// ---- 自動修正 ----

const AI_FIX = { large: 'aiSlim', stale: 'aiStale', habitSkillIdle: 'aiSkill' };

function GeneratingScreen({ o, t, height }) {
  // 経過秒を出すために1秒ごとに描き直す
  const { frame } = useAnimation({ interval: 1000 });
  const sec = Math.round((Date.now() - o.started) / 1000) + frame * 0;
  return html`<${Panel} title=${t('ai.title')} meta=${t('ai.elapsed', { s: sec })} height=${height} active>
    <${Box} marginTop=${1} marginBottom=${1}><${Text} color=${theme.dim}>${t('ai.note')}</${Text}></${Box}>
    ${o.jobs.map(
      (j) => html`<${Box} key=${j.id}>
        <${Box} width=${3}>${j.status === 'running' ? html`<${Spinner} />` : html`<${Text} color=${j.status === 'done' ? theme.green : theme.red}>${j.status === 'done' ? '✓' : '✗'}</${Text}>`}</${Box}>
        <${Text} wrap="truncate-end" color=${j.status === 'error' ? theme.red : undefined}>${j.label}${j.error ? `  ${t(`error.${j.error.code}`, { detail: j.error.detail ?? '' })}` : ''}</${Text}>
      </${Box}>`,
    )}
  </${Panel}>`;
}

function AutofixScreen({ o, scan, t, height, width }) {
  const total = scan.summary.startup;
  const chosen = o.fixes.filter((f) => f.on);
  const saved = chosen.reduce((a, f) => a + f.tokens, 0);
  const after = total - saved;
  const barW = Math.max(20, width - 30);
  const rowsAvail = Math.max(1, height - 9);
  const { start, slice } = windowed(o.fixes, o.cur, rowsAvail);
  return html`<${Panel} title=${t('autofix.title')} meta=${t('autofix.count', { n: chosen.length, total: o.fixes.length })} height=${height} active>
    <${Box} marginTop=${1}>
      <${Box} width=${14}><${Text} color=${theme.dim}>${t('autofix.before')}</${Text}></${Box}>
      <${Bar} value=${total} max=${total} width=${barW} color=${theme.dim} />
      <${Box} width=${10} justifyContent="flex-end"><${Text}>${fmt(total)}</${Text}></${Box}>
    </${Box}>
    <${Box}>
      <${Box} width=${14}><${Text} color=${theme.dim}>${t('autofix.after')}</${Text}></${Box}>
      <${Bar} value=${after} max=${total} width=${barW} color=${theme.accent} />
      <${Box} width=${10} justifyContent="flex-end"><${Text} bold color=${theme.accent}>${fmt(after)}</${Text}></${Box}>
    </${Box}>
    <${Box} marginBottom=${1}>
      <${Box} width=${14} />
      <${Text} color=${saved > 0 ? theme.green : saved < 0 ? theme.yellow : theme.dim}>${saved >= 0 ? '−' : '+'}${fmt(Math.abs(saved))} ${t('common.tokens')}  (${total ? Math.round((Math.abs(saved) / total) * 100) : 0}%)</${Text}>
    </${Box}>
    ${slice.map((f, n) => {
      const sel = start + n === o.cur;
      return html`<${Row} key=${f.id} selected=${sel}>
        <${Cell} width=${4} color=${f.on ? theme.green : theme.dim}>${f.on ? '[✓]' : '[ ]'}</${Cell}>
        <${Cell} width=${16} color=${f.on ? theme.accent : theme.dim}>${t(`fix.${f.fix}`)}</${Cell}>
        <${Cell} grow dim=${!f.on}>${t(`todo.${f.kind}.title`, todoVars(f))}</${Cell}>
        <${Cell} width=${8} align="right" color=${!f.on ? theme.dim : f.ai ? theme.accent : f.tokens > 0 ? theme.green : theme.yellow}>${f.ai ? 'AI' : f.tokens > 0 ? `−${fmt(f.tokens)}` : f.tokens < 0 ? `+${fmt(-f.tokens)}` : '—'}</${Cell}>
      </${Row}>`;
    })}
  </${Panel}>`;
}

function ResultScreen({ o, todos, ignored, t, height, width }) {
  const before = o.before.summary;
  const after = o.after.summary;
  const diff = before.startup - after.startup;
  const barW = Math.max(20, width - 34);
  const cats = CATEGORIES.filter((k) => before.byCategory[k].startup || after.byCategory[k].startup);
  const max = Math.max(1, ...cats.map((k) => before.byCategory[k].startup));
  const manual = todos.filter((x) => !ignored.has(x.id) && !['duplicates', 'idlePlugin', 'idleSkill', 'conflicts'].includes(x.kind));
  return html`<${Panel} title=${t('autofix.resultTitle')} meta=${t('autofix.applied', { n: o.applied.length })} height=${height} active>
    <${Box} marginTop=${1}>
      <${Text} color=${theme.dim}>${t('summary.startup')}  </${Text}>
      <${Text}>${fmt(before.startup)}</${Text}><${Text} color=${theme.dim}> → </${Text}><${Text} bold color=${theme.accent}>${fmt(after.startup)}</${Text}>
      <${Text} color=${diff > 0 ? theme.green : theme.yellow}>  ${diff >= 0 ? '−' : '+'}${fmt(Math.abs(diff))} ${t('common.tokens')} (${before.startup ? Math.round((Math.abs(diff) / before.startup) * 100) : 0}%)</${Text}>
    </${Box}>
    <${Box} flexDirection="column" marginTop=${1}>
      ${cats.map((k) => {
        const b = before.byCategory[k].startup;
        const a = after.byCategory[k].startup;
        return html`<${Box} key=${k}>
          <${Text} color=${catColor[k]}>■ </${Text}>
          <${Box} width=${14}><${Text}>${t(`cat.${k}`)}</${Text}></${Box}>
          <${Bar} value=${a} max=${max} width=${barW} color=${catColor[k]} />
          <${Box} width=${18} justifyContent="flex-end"><${Text} color=${a === b ? theme.dim : undefined}>${a === b ? fmt(a) : `${fmt(b)} → ${fmt(a)}`}</${Text}></${Box}>
        </${Box}>`;
      })}
    </${Box}>
    <${Section} title=${t('autofix.done')}>
      ${o.applied.map((f) => html`<${Text} key=${f.id} wrap="truncate-end"><${Text} color=${theme.green}>✓ </${Text}>${t(`fix.${f.fix}`)}<${Text} color=${theme.dim}>  ${t(`todo.${f.kind}.title`, todoVars(f))}</${Text}></${Text}>`)}
    </${Section}>
    ${manual.length > 0 &&
    html`<${Section} title=${t('autofix.manual', { n: manual.length })}>
      ${manual.slice(0, 6).map((x) => html`<${Text} key=${x.id} wrap="truncate-end"><${Text} color=${LEVEL_COLOR[x.level]}>● </${Text}>${t(`todo.${x.kind}.title`, todoVars(x))}</${Text}>`)}
    </${Section}>`}
  </${Panel}>`;
}

// ---- 重ねて表示する画面 ----

function diffLines(p, t) {
  const out = [];
  // AI の修正案は、何をなぜ変えたかの説明を先頭に出す
  if (p.notes?.length) {
    out.push({ type: 'heading', text: t('ai.summary') });
    for (const n of p.notes) out.push({ type: 'summary', text: n });
    out.push({ type: 'blank' });
  }
  for (const c of p.changes) {
    const delta = c.tokensAfter - c.tokensBefore;
    out.push({ type: 'file', text: c.display, stats: c.stats, delta, before: c.tokensBefore, after: c.tokensAfter });
    c.hunks.forEach((h, hi) => {
      if (hi > 0) out.push({ type: 'sep' });
      for (const l of h.lines) out.push({ type: 'line', ...l });
    });
    out.push({ type: 'blank' });
  }
  if (p.trash.length) {
    out.push({ type: 'note', text: t('diff.trash') });
    for (const x of p.trash) out.push({ type: 'trash', text: x.display, tokens: x.tokens });
  }
  return out;
}

function Overlay({ o, t, height, width }) {
  const inner = height - 3;
  if (o.kind === 'diff') {
    const lines = diffLines(o.plan, t);
    // 自動修正はプラグインの無効化のように設定ファイルの差分に出ない分があるので、候補ごとの見込みを足す
    const saved = o.plan.saved != null
      ? o.plan.saved
      : o.autofix
      ? o.autofix.reduce((a, f) => a + f.tokens, 0)
      : o.plan.changes.reduce((a, c) => a + c.tokensBefore - c.tokensAfter, 0) + o.plan.trash.reduce((a, x) => a + (x.tokens || 0), 0);
    const slice = lines.slice(o.scroll, o.scroll + inner);
    return html`<${Panel} title=${t('diff.title')} meta=${saved ? (saved > 0 ? t('diff.saves', { tokens: fmt(saved) }) : t('diff.adds', { tokens: fmt(-saved) })) : ''} height=${height} active>
      ${slice.map((l, n) => html`<${DiffLine} key=${o.scroll + n} l=${l} t=${t} />`)}
    </${Panel}>`;
  }
  if (o.kind === 'view') {
    const slice = o.lines.slice(o.scroll, o.scroll + inner);
    const w = String(o.lines.length).length;
    return html`<${Panel} title=${o.item.display} meta=${`${fmt(o.item.tokens)} ${t('common.tokens')}  ${o.scroll + 1}/${o.lines.length}`} height=${height} active>
      ${slice.map(
        (l, n) => html`<${Box} key=${n}>
          <${Text} color=${theme.border}>${String(o.scroll + n + 1).padStart(w)} │ </${Text}>
          <${Text} wrap="truncate-end" color=${/^\s*#/.test(l) ? theme.accentSoft : /^\s*[-*] /.test(l) ? undefined : undefined}>${l}</${Text}>
        </${Box}>`,
      )}
    </${Panel}>`;
  }
  if (o.kind === 'confirm')
    return html`<${Box} height=${height} alignItems="center" justifyContent="center">
      <${Panel} title=${t('history.restore')} width=${Math.min(70, width - 4)} active>
        <${Text} wrap="wrap">${o.text}</${Text}>
        <${Box} marginTop=${1}><${Hint} k="y" label=${t('keys.yes')} /><${Hint} k="n" label=${t('keys.cancel')} /></${Box}>
      </${Panel}>
    </${Box}>`;
  // help
  const keys = [
    ['↑↓ j k', 'keys.move'],
    ['←→ 1-7', 'keys.tabs'],
    ['enter', 'keys.view'],
    ['e', 'keys.edit'],
    ['x', 'keys.hide'],
    ['d', 'keys.trash'],
    ['p', 'keys.plugin'],
    ['f /', 'keys.filter'],
    ['x', 'keys.ignore'],
    ['F', 'keys.autofix'],
    ['space', 'keys.toggle'],
    ['a', 'keys.scope'],
    ['u', 'keys.undo'],
    ['r', 'keys.rescan'],
    ['t', 'keys.exact'],
    ['q', 'keys.quit'],
  ];
  const terms = ['startup', 'conditional', 'lazy', 'hide', 'trash', 'estimate', 'usage', 'cut', 'startupLoad', 'compactions', 'tokRun', 'rework', 'startCost', 'err', 'editor'];
  return html`<${Panel} title=${t('help.title')} height=${height} active>
    <${Box}>
      <${Box} flexDirection="column" width=${34} marginRight=${2}>
        ${keys.map(([k, l]) => html`<${Box} key=${k + l}><${Box} width=${10}><${Text} color=${theme.accent}>${k}</${Text}></${Box}><${Text}>${t(l)}</${Text}></${Box}>`)}
      </${Box}>
      <${Box} flexDirection="column" flexGrow=${1}>
        ${terms.map((k) => html`<${Box} key=${k} marginBottom=${0}><${Box} width=${16}><${Text} bold>${t(`help.term.${k}`)}</${Text}></${Box}><${Box} flexGrow=${1}><${Text} color=${theme.dim} wrap="wrap">${t(`help.${k}`)}</${Text}></${Box}></${Box}>`)}
      </${Box}>
    </${Box}>
  </${Panel}>`;
}

function DiffLine({ l, t }) {
  if (l.type === 'file')
    return html`<${Box} justifyContent="space-between">
      <${Text} bold>${l.text}</${Text}>
      <${Text}><${Text} color=${theme.green}>+${l.stats.added}</${Text}> <${Text} color=${theme.red}>−${l.stats.removed}</${Text}><${Text} color=${theme.dim}>  ${t('diff.tokens', { before: fmt(l.before), after: fmt(l.after) })}</${Text}></${Text}>
    </${Box}>`;
  if (l.type === 'sep') return html`<${Text} color=${theme.border}>  ┈┈┈</${Text}>`;
  if (l.type === 'blank') return html`<${Text}> </${Text}>`;
  if (l.type === 'note') return html`<${Text} color=${theme.dim}>${l.text}</${Text}>`;
  if (l.type === 'heading') return html`<${Text} bold color=${theme.accent}>${l.text}</${Text}>`;
  if (l.type === 'summary') return html`<${Box}><${Text} color=${theme.accent}>• </${Text}><${Text} wrap="wrap">${l.text}</${Text}></${Box}>`;
  if (l.type === 'trash') return html`<${Text}><${Text} color=${theme.red}>− ${l.text}</${Text}><${Text} color=${theme.dim}>  ${fmt(l.tokens)} ${t('common.tokens')}</${Text}></${Text}>`;
  const add = l.op === '+';
  const del = l.op === '-';
  return html`<${Box} backgroundColor=${add ? '#16301f' : del ? '#3a1a1d' : undefined}>
    <${Text} color=${theme.border}>${String(l.a ?? '').padStart(4)} ${String(l.b ?? '').padStart(4)} </${Text}>
    <${Text} color=${add ? theme.green : del ? theme.red : theme.dim}>${add ? '+' : del ? '−' : ' '} </${Text}>
    <${Text} wrap="truncate-end" color=${add ? theme.green : del ? theme.red : undefined}>${l.text || ' '}</${Text}>
  </${Box}>`;
}
