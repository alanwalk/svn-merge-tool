import { existsSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { resolve, join, isAbsolute } from 'node:path';
import { loadConfig } from '../config.js';
import { readRc } from '../updater.js';
import { containsPath, pathKey, assertCleanupPath, ignoredChangelist, deleteUnversioned } from './workspace.js';
import { svnCapture, isChange, isConflict, type StatusEntry } from './svn.js';

export function loadMergeIgnores(root: string): string[] {
  const file = ['svnmerge.yaml', 'svnmerge.yml'].map(name => join(root, name)).find(existsSync);
  const projectIgnores = file ? loadConfig(file).ignore ?? [] : [];
  return resolveMergeIgnores(root, [...globalMergeIgnores(root), ...projectIgnores]);
}

export function globalMergeIgnores(root: string): string[] {
  // An absolute global rule can belong to another working copy.
  return readRc(true).globalIgnore.filter(path => !isAbsolute(path) || containsPath(root, path));
}
export function resolveMergeIgnores(root: string, ignores: string[]): string[] {
  return [...new Set<string>(ignores.map((item: string) => {
    const path = resolve(root, item.trim().replace(/\\/g, '/'));
    if (!containsPath(root, path) || pathKey(path) === pathKey(root) || containsPath(join(root, '.svn'), path)) throw new Error(`ignore 路径超出允许范围: ${item}`);
    return path;
  }))];
}

export const isMergeIgnored = (path: string, ignores: string[]) => ignores.some(ignore => containsPath(ignore, path));

export function isMergeIgnoreChange(entry: StatusEntry, ignores: string[]): boolean {
  return isMergeIgnored(entry.path, ignores) && (isChange(entry) || isConflict(entry));
}

export async function revertMergeIgnores(root: string, ignores: string[], state: StatusEntry[], onLine: (line: string) => void, onReverted?: (entry: StatusEntry) => void): Promise<boolean> {
  if (!ignores.length) return false;
  const protectedPaths = state.filter(entry => entry.changelist === ignoredChangelist || entry.text === 'X').map(entry => entry.path);
  const reverted: string[] = [];
  for (const entry of [...state].sort((a, b) => a.path.length - b.path.length)) {
    if (!isMergeIgnoreChange(entry, ignores) || reverted.some(parent => containsPath(parent, entry.path))) continue;
    await assertCleanupPath(root, entry.path);
    if (protectedPaths.some(path => containsPath(entry.path, path) || containsPath(path, entry.path))) throw new Error(`ignore 规则涉及受保护路径，需人工处理: ${entry.path}`);
    const stat = await lstat(entry.path).catch(error => { if (error.code !== 'ENOENT') throw error; return undefined; });
    if (stat?.isSymbolicLink()) throw new Error(`ignore 路径是目录链接或符号链接，需人工处理: ${entry.path}`);
    // Recursive revert also restores children of deleted/replaced directories.
    await svnCapture(['revert', '--depth', 'infinity', '--', `${entry.path}@`]);
    if (entry.text === 'A' && existsSync(entry.path)) await deleteUnversioned(root, entry.path, protectedPaths);
    reverted.push(entry.path);
    onReverted?.(entry);
    onLine(`已忽略并恢复: ${entry.path}`);
  }
  return reverted.length > 0;
}
