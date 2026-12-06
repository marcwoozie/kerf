import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const LOCALE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'locales');
export const FALLBACK = 'en';

export function availableLocales() {
  return fs
    .readdirSync(LOCALE_DIR)
    .filter((f) => f.endsWith('.json'))
    .map((f) => f.slice(0, -5))
    .sort();
}

const cache = new Map();
export function loadLocale(lang) {
  if (!cache.has(lang)) {
    try {
      cache.set(lang, JSON.parse(fs.readFileSync(path.join(LOCALE_DIR, `${lang}.json`), 'utf8')));
    } catch {
      cache.set(lang, null);
    }
  }
  return cache.get(lang);
}

// "ja_JP.UTF-8" や "en-US" を利用可能なロケールに寄せる
export function resolveLang(input) {
  if (!input) return null;
  const tag = String(input).split('.')[0].replace('_', '-');
  const avail = availableLocales();
  const lower = tag.toLowerCase();
  const exact = avail.find((l) => l.toLowerCase() === lower);
  if (exact) return exact;
  const base = lower.split('-')[0];
  return avail.find((l) => l.toLowerCase() === base || l.toLowerCase().startsWith(base + '-')) || null;
}

// macOS の表示言語（システム設定の「言語と地域」）。ターミナルは表示言語に関係なく
// LANG=en_US.UTF-8 を設定することが多いので、LANG より先に見る
export function macLanguage() {
  if (process.platform !== 'darwin' || process.env.KERF_NO_OS_LANG) return null;
  try {
    const out = execFileSync('defaults', ['read', '-g', 'AppleLanguages'], { encoding: 'utf8', timeout: 1000, stdio: ['ignore', 'pipe', 'ignore'] });
    return /"?([A-Za-z]{2,3}(?:-[A-Za-z0-9]+)*)"?/.exec(out.replace(/^\s*\(/, ''))?.[1] || null;
  } catch {
    return null;
  }
}

export function detectLang(explicit, configured) {
  const candidates = [explicit, process.env.KERF_LANG, configured, process.env.LC_ALL, process.env.LC_MESSAGES, macLanguage(), process.env.LANG];
  try {
    candidates.push(Intl.DateTimeFormat().resolvedOptions().locale);
  } catch {}
  for (const c of candidates) {
    if (!c || c === 'C' || c === 'POSIX') continue;
    const r = resolveLang(c);
    if (r) return r;
  }
  return FALLBACK;
}

export function format(str, vars = {}) {
  return str.replace(/\{(\w+)\}/g, (m, k) => (vars[k] !== undefined ? String(vars[k]) : m));
}

export function translator(lang) {
  const dict = loadLocale(lang) || {};
  const fallback = loadLocale(FALLBACK) || {};
  return (key, vars) => format(dict[key] ?? fallback[key] ?? key, vars);
}
