import { estimateTokens } from './tokens.js';

// 改善候補のうち、判断がいらずに直せるものを「自動修正」の候補にする。
// 各候補は op の配列を持ち、選んだものを planBatch でまとめて1回の変更として適用する。
//   on … 最初から選ぶか。消さずに戻せる変更（隠す・無効化・重複の削除）だけを選んでおく
//   tokens … 起動時コンテキストの増減の見込み（減るなら正）
export function buildFixes(scan, todos, ignored = new Set()) {
  const byId = Object.fromEntries(scan.items.map((i) => [i.id, i]));
  const fixes = [];
  // 「頼んでいるのに呼ばれていない」スキルは、隠すのではなく説明文を直すべきなので除く
  const wanted = new Set(todos.filter((t) => t.kind === 'habitSkillIdle').map((t) => t.target.key));
  for (const td of todos) {
    if (ignored.has(td.id)) continue;
    const base = { id: td.id, kind: td.kind, vars: td.vars, reasons: td.reasons };
    switch (td.kind) {
      case 'duplicates': {
        // 各グループの最初の出現を残し、書き換えられる2つ目以降を消す
        const removals = [];
        let tokens = 0;
        for (const g of scan.duplicates)
          g.occurrences.forEach((o, i) => {
            if (i === 0 || byId[o.itemId]?.readOnly) return;
            removals.push({ id: o.itemId, line: o.line });
            tokens += estimateTokens(o.text);
          });
        if (removals.length) fixes.push({ ...base, fix: 'removeDuplicates', tokens, on: true, ops: [{ type: 'removeDuplicates', removals }] });
        break;
      }
      case 'idlePlugin':
        fixes.push({ ...base, fix: 'disablePlugin', tokens: td.tokens, on: true, ops: [td.action.op] });
        break;
      case 'idleSkill':
        if (wanted.has(td.action.op.id)) break;
        // 消さずにモデルから隠す。/名前 では呼べるので、使うときに困らない
        fixes.push({ ...base, fix: 'hideSkill', tokens: td.tokens, on: true, ops: [{ type: 'toggleInvocation', id: td.action.op.id, disabled: true }] });
        break;
      case 'conflicts': {
        // 書き換えられるコピーだけを隠す。全部読み取り専用なら直せない
        const ops = [];
        let tokens = 0;
        for (const c of scan.conflicts) {
          const its = c.itemIds.map((id) => byId[id]);
          const writable = its.filter((i) => !i.readOnly);
          const hide = writable.length === its.length ? writable.slice(1) : writable;
          for (const it of hide) {
            ops.push({ type: 'toggleInvocation', id: it.id, disabled: true });
            tokens += it.tokens;
          }
        }
        if (ops.length) fixes.push({ ...base, fix: 'hideCopies', tokens, on: true, ops });
        break;
      }
      case 'agent.unused':
        if (td.action?.op) fixes.push({ ...base, fix: 'trashAgent', tokens: td.tokens, on: false, ops: [td.action.op] });
        break;
      case 'habitRule':
      case 'habitRuleUser': {
        const w = td.action.write;
        fixes.push({ ...base, fix: 'appendRule', tokens: -estimateTokens(w.append), on: false, ops: [{ type: 'write', path: w.path, append: w.append }] });
        break;
      }
    }
  }
  return fixes;
}
