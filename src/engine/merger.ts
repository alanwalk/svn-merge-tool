import { loadMergeIgnores, resolveMergeIgnores, isMergeIgnored, isMergeIgnoreChange, revertMergeIgnores } from './merge-ignore.js';
import { existsSync } from 'node:fs';
import { svnUpdate, svnMerge, svnResolve, svnReadStatusAsync, svnCommit, svnMergedRevisions, isConflict, isChange, type StatusEntry, type StatusReadOptions } from './svn.js';
import { dirtyEntries, snapshotIgnored, changedIgnored, ignoredChangelist, pathKey, containsPath } from './workspace.js';
import { logError } from './run-log.js';
import { collectMergeNotification, planTargetedStatus, reconcileTargetedStatus, type MergeNotifications } from './merge-status.js';

export interface ConflictResult {
  path: string;
  tree: boolean;
  type?: 'tree' | 'text' | 'property';
  resolution: 'unresolved' | 'theirs-full' | 'working';
  reason?: string;
}

export interface MergeResult {
  branch: string;
  path: string;
  status: 'ready' | 'unchanged' | 'conflict' | 'error' | 'committed';
  changes: StatusEntry[];
  conflicts: ConflictResult[];
  message?: string;
  revisions?: string[];
  skippedRevisions?: string[];
  commitMessage?: string;
  mergeIgnores?: string[];
  ignoredSnapshot?: Record<string, string>;
}

const operations = {
  exists: existsSync, update: svnUpdate, merge: svnMerge,
  resolve: svnResolve, status: svnReadStatusAsync as (path: string, options?: StatusReadOptions) => StatusEntry[] | Promise<StatusEntry[]>, commit: svnCommit,
  merged: svnMergedRevisions,
};

export type MergeOverrides = Partial<typeof operations>;

export interface MergeBatchResult {
  revisions: string[];
  success: boolean;
  changes: StatusEntry[];
  conflicts: ConflictResult[];
  reverted: string[];
}

export interface MergeExecutionOptions {
  ignorePaths?: string[];
  allowDirty?: boolean;
  generatedLog?: string;
  singleRevision?: boolean;
  onBatch?: (batch: MergeBatchResult) => void;
}

interface MergeCheck {
  merged: boolean;
  finalBatch: boolean;
  notifications: MergeNotifications;
}

export function requestedRevisions(args: string[]): string[] {
  if (args[0] === '-c' && /^\d+(,\d+)*$/.test(args[1])) return [...new Set(args[1].split(','))];
  if (args[0] === '-r' && /^\d+:\d+$/.test(args[1])) {
    const [start, end] = args[1].split(':').map(Number);
    if (end > start && end - start <= 100000) return Array.from({ length: end - start }, (_, index) => String(start + index + 1));
  }
  throw new Error('仅支持正向数字版本合并');
}

export async function mergeBranch(
  branch: string, path: string, sourceUrl: string, revisions: string[],
  onLine: (line: string) => void, overrides: MergeOverrides = {}, options: MergeExecutionOptions = {},
): Promise<MergeResult> {
  const ops = { ...operations, ...overrides };
  const result: MergeResult = { branch, path, status: 'error', changes: [], conflicts: [] };
  const touchedIgnored = new Set<string>();
  let revertedPaths: string[] = [];
  let previousState: StatusEntry[] = [];
  const ordinaryOptions = { includeCleanChangelists: false };
  const recordLine = (line: string) => {
    // SVN update/merge notifications have four status columns followed by a path.
    if (/^[ ADUGCEBR]{4} /.test(line) && /[ADUGCEBR]/.test(line.slice(0, 4))) {
      const notified = line.slice(5).trim();
      for (const ignored of Object.keys(result.ignoredSnapshot ?? {})) {
        if (pathKey(notified) === ignored || (('ADR'.includes(line[0]) || line[3] === 'C') && containsPath(notified, ignored))) touchedIgnored.add(ignored);
      }
    }
    onLine(line);
  };
  const readFullStatus = async () => ({ state: await ops.status(path, ordinaryOptions) });

  const readStatusForResolution = async (mergeCheck?: MergeCheck): Promise<{ state: StatusEntry[]; protectedChanges?: string[] }> => {
    if (!mergeCheck || !mergeCheck.merged || mergeCheck.finalBatch || touchedIgnored.size) {
      return readFullStatus();
    }

    try {
      const protectedPaths = Object.keys(result.ignoredSnapshot ?? {});
      const targets = await planTargetedStatus(
        path, mergeCheck.notifications, previousState, result.mergeIgnores ?? [], protectedPaths,
      );
      if (!targets) return readFullStatus();

      const entries = await ops.status(path, { ...ordinaryOptions, targets });
      const state = reconcileTargetedStatus(previousState, targets, entries);
      if (!state) return readFullStatus();

      const protectedChanges = await changedIgnored(result.ignoredSnapshot ?? {});
      if (protectedChanges.length) return readFullStatus();
      return { state, protectedChanges };
    } catch (error) {
      logError('svn status/' + branch, error);
      return readFullStatus();
    }
  };

  // Resolve only newly encountered conflicts, never pre-existing conflicts.
  const resolveConflicts = async (mergeCheck?: MergeCheck) => {
    const ignores = result.mergeIgnores ?? [];
    let { state, protectedChanges } = await readStatusForResolution(mergeCheck);
    if (state.some(entry => isMergeIgnoreChange(entry, ignores))) {
      // A recursive revert must also protect clean changelist members below the affected paths.
      state = await ops.status(path, { ordinaryStatus: state });
      const reverted = await revertMergeIgnores(path, ignores, state, onLine, entry => revertedPaths.push(entry.path));
      if (reverted) state = await ops.status(path, ordinaryOptions);
      protectedChanges = undefined;
    }
    for (const changed of protectedChanges ?? await changedIgnored(result.ignoredSnapshot ?? {})) touchedIgnored.add(changed);
    const conflicts = state.filter(isConflict);
    for (const entry of conflicts) {
      if (entry.changelist === ignoredChangelist || pathKey(entry.path) in (result.ignoredSnapshot ?? {})) touchedIgnored.add(pathKey(entry.path));
    }
    for (const protectedPath of touchedIgnored) {
      if (!result.conflicts.some(entry => pathKey(entry.path) === protectedPath)) {
        result.conflicts.push({ path: protectedPath, tree: false, resolution: 'unresolved', reason: 'ignore-on-commit 文件被更新或合并触碰，需人工处理' });
      }
    }
    const attempted: ConflictResult[] = [];
    for (const entry of conflicts) {
      if (touchedIgnored.has(pathKey(entry.path))) continue;
      let type: ConflictResult['type'] = 'property';
      if (entry.treeConflict) type = 'tree';
      else if (entry.text === 'C') type = 'text';
      const detail: ConflictResult = { path: entry.path, tree: entry.treeConflict, type, resolution: 'unresolved' };
      result.conflicts.push(detail);
      attempted.push(detail);
      onLine(`解决${detail.tree ? '树' : '普通'}冲突: ${entry.path} (theirs-full)`);
      const resolved = await ops.resolve(entry.path, 'theirs-full', onLine);
      if (resolved) {
        detail.resolution = 'theirs-full';
      } else if (entry.treeConflict && entry.text !== 'C' && entry.property !== 'C') {
        onLine(`树冲突回退: ${entry.path} (accept working，保留工作副本状态)`);
        if (await ops.resolve(entry.path, 'working', onLine)) detail.resolution = 'working';
      }
    }

    // 中间版本沿用下一版的状态检查。结束时才需要解决冲突后的准确提交清单。
    const failed = attempted.some(detail => detail.resolution === 'unresolved');
    const lastStep = !mergeCheck || !mergeCheck.merged || mergeCheck.finalBatch;
    let unresolved = failed || touchedIgnored.size > 0;
    if (attempted.length && lastStep && !unresolved) {
      state = await ops.status(path, ordinaryOptions);
      const remaining = new Set(state.filter(isConflict).map(entry => entry.path));
      for (const detail of attempted) {
        if (remaining.has(detail.path)) detail.resolution = 'unresolved';
      }
      unresolved = remaining.size > 0;
    }
    previousState = state;
    result.changes = state.filter(entry => isChange(entry) && !isMergeIgnored(entry.path, result.mergeIgnores ?? []) && entry.changelist !== ignoredChangelist && !(pathKey(entry.path) in (result.ignoredSnapshot ?? {})));
    return unresolved;
  };
  try {
    if (!path || !ops.exists(path)) throw new Error(`路径不存在: ${path}`);
    result.mergeIgnores = options.ignorePaths ? resolveMergeIgnores(path, options.ignorePaths) : loadMergeIgnores(path);
    const initialState = await ops.status(path);
    const initial = initialState.filter(entry => !isMergeIgnored(entry.path, result.mergeIgnores!));
    const existing = initial.filter(isConflict);
    if (existing.length) {
      result.conflicts = existing.map(entry => ({ path: entry.path, tree: entry.treeConflict, resolution: 'unresolved' }));
      result.status = 'conflict';
      result.message = '已有冲突，跳过更新和合并';
      return result;
    }
    const dirty = dirtyEntries(initial).filter(entry => entry.text !== '?' || !options.generatedLog || !containsPath(entry.path, options.generatedLog));
    if (dirty.length && !options.allowDirty) throw new Error('工作副本不干净，请先处理:\n' + dirty.map(entry => entry.path).join('\n'));
    result.ignoredSnapshot = await snapshotIgnored(initialState);
    await revertMergeIgnores(path, result.mergeIgnores, initialState, onLine);
    onLine(`svn update ${path}`);
    const updated = await ops.update(path, recordLine);
    const updateConflicts = await resolveConflicts();
    if (!updated) throw new Error('update 失败，保留现场，不提交');
    if (updateConflicts) {
      result.status = 'conflict';
      result.message = '更新冲突未解决，未执行合并';
      return result;
    }
    const requested = requestedRevisions(revisions);
    const alreadyMerged = await ops.merged(sourceUrl, path, requested);
    result.revisions = requested.filter(revision => !alreadyMerged.has(revision));
    result.skippedRevisions = requested.filter(revision => alreadyMerged.has(revision));
    if (!result.revisions.length) {
      result.status = 'unchanged';
      result.message = '所选版本均已合并，跳过合并及提交';
      return result;
    }
    // Full merges can contain thousands of revisions; keep each command bounded.
    const batchSize = options.singleRevision || result.mergeIgnores.length ? 1 : 100;
    for (let offset = 0; offset < result.revisions.length; offset += batchSize) {
      const batchRevisions = result.revisions.slice(offset, offset + batchSize);
      const filteredArgs = ['-c', batchRevisions.join(',')];
      const conflictStart = result.conflicts.length;
      revertedPaths = [];
      const notifications: MergeNotifications = { paths: new Map(), textPaths: new Set(), sawChange: false };
      const finalBatch = offset + batchSize >= result.revisions.length;
      onLine(`svn merge ${filteredArgs.join(' ')} ${sourceUrl}`);
      let merged: boolean;
      try {
        merged = await ops.merge(sourceUrl, filteredArgs, path, (line, stream, rawLine) => {
          recordLine(line);
          collectMergeNotification(path, notifications, line, stream, rawLine);
        });
      } catch (error) {
        logError(`合并/${branch}`, error);
        await resolveConflicts({ merged: false, finalBatch, notifications });
        throw error;
      }
      const unresolved = await resolveConflicts({ merged, finalBatch, notifications });
      options.onBatch?.({ revisions: batchRevisions, success: merged && !unresolved,
        changes: result.changes, conflicts: result.conflicts.slice(conflictStart), reverted: revertedPaths });
      if (!merged) throw new Error('merge 失败，可能仅部分合并，不提交');
      if (unresolved) { result.status = 'conflict'; return result; }
    }
    result.status = result.changes.length ? 'ready' : 'unchanged';
  } catch (error) {
    logError(`合并/${branch}`, error);
    result.status = 'error';
    result.message = error instanceof Error ? error.message : String(error);
  }
  return result;
}

export async function checkProtected(result: MergeResult, report: (line: string) => void): Promise<boolean> {
  const changed = await changedIgnored(result.ignoredSnapshot ?? {});
  for (const path of changed) {
    if (!result.conflicts.some(conflict => pathKey(conflict.path) === path)) {
      result.conflicts.push({ path, tree: false, resolution: 'unresolved', reason: 'ignore-on-commit 文件在合并后变化，需人工处理' });
    }
  }
  if (changed.length) {
    result.status = 'conflict';
    result.message = 'ignore-on-commit 文件发生变化，不自动提交';
    report(`${result.branch}: ${result.message}\n${changed.join('\n')}`);
  }
  return changed.length > 0;
}

/** Called only after the orchestrator confirms the complete batch summary. */
export async function commitBranch(result: MergeResult, message: string, report: (line: string) => void, overrides: MergeOverrides = {}, options: { refreshIgnores?: boolean } = {}): Promise<void> {
  if (result.status !== 'ready') return;
  const ops = { ...operations, ...overrides };
  try {
    if (await checkProtected(result, report)) return;
    const currentIgnores = options.refreshIgnores === false ? [] : loadMergeIgnores(result.path);
    const commitIgnores = [...(result.mergeIgnores ?? []), ...currentIgnores];
    result.mergeIgnores = commitIgnores;
    let state = await ops.status(result.path);
    const reverted = await revertMergeIgnores(result.path, commitIgnores, state, report);
    if (reverted) state = await ops.status(result.path);
    if (state.some(isConflict)) {
      result.status = 'conflict';
      result.message = '提交前检测到未解决冲突，跳过提交';
      report(`${result.branch}: ${result.message}`);
      return;
    }
    const changes = state.filter(entry => isChange(entry) && !isMergeIgnored(entry.path, commitIgnores) && entry.changelist !== ignoredChangelist && !(pathKey(entry.path) in (result.ignoredSnapshot ?? {})));
    const planned = new Set(result.changes.map(entry => pathKey(entry.path)));
    if (changes.some(entry => !planned.has(pathKey(entry.path)))) throw new Error('提交前发现计划外本地修改，请先处理');
    const ignored = [...commitIgnores, ...Object.keys(result.ignoredSnapshot ?? {}), ...state.filter(entry => entry.changelist === ignoredChangelist).map(entry => entry.path)];
    if (changes.some(entry => 'ADR'.includes(entry.text) && ignored.some(path => containsPath(entry.path, path)))) {
      throw new Error('目录结构变更包含 ignore-on-commit 文件，需人工处理');
    }
    if (!changes.length) {
      result.status = 'unchanged';
      result.message = '没有可提交变更（已排除 ignore-on-commit）';
      return;
    }
    report(`${result.branch}: svn commit`);
    const ok = await ops.commit(result.path, result.commitMessage ?? message, report, changes.map(entry => entry.path));
    result.status = ok ? 'committed' : 'error';
    result.message = ok ? '提交成功' : '提交失败，保留工作副本变更';
    report(`${result.branch}: ${result.message}`);
  } catch (error) {
    logError(`提交/${result.branch}`, error);
    result.status = 'error';
    result.message = String(error);
    report(`${result.branch}: ${result.message}`);
  }
}
