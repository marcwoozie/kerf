import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { render } from 'ink-testing-library';
import { makeFixture } from './helpers.js';
import { html } from '../src/tui/ui.js';
import { App } from '../src/tui/app.js';
import { translator, loadLocale } from '../src/i18n.js';

let fx;
before(async () => {
  fx = await makeFixture();
});
after(async () => {
  await fx.cleanup();
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return true;
    await sleep(25);
  }
  return false;
}

test('every translation key used in the source exists in en.json', async () => {
  const en = loadLocale('en');
  const files = ['src/cli.js', 'src/tui/app.js'];
  const missing = [];
  for (const f of files) {
    const src = await fs.readFile(path.join(import.meta.dirname, '..', f), 'utf8');
    for (const m of src.matchAll(/\bt\('([a-zA-Z0-9_.]+)'/g)) if (!(m[1] in en)) missing.push(`${f}: ${m[1]}`);
  }
  assert.deepEqual(missing, []);
});

test('TUI renders, navigates and reviews a trash before writing', async () => {
  const t = translator('en');
  const ui = render(html`<${App} project=${fx.project} t=${t} exactAvailable=${false} />`);
  assert.ok(await until(() => ui.lastFrame().includes('Startup context')), ui.lastFrame());
  assert.match(ui.lastFrame(), /Suggestions/);
  assert.match(ui.lastFrame(), /old-thing unused for 30 days/);

  // やることの old-thing を選び、x で無視 → もう一度 x で戻す
  for (let i = 0; i < 8 && !/▌[^\n]*old-thing/.test(ui.lastFrame()); i++) {
    ui.stdin.write('j');
    await sleep(40);
  }
  assert.match(ui.lastFrame(), /▌[^\n]*old-thing/);
  ui.stdin.write('x');
  assert.ok(await until(() => ui.lastFrame().includes('Ignored')), ui.lastFrame());
  assert.match(ui.lastFrame(), /○[^\n]*old-thing/);
  for (let i = 0; i < 8 && !/▌[^\n]*old-thing/.test(ui.lastFrame()); i++) {
    ui.stdin.write('j');
    await sleep(40);
  }
  ui.stdin.write('x');
  assert.ok(await until(() => /●[^\n]*old-thing/.test(ui.lastFrame())), ui.lastFrame());

  // Enter でスキルタブの該当行へ移動し、そこで削除の確認画面を開く
  for (let i = 0; i < 8 && !/▌[^\n]*old-thing/.test(ui.lastFrame()); i++) {
    ui.stdin.write('k');
    await sleep(40);
  }
  ui.stdin.write('\r');
  assert.ok(await until(() => /Skills[\s\S]*▌[^\n]*old-thing/.test(ui.lastFrame()) && !ui.lastFrame().includes('Suggestions')), ui.lastFrame());
  ui.stdin.write('d');
  assert.ok(await until(() => ui.lastFrame().includes('Review changes')), ui.lastFrame());
  assert.match(ui.lastFrame(), /Moves to ~\/\.kerf\/trash/);

  // n で取り消せば何も起きない
  ui.stdin.write('n');
  assert.ok(await until(() => !ui.lastFrame().includes('Review changes')));
  await fs.access(path.join(fx.claude, 'skills', 'old-thing', 'SKILL.md'));

  // もう一度開いて y で書き込む
  ui.stdin.write('d');
  assert.ok(await until(() => ui.lastFrame().includes('Review changes')));
  ui.stdin.write('y');
  assert.ok(await until(() => ui.lastFrame().includes('Written')), ui.lastFrame());
  await assert.rejects(fs.access(path.join(fx.claude, 'skills', 'old-thing')));

  // 履歴タブから元に戻す
  ui.stdin.write('7');
  assert.ok(await until(() => ui.lastFrame().includes('Move to trash')), ui.lastFrame());
  ui.stdin.write('u');
  assert.ok(await until(() => ui.lastFrame().includes('Undo this change?')), ui.lastFrame());
  ui.stdin.write('y');
  assert.ok(await until(() => ui.lastFrame().includes('Undone')), ui.lastFrame());
  await fs.access(path.join(fx.claude, 'skills', 'old-thing', 'SKILL.md'));
  ui.unmount();
});

test('TUI shows Japanese labels', async () => {
  const ui = render(html`<${App} project=${fx.project} t=${translator('ja')} exactAvailable=${false} />`);
  assert.ok(await until(() => ui.lastFrame().includes('起動時コンテキスト')), ui.lastFrame());
  ui.unmount();
});

test('autofix: pick fixes, apply them together, compare and undo all', async () => {
  const t = translator('en');
  const skill = path.join(fx.claude, 'skills', 'old-thing', 'SKILL.md');
  const before = await fs.readFile(skill, 'utf8');
  const ui = render(html`<${App} project=${fx.project} t=${t} exactAvailable=${false} autofix />`);
  assert.ok(await until(() => ui.lastFrame().includes('Auto-fix')), ui.lastFrame());
  assert.match(ui.lastFrame(), /\[✓\][^\n]*hide skill[^\n]*old-thing/);
  assert.match(ui.lastFrame(), /After/);

  // まとめた差分を確認してから書き込む
  ui.stdin.write('\r');
  assert.ok(await until(() => ui.lastFrame().includes('Review changes')), ui.lastFrame());
  ui.stdin.write('y');
  assert.ok(await until(() => ui.lastFrame().includes('Result')), ui.lastFrame());
  assert.match(ui.lastFrame(), /Startup context\s+[\d,]+ → [\d,]+/);
  assert.match(await fs.readFile(skill, 'utf8'), /disable-model-invocation: true/);

  // 全部元に戻す
  ui.stdin.write('u');
  assert.ok(await until(() => ui.lastFrame().includes('Undo every change')), ui.lastFrame());
  ui.stdin.write('y');
  assert.ok(await until(() => ui.lastFrame().includes('Undone')), ui.lastFrame());
  assert.equal(await fs.readFile(skill, 'utf8'), before);
  ui.unmount();
});
