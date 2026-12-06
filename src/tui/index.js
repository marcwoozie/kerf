import { render } from 'ink';
import { html } from './ui.js';
import { App } from './app.js';
import { hasApiCredentials } from '../tokens.js';

// 全画面（代替スクリーン）で起動し、終了したら元の画面に戻す
export async function runTui({ project, t, exact = false, model, days = 30, autofix = false, config = {} }) {
  const instance = render(html`<${App} project=${project} t=${t} exact=${exact} model=${model} days=${days} autofix=${autofix} config=${config} exactAvailable=${hasApiCredentials()} />`, {
    alternateScreen: true,
    exitOnCtrlC: true,
  });
  await instance.waitUntilExit();
}
