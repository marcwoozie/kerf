import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export async function readText(p) {
  try {
    return await fs.readFile(p, 'utf8');
  } catch {
    return null;
  }
}

export async function exists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

export async function isDir(p) {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

export async function listDir(p) {
  try {
    return await fs.readdir(p, { withFileTypes: true });
  } catch {
    return [];
  }
}

export async function realpath(p) {
  try {
    return await fs.realpath(p);
  } catch {
    return path.resolve(p);
  }
}

// 指定拡張子のファイルを再帰的に集める（深さ制限・除外ディレクトリ付き）
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'vendor', '.venv', 'venv', '__pycache__', 'target', '.cache']);

export async function walk(dir, { match, maxDepth = 6, skipHidden = true } = {}) {
  const out = [];
  async function rec(d, depth) {
    if (depth > maxDepth) return;
    for (const ent of await listDir(d)) {
      if (skipHidden && ent.name.startsWith('.') && ent.name !== '.claude') continue;
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name)) continue;
        await rec(full, depth + 1);
      } else if (ent.isFile() && (!match || match(ent.name, full))) {
        out.push(full);
      }
    }
  }
  await rec(dir, 0);
  return out;
}

export function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

export function shortId(...parts) {
  return crypto.createHash('sha1').update(parts.join('\0')).digest('hex').slice(0, 12);
}

export async function writeFileAtomic(p, content) {
  const tmp = `${p}.kerf-${process.pid}-${Date.now()}.tmp`;
  await fs.writeFile(tmp, content, 'utf8');
  await fs.rename(tmp, p);
}
