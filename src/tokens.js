// オフライン推定。Claude のトークナイザは公開されていないので、文字種ごとの経験則で近似する。
// 英文・コードは約 3.6 文字/トークン、CJK は約 1.1 トークン/文字。
// 正しい値は claude -p /context から取る（context.js）。ここは claude が使えないときと、見出しごとの割り振りに使う。
export function estimateTokens(text) {
  if (!text) return 0;
  let ascii = 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0);
    if (c < 0x80) ascii++;
    else if (
      (c >= 0x3040 && c <= 0x30ff) || // ひらがな・カタカナ
      (c >= 0x3400 && c <= 0x9fff) || // CJK 統合漢字
      (c >= 0xac00 && c <= 0xd7af) || // ハングル
      (c >= 0xf900 && c <= 0xfaff) ||
      (c >= 0xff00 && c <= 0xffef) // 全角記号
    )
      cjk++;
    else other++;
  }
  return Math.max(1, Math.round(ascii / 3.6 + cjk * 1.1 + other * 0.6));
}
