// 複数のセッションで繰り返している発言を見つける。
//   rule … 「ヒアリングして」「日本語で」のような進め方の指示 → CLAUDE.md に書けば毎回言わなくて済む
//   task … 「実機に入れて」「コミットして」のような決まった作業 → スラッシュコマンドにすれば一言で済む
// 発言を文や行に分け、正規化した断片が何セッションに出てきたかを数える。

export const MIN_SESSIONS = 3;
const MIN_LEN = 4;
const MAX_LEN = 40;

// 相づちや画像の参照など、指示ではないもの
const NOISE = /^(\[image#\d+\]|yes|no|ok|okay|はい|いいえ|いいね|いいよ|続けて|続き|どうですか|どう|おねがい|お願い(します)?|ありがとう|thanks?|thank you|lgtm|了解|おk)$/;
// 進め方の指示らしい言い回し
const RULE =
  /ヒアリング|しないで|ないで(ください)?$|ないこと|必ず|常に|いつも|毎回|ように(して)?$|で(書いて|答えて|返して|説明して)|禁止|やめて|確認してから|聞いて|\b(always|never|don't|do not|make sure|avoid|prefer)\b|\b(ask|check with me|confirm)\b.*\b(before|first)\b/i;
// 作業の依頼らしい言い回し（〜して、〜入れて など）
const TASK = /(して|入れて|いれて|出して|回して|上げて|あげて|走らせて|流して|やって|作って|まとめて)$|^(run|deploy|commit|push|build|test|release)\b/i;

export const normalize = (s) =>
  s
    .toLowerCase()
    .replace(/[\s、,.。・「」『』"'`*_~!！?？()（）]/g, '')
    .trim();

export function fragments(text) {
  return text
    .split(/[\n。！？!?]+/)
    .map((f) => f.trim())
    .filter((f) => {
      const n = normalize(f);
      return n.length >= MIN_LEN && n.length <= MAX_LEN && !NOISE.test(n) && !/^(\/|<|```)/.test(f);
    });
}

// prompts: [{ session, at, text }]、written: すでに CLAUDE.md などに書いてある本文
export function findHabits(prompts, { written = '', minSessions = MIN_SESSIONS } = {}) {
  // 断片ごとに、出てきたセッションと元の書き方を集める
  const byKey = new Map();
  for (const p of prompts) {
    for (const f of fragments(p.text)) {
      const key = normalize(f);
      const e = byKey.get(key) || { key, sessions: new Set(), forms: new Map(), last: null };
      e.sessions.add(p.session);
      e.forms.set(f, (e.forms.get(f) || 0) + 1);
      if (p.at && (!e.last || p.at > e.last)) e.last = p.at;
      byKey.set(key, e);
    }
  }
  // 短い断片を含む長い断片（「決めてほしいことはヒアリングして」⊃「ヒアリングして」）は短い方にまとめる
  const keys = [...byKey.values()].sort((a, b) => a.key.length - b.key.length);
  for (const short of keys) {
    if (short.key.length < MIN_LEN + 1) continue;
    for (const long of keys) {
      if (long === short || long.merged || !long.key.includes(short.key) || long.key.length - short.key.length > 20) continue;
      for (const s of long.sessions) short.sessions.add(s);
      for (const [f, n] of long.forms) short.forms.set(f, (short.forms.get(f) || 0) + n);
      long.merged = true;
    }
  }
  const writtenNorm = normalize(written);
  const out = [];
  for (const e of keys) {
    if (e.merged || e.sessions.size < minSessions) continue;
    const text = [...e.forms].sort((a, b) => b[1] - a[1] || a[0].length - b[0].length)[0][0];
    const kind = RULE.test(text) ? 'rule' : TASK.test(text) ? 'task' : null;
    if (!kind) continue;
    // すでに書いてあるのに言い続けているなら、書き方が伝わっていない可能性がある
    const alreadyWritten = writtenNorm.includes(e.key);
    out.push({ key: e.key, text, kind, sessions: e.sessions.size, last: e.last, alreadyWritten, examples: [...e.forms.keys()].slice(0, 3) });
  }
  return out.sort((a, b) => b.sessions - a.sessions);
}

// task の発言からコマンド名を作る（英数字が無ければ汎用の名前にする）
export function commandName(text, existing = new Set()) {
  const ascii = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  const table = [
    [/実機/, 'device'],
    [/デプロイ|deploy/, 'deploy'],
    [/コミット|commit/, 'commit'],
    [/push|プッシュ/, 'push'],
    [/テスト|test/, 'test'],
    [/ビルド|build/, 'build'],
    [/レビュー|review/, 'review'],
    [/リリース|release/, 'release'],
  ];
  let base = ascii.length >= 3 ? ascii.slice(0, 24) : table.find(([re]) => re.test(text))?.[1] || 'routine';
  let name = base;
  for (let i = 2; existing.has(name); i++) name = `${base}-${i}`;
  return name;
}
