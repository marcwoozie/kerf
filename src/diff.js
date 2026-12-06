// 行単位の差分（LCS）。CLAUDE.md 程度のサイズなら十分速い。

export function diffLines(a, b) {
  const A = a.split('\n');
  const B = b.split('\n');
  // 共通の先頭・末尾を先に削って表を小さくする
  let pre = 0;
  while (pre < A.length && pre < B.length && A[pre] === B[pre]) pre++;
  let suf = 0;
  while (suf < A.length - pre && suf < B.length - pre && A[A.length - 1 - suf] === B[B.length - 1 - suf]) suf++;
  const a2 = A.slice(pre, A.length - suf);
  const b2 = B.slice(pre, B.length - suf);
  const n = a2.length;
  const m = b2.length;
  const ops = [];
  for (let i = 0; i < pre; i++) ops.push({ op: ' ', text: A[i], a: i + 1, b: i + 1 });

  if (n * m > 25_000_000) {
    // 巨大な場合は単純に全削除＋全追加
    a2.forEach((t, i) => ops.push({ op: '-', text: t, a: pre + i + 1 }));
    b2.forEach((t, j) => ops.push({ op: '+', text: t, b: pre + j + 1 }));
  } else {
    const w = m + 1;
    const dp = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--)
        dp[i * w + j] = a2[i] === b2[j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && a2[i] === b2[j]) {
        ops.push({ op: ' ', text: a2[i], a: pre + i + 1, b: pre + j + 1 });
        i++;
        j++;
      } else if (j < m && (i >= n || dp[i * w + j + 1] >= dp[(i + 1) * w + j])) {
        ops.push({ op: '+', text: b2[j], b: pre + j + 1 });
        j++;
      } else {
        ops.push({ op: '-', text: a2[i], a: pre + i + 1 });
        i++;
      }
    }
  }
  for (let k = 0; k < suf; k++) {
    const ai = A.length - suf + k;
    const bi = B.length - suf + k;
    ops.push({ op: ' ', text: A[ai], a: ai + 1, b: bi + 1 });
  }
  return ops;
}

// 変更箇所の前後 context 行だけを残したハンク列にする
export function hunks(ops, context = 3) {
  const keep = new Array(ops.length).fill(false);
  ops.forEach((o, i) => {
    if (o.op === ' ') return;
    for (let k = Math.max(0, i - context); k <= Math.min(ops.length - 1, i + context); k++) keep[k] = true;
  });
  const out = [];
  let cur = null;
  ops.forEach((o, i) => {
    if (!keep[i]) {
      cur = null;
      return;
    }
    if (!cur) out.push((cur = { lines: [] }));
    cur.lines.push(o);
  });
  return out;
}

export function diffStats(ops) {
  let added = 0;
  let removed = 0;
  for (const o of ops) {
    if (o.op === '+') added++;
    else if (o.op === '-') removed++;
  }
  return { added, removed };
}

export function unified(ops, { from = 'a', to = 'b', context = 3 } = {}) {
  const out = [`--- ${from}`, `+++ ${to}`];
  for (const h of hunks(ops, context)) {
    const first = h.lines[0];
    out.push(`@@ -${first.a ?? '?'} +${first.b ?? '?'} @@`);
    for (const l of h.lines) out.push(l.op + l.text);
  }
  return out.join('\n');
}
