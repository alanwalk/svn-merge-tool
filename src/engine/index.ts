export { mergeBranch, commitBranch, checkProtected } from './merger.js';
export type { MergeResult, ConflictResult, MergeOverrides, MergeExecutionOptions } from './merger.js';
export { loadMergeIgnores, isMergeIgnored } from './merge-ignore.js';
export { cleanWorkspace, dirtyEntries, assertCleanupPath, pathKey } from './workspace.js';
export { withLogSink } from './run-log.js';
export type { LogSink } from './run-log.js';
export { svnUpdate, svnMerge, svnResolve, svnCommit } from './svn.js';

export const engineApiVersion = 1;
