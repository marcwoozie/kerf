// 各タブの一覧（カーソルが動く対象）を組み立てる

export function readOnlyReason(it, t) {
  if (it.scope === 'plugin') return t('skills.pluginManaged', { plugin: it.plugin });
  if (it.scope === 'claude.ai') return t('skills.syncedManaged');
  return t('error.E_READ_ONLY', { detail: it.display });
}

export function defaultDupChecks(scan) {
  const m = new Map();
  const ro = new Set(scan.items.filter((i) => i.readOnly).map((i) => i.id));
  // 既定では最初の出現を残し、書き込める行だけ選ぶ
  for (const g of scan.duplicates) g.occurrences.forEach((o, i) => i > 0 && !ro.has(o.itemId) && m.set(`${o.itemId}:${o.line}`, true));
  return m;
}

export function rowKey(tab, r) {
  if (tab === 'agents') return r.g.agentType;
  if (tab === 'memory' || tab === 'skills') return r.item.id;
  return null;
}

const emptyStats = (agentType) => ({ agentType, runs: 0, models: {}, topTools: [] });

export function buildLists({ scan, history, effects, report, diagnoses, todos, ignored, skillFilter, query }) {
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
    history: history.map((h) => ({ h, effects: effects?.[h.id] || [] })),
  };
}

function agentRows(report, diagnoses) {
  const diag = Object.fromEntries(diagnoses.map((d) => [d.agentType, d]));
  const rows = (report?.byType || []).map((g) => ({ g, diag: diag[g.agentType] }));
  const seen = new Set(rows.map((r) => r.g.agentType));
  // 定義はあるのに実行記録がないもの（削除候補）も並べる
  for (const d of diagnoses) if (d.def && !seen.has(d.agentType)) rows.push({ g: emptyStats(d.agentType), diag: d });
  return rows;
}
