// kerf の TUI 本体。今いるリポジトリについて、起動時に読み込まれるものを見て、その場で削る
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { useApp, useInput, useWindowSize } from 'ink';
import { html, Box, fmt } from './ui.js';
import { scanProject } from '../scan.js';
import { claudeContext } from '../context.js';
import { scanUsage } from '../usage.js';
import { scanAgentRuns, agentReport } from '../agents.js';
import { diagnoseAgents } from '../tuning.js';
import { buildTodos, sortTodos, readIgnored, toggleIgnored, todoVars } from '../todo.js';
import { plan, planBatch, apply, restore, readHistory } from '../actions.js';
import { buildFixes } from '../autofix.js';
import { aiCapable, claudeAvailable, buildRequest, runClaude, toOps, startupDelta } from '../ai.js';
import { readText } from '../fsutil.js';
import { changeEffects } from '../effect.js';
import { tildify } from '../paths.js';
import { TABS, SKILL_FILTERS } from './shared.js';
import { readOnlyReason, defaultDupChecks, rowKey, buildLists } from './lists.js';
import { Header, Tabs, Footer, Loading } from './chrome.js';
import { Overview, ListScreen } from './screens.js';
import { AI_FIX, GeneratingScreen, AutofixScreen, ResultScreen, diffLines, Overlay } from './overlays.js';

export function App({ project, t, days = 30, autofix = false, config = {} }) {
  const thresholds = config.thresholds || {};
  const { exit, suspendTerminal } = useApp();
  const { columns, rows } = useWindowSize();

  const [data, setData] = useState(null);
  const [progress, setProgress] = useState(null);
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
    async ({ refresh = false } = {}) => {
      setBusy(true);
      try {
        // Claude Code の実測（claude -p /context、数秒）は会話記録の読み込みと並べて取る
        const how = config.measure === 'estimate' ? 'estimate' : 'claude';
        const contextP = how === 'claude' ? claudeContext(project) : Promise.resolve(null);
        if (refresh || !usageRef.current) usageRef.current = await scanUsage({ onProgress: (done, total) => setProgress({ done, total }) });
        setProgress(null);
        const scan = await scanProject(project, { usage: usageRef.current, days, thresholds, measure: how, context: await contextP });
        if (refresh || !runsRef.current) runsRef.current = await scanAgentRuns();
        const history = await readHistory();
        setIgnored(await readIgnored(project));
        setData({ scan, history });
        setDupChecks(defaultDupChecks(scan));
        return scan;
      } catch (e) {
        sayError(e);
      } finally {
        setBusy(false);
      }
    },
    [project, days, sayError],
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
  // 当てた変更の前後比較（履歴タブ）
  const effects = useMemo(
    () => (data ? Object.fromEntries(data.history.map((h) => [h.id, changeEffects(h, { runs: runsRef.current || [], usage: usageRef.current })])) : {}),
    [data],
  );
  const lists = useMemo(
    () => (scan ? buildLists({ scan, history: data.history, effects, report, diagnoses, todos, ignored, skillFilter, query }) : null),
    [scan, data, effects, report, diagnoses, todos, ignored, skillFilter, query],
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
    <${Header} project=${project} scan=${scan} busy=${busy} t=${t} />
    <${Tabs} tab=${tab} counts=${counts} t=${t} />
    ${body}
    <${Footer} t=${t} tab=${tab} overlay=${overlay} toast=${toast} typing=${typing} item=${item} width=${columns} aiOk=${Boolean(item?.todo && scan && aiCapable(item.todo, scan))} />
  </${Box}>`;
}
