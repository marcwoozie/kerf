import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { kerfHome } from './paths.js';
import { sha256 } from './fsutil.js';

export const DEFAULT_MODEL = 'claude-opus-5-5';

// オフライン推定。Claude のトークナイザは公開されていないので、文字種ごとの経験則で近似する。
// 英文・コードは約 3.6 文字/トークン、CJK は約 1.1 トークン/文字。正確な値は --exact で count_tokens API を使う。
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

const cacheFile = () => path.join(kerfHome(), 'cache', 'exact-tokens.json');

async function loadCache() {
  try {
    return JSON.parse(await fs.readFile(cacheFile(), 'utf8'));
  } catch {
    return {};
  }
}

async function saveCache(cache) {
  await fs.mkdir(path.dirname(cacheFile()), { recursive: true });
  await fs.writeFile(cacheFile(), JSON.stringify(cache));
}

export function hasApiCredentials() {
  return Boolean(process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN);
}

// count_tokens API で正確に数える。メッセージの枠分のオーバーヘッドは基準テキストとの差分で除く。
// SDK は依存に含めず、使う人だけが入れる。npm i -g で入れたものは ESM の import では見つからないので、
// グローバルの node_modules（npm root -g）からも探す
export async function loadSdk({ globalRoot } = {}) {
  const pick = (m) => m?.default?.default ?? m?.default ?? m?.Anthropic ?? null;
  try {
    return pick(await import('@anthropic-ai/sdk'));
  } catch {}
  try {
    const root = globalRoot || execFileSync('npm', ['root', '-g'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const entry = createRequire(path.join(root, 'kerf-resolve.js')).resolve('@anthropic-ai/sdk');
    return pick(await import(pathToFileURL(entry).href));
  } catch {
    return null;
  }
}

export async function exactCounter(model = DEFAULT_MODEL) {
  const Anthropic = await loadSdk();
  if (!Anthropic) throw new Error('SDK_MISSING');
  const client = new Anthropic();
  const cache = await loadCache();
  const count = async (text) =>
    (await client.messages.countTokens({ model, messages: [{ role: 'user', content: text }] })).input_tokens;
  const baseKey = `${model}:__base__`;
  if (cache[baseKey] === undefined) cache[baseKey] = (await count('.')) - 1;
  const base = cache[baseKey];
  let dirty = false;
  return {
    async count(text) {
      if (!text.trim()) return 0;
      const key = `${model}:${sha256(text)}`;
      if (cache[key] === undefined) {
        cache[key] = Math.max(0, (await count(text)) - base);
        dirty = true;
      }
      return cache[key];
    },
    async flush() {
      if (dirty) await saveCache(cache);
    },
  };
}
