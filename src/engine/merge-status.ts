import { lstat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { isMergeIgnored } from './merge-ignore.js';
import { isChange, isConflict, type StatusEntry } from './svn.js';
import { assertCleanupPath, containsPath, ignoredChangelist, pathKey } from './workspace.js';

export interface MergeNotifications {
  paths: Map<string, string>;
  textPaths: Set<string>;
  sawChange: boolean;
  fallbackReason?: string;
}

const MAX_TARGETS = 128;
const MAX_TARGET_ARGUMENT_LENGTH = 16000;

function addNotificationPath(root: string, notifications: MergeNotifications, path: string, textChange: boolean): void {
  // SVN renders notifications relative to its process working directory when possible.
  const resolved = resolve(path);
  if (!path || path !== path.trim() || /[\x00-\x1f\x7f\uFFFD]/.test(path) ||
    !containsPath(root, resolved) || containsPath(join(root, '.svn'), resolved)) {
    notifications.fallbackReason = '通知路径无法安全确认';
    return;
  }
  const key = pathKey(resolved);
  notifications.paths.set(key, resolved);
  if (notifications.paths.size > MAX_TARGETS) notifications.fallbackReason = '局部路径数量超限';
  if (textChange) notifications.textPaths.add(key);
}

/** Only ordinary text/property updates and known mergeinfo headers are safe for a targeted scan. */
export function collectMergeNotification(root: string, notifications: MergeNotifications, line: string, stream?: 'stdout' | 'stderr', rawLine?: string): void {
  if (notifications.fallbackReason) return;
  if (stream === 'stderr' || (rawLine !== undefined && rawLine !== line)) {
    notifications.fallbackReason = '命令存在警告或路径输出不完整';
    return;
  }

  const header = /^--- (?:Merging r\d+(?: through r\d+)? into|Recording mergeinfo for merge of r\d+(?: through r\d+)? into|Eliding mergeinfo from) '(.+)':$/.exec(line);
  if (header) {
    addNotificationPath(root, notifications, header[1], false);
    return;
  }

  // Four SVN notification columns plus one separator. Structural changes,
  // conflicts, skips, external/unknown output and warnings require a full scan.
  const change = /^([ UG])([ UG]) {3}(.+)$/.exec(line);
  if (!change || (change[1] === ' ' && change[2] === ' ')) {
    notifications.fallbackReason = '存在冲突、结构变更或无法识别的合并输出';
    return;
  }
  notifications.sawChange = true;
  addNotificationPath(root, notifications, change[3], change[1] !== ' ');
}

export async function planTargetedStatus(
  root: string, notifications: MergeNotifications, previousState: StatusEntry[],
  ignores: string[], protectedPaths: string[],
): Promise<{ targets: string[] } | { reason: string }> {
  if (notifications.fallbackReason) return { reason: notifications.fallbackReason };
  if (!notifications.sawChange) return { reason: '没有可靠的文件变更通知' };
  if (previousState.some(entry => isConflict(entry) || 'ADR!~'.includes(entry.text))) {
    return { reason: '已有结构变更或冲突' };
  }

  const externalPaths = previousState.filter(entry => entry.text === 'X').map(entry => entry.path);
  const targets = new Map<string, string>();
  targets.set(pathKey(root), resolve(root));
  for (const entry of previousState.filter(isChange)) {
    targets.set(pathKey(entry.path), resolve(entry.path));
  }

  // Retain earlier changes and collect parents where mergeinfo properties may change.
  for (const path of notifications.paths.values()) {
    targets.set(pathKey(path), path);
    let parent = dirname(path);
    while (containsPath(root, parent)) {
      targets.set(pathKey(parent), parent);
      if (pathKey(parent) === pathKey(root)) break;
      parent = dirname(parent);
    }
  }

  const paths = [...targets.values()];
  if (paths.length > MAX_TARGETS || paths.reduce((length, path) => length + path.length + 5, 0) > MAX_TARGET_ARGUMENT_LENGTH) {
    return { reason: '局部路径数量或命令长度超限' };
  }

  try {
    for (const path of paths) {
      if (!containsPath(root, path) || isMergeIgnored(path, ignores) ||
        protectedPaths.some(protectedPath => containsPath(protectedPath, path)) ||
        externalPaths.some(external => containsPath(external, path))) {
        return { reason: '涉及忽略、受保护或外部工作副本路径' };
      }
      await assertCleanupPath(root, path, true);
      const info = await lstat(path);
      if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile()) ||
        (notifications.textPaths.has(pathKey(path)) && !info.isFile())) {
        return { reason: '文件类型或链接路径无法安全确认' };
      }
    }
  } catch {
    return { reason: '无法验证局部状态检查路径' };
  }
  return { targets: paths };
}

/** Replace the queried entries, including files that have returned to a clean state. */
export function reconcileTargetedStatus(previousState: StatusEntry[], targets: string[], entries: StatusEntry[]): StatusEntry[] | undefined {
  const targetKeys = new Set(targets.map(pathKey));
  if (entries.some(entry => !targetKeys.has(pathKey(entry.path)) || isConflict(entry) ||
    ![' ', 'M'].includes(entry.text) || ![' ', 'M'].includes(entry.property) || entry.changelist === ignoredChangelist)) {
    return;
  }
  const state = new Map(previousState.filter(entry => !targetKeys.has(pathKey(entry.path))).map(entry => [pathKey(entry.path), entry]));
  for (const entry of entries) state.set(pathKey(entry.path), entry);
  return [...state.values()];
}
