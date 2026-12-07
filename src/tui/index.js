import { render } from 'ink';
import { html } from './ui.js';
import { App } from './app.js';

// 全画面（代替スクリーン）で起動し、終了したら元の画面に戻す
export async function runTui({ project, t, days = 30, autofix = false, config = {} }) {
  const instance = render(html`<${App} project=${project} t=${t} days=${days} autofix=${autofix} config=${config} />`, {
    alternateScreen: true,
    exitOnCtrlC: true,
  });
  await instance.waitUntilExit();
}
