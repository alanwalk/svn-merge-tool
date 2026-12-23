import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { mergeBranch, withLogSink } from './index.js';

function emit(event: object): void {
  process.stdout.write(JSON.stringify(event) + '\n');
}

/** One JSON request on stdin; newline-delimited progress and result events on stdout. */
export async function managedMain(): Promise<void> {
  try {
    if (process.argv.length !== 3) throw new Error('--managed only accepts a JSON request on stdin');
    const request = JSON.parse(readFileSync(0, 'utf8'));
    if (!request || typeof request.workspace !== 'string' || !isAbsolute(request.workspace) ||
      typeof request.from !== 'string' || !request.from.trim() || request.from.startsWith('-') ||
      !Array.isArray(request.revisions) || !request.revisions.length ||
      request.revisions.some((revision: unknown) => typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision <= 0)) {
      throw new Error('Expected an absolute workspace, source URL, and non-empty positive integer revisions array');
    }
    const revisions = [...new Set<number>(request.revisions)].sort((a, b) => a - b);
    const result = await withLogSink((context, message) => emit({ type: 'log', context, message }), () =>
      mergeBranch(request.workspace, request.workspace, request.from, ['-c', revisions.join(',')],
        line => emit({ type: 'progress', line })));
    emit({ type: 'result', result });
    if (result.status === 'error' || result.status === 'conflict') process.exitCode = 1;
  } catch (error) {
    emit({ type: 'error', message: error instanceof Error ? error.message : String(error) });
    process.exitCode = 1;
  }
}
