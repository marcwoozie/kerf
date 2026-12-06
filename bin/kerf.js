#!/usr/bin/env node
// TUI の依存（Ink 8 / string-width）は正規表現の v フラグを使うため Node 22 以上が必要。
// 古い Node だと import 時に SyntaxError になるので、読み込む前に確かめる。
const major = Number(process.versions.node.split('.')[0]);
if (major < 22) {
  const { translator, detectLang } = await import('../src/i18n.js');
  const langArg = process.argv.indexOf('--lang');
  const t = translator(detectLang(langArg >= 0 ? process.argv[langArg + 1] : undefined));
  console.error(t('cli.nodeTooOld', { version: process.versions.node }));
  process.exit(1);
}

const { main } = await import('../src/cli.js');
main(process.argv.slice(2)).catch((e) => {
  console.error(e?.message === 'SDK_MISSING' ? 'kerf: --exact needs @anthropic-ai/sdk (npm i -g @anthropic-ai/sdk)' : e);
  process.exitCode = 1;
});
