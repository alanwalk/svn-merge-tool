import { Logger } from './logger';
import { mergeBranch, withLogSink, type ConflictResult } from './engine/index.js';
import { ConflictInfo, MergeOptions, MergeSummary, RevisionMergeResult } from './types';
import { isDir } from './utils';

function conflictInfo(conflict: ConflictResult): ConflictInfo {
  const type = conflict.type ?? (conflict.tree ? 'tree' : 'text');
  return { path: conflict.path, type, resolution: conflict.resolution, isDirectory: isDir(conflict.path), ignored: false };
}

/** Interactive CLI presentation of the same single-working-copy merge engine. */
export async function run(options: MergeOptions, logger: Logger): Promise<MergeSummary> {
  const { workspace, fromUrl, revisions, ignorePaths = [], verbose = false } = options;
  const results: RevisionMergeResult[] = [];
  const showProgress = (line: string) => {
    if (verbose) {
      console.log(line);
      return;
    }
    if (line.startsWith('svn update ')) {
      console.log('Updating workspace...');
    } else if (/^(At revision |Updated to revision |svn:|Skipped\b|Warning:|Error:|\[错误\]|警告|错误)/i.test(line)) {
      console.log(line);
    }
  };
  const execution = await withLogSink((context, message) => logger.log(`[${context}] ${message}`), () =>
    mergeBranch(workspace, workspace, fromUrl, ['-c', revisions.join(',')], showProgress, {}, {
      ignorePaths, allowDirty: options.allowDirty, generatedLog: logger.getLogPath(), singleRevision: true,
      onBatch(batch) {
        const revision = Number(batch.revisions[0]);
        results.push({
          revision,
          success: batch.success,
          conflicts: batch.conflicts.map(conflictInfo),
          reverted: batch.reverted.map(path => ({ path, isDirectory: isDir(path) })),
          modified: batch.changes.map(entry => ({ path: entry.path, isDirectory: isDir(entry.path) })),
        });
        const label = `[${results.length}/${revisions.length}] r${revision}`;
        const details: string[] = [];
        const unresolved = batch.conflicts.filter(entry => entry.resolution === 'unresolved').length;
        const resolved = batch.conflicts.length - unresolved;
        if (resolved) {
          const onlyTrees = batch.conflicts.every(entry => entry.tree);
          const kind = onlyTrees ? 'tree conflict' : 'conflict';
          details.push(`${resolved} ${kind}${resolved === 1 ? '' : 's'} resolved`);
        }
        if (unresolved) details.push(`${unresolved} unresolved`);
        const status = batch.success ? '✓' : 'FAILED';
        const progress = [`${label} ${status}`, ...details].join('  ');
        console.log(progress);
        logger.log(progress);
      },
    }));

  // Preserve update conflicts as well as conflicts reported by individual merge batches.
  const recorded = new Set(results.flatMap(result => result.conflicts.map(conflict => conflict.path)));
  const earlierConflicts = execution.conflicts.filter(conflict => !recorded.has(conflict.path)).map(conflictInfo);
  const attempted = new Set(results.map(result => result.revision));
  const skipped = new Set(execution.skippedRevisions?.map(Number) ?? []);
  if (execution.status === 'error' || execution.status === 'conflict') {
    for (const revision of revisions) {
      if (!attempted.has(revision) && !skipped.has(revision)) {
        results.push({ revision, success: false, conflicts: [], reverted: [], modified: [], errorMessage: execution.message ?? 'Merge stopped' });
      }
    }
    const failed = results.find(result => !result.success);
    if (failed && execution.message) failed.errorMessage = execution.message;
  }
  if (earlierConflicts.length && results.length) results[0].conflicts.push(...earlierConflicts);
  const succeeded = results.filter(result => result.success && !result.conflicts.length).length;
  const withConflicts = results.filter(result => result.success && result.conflicts.length).length;
  const failed = results.filter(result => !result.success).length;
  return { total: revisions.length, succeeded, withConflicts, failed, results, execution };
}
