import os from 'node:os';
import path from 'node:path';

export function claudeHome() {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

export function kerfHome() {
  return process.env.KERF_HOME || path.join(os.homedir(), '.kerf');
}

export function homeDir() {
  return process.env.KERF_HOME_DIR || os.homedir();
}

// Claude Code はプロジェクトパスの英数字以外を "-" に置き換えたものをディレクトリ名に使う
export function projectSlug(dir) {
  return path.resolve(dir).replace(/[^a-zA-Z0-9]/g, '-');
}

// 組織で配布される managed policy の CLAUDE.md
export function managedMemoryPath() {
  if (process.env.KERF_MANAGED_MEMORY) return process.env.KERF_MANAGED_MEMORY;
  switch (process.platform) {
    case 'darwin':
      return '/Library/Application Support/ClaudeCode/CLAUDE.md';
    case 'win32':
      return 'C:\\Program Files\\ClaudeCode\\CLAUDE.md';
    default:
      return '/etc/claude-code/CLAUDE.md';
  }
}

export function tildify(p) {
  const h = homeDir();
  return p.startsWith(h + path.sep) ? '~' + p.slice(h.length) : p;
}

export function expandTilde(p) {
  return p.startsWith('~/') ? path.join(homeDir(), p.slice(2)) : p;
}
