import { spawn } from 'child_process';
import { mkdtempSync, writeFileSync, unlinkSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { XMLParser, XMLValidator } from 'fast-xml-parser';

import { createSvnLineReader, decodeSvnOutput } from './encoding.js';
import { logEvent, logError, logSvnCommand } from './run-log.js';

// ── low-level ─────────────────────────────────────────────────────────

export type SvnLineCallback = (line: string, stream?: 'stdout' | 'stderr', rawLine?: string) => void;

/** Run an SVN command, stream each output line to `onLine`. Returns true on exit 0. */
export function svnExec(
  args: string[],
  onLine: SvnLineCallback,
): Promise<boolean> {
  return new Promise(resolve => {
    const context = logSvnCommand(args);
    // stdout/stderr must not share partial lines or multibyte characters.
    const reader = (stream: 'stdout' | 'stderr') => createSvnLineReader(line => {
      logEvent(`${context} ${stream}`, line);
      const displayLine = line.trimEnd();
      if (displayLine) onLine(displayLine, stream, line);
    }, true);
    const stdout = reader('stdout');
    const stderr = reader('stderr');

    let proc: ReturnType<typeof spawn>;
    try {
      proc = spawn('svn', args);
    } catch (error) {
      logError(context, error);
      onLine('[错误] 找不到 svn 命令，请确认已安装并在 PATH 中');
      resolve(false);
      return;
    }

    proc.stdout?.on('data', (d: Buffer) => stdout.write(d));
    proc.stderr?.on('data', (d: Buffer) => stderr.write(d));
    proc.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      stdout.end();
      stderr.end();
      logEvent(context, `结束 exitCode=${code} signal=${signal ?? '-'}`);
      resolve(code === 0);
    });
    proc.on('error', error => {
      logError(context, error);
      onLine('[错误] 找不到 svn 命令，请确认已安装并在 PATH 中');
      resolve(false);
    });
  });
}

export interface StatusEntry {
  path: string;
  text: string;
  property: string;
  treeConflict: boolean;
  changelist?: string;
}

export function isConflict(entry: StatusEntry): boolean {
  return entry.text === 'C' || entry.property === 'C' || entry.treeConflict;
}

export function isChange(entry: StatusEntry): boolean {
  return 'MADRC!~'.includes(entry.text) || 'MC'.includes(entry.property) || entry.treeConflict;
}



export interface StatusReadOptions {
  includeCleanChangelists?: boolean;
  // Reuse the immediately preceding ordinary scan of this path before any mutation.
  ordinaryStatus?: StatusEntry[];
  // Explicit versioned paths for a non-recursive ordinary status check.
  targets?: string[];
}

export async function svnReadStatusAsync(path: string, options: StatusReadOptions = {}): Promise<StatusEntry[]> {
  if (options.targets) {
    if (!options.targets.length || options.ordinaryStatus || options.includeCleanChangelists !== false) {
      throw new Error('局部状态检查必须指定普通状态和有效目标路径');
    }
    const targets = options.targets.map(target => `${target}@`);
    const output = await svnCapture(['status', '--xml', '--ignore-externals', '--depth', 'empty', '--', ...targets], { rejectStderr: true });
    return parseStatusXml(output, options.targets);
  }
  const ordinary = options.ordinaryStatus ?? parseStatusXml(await svnCapture(['status', '--xml', '--ignore-externals', path]));
  if (options.includeCleanChangelists === false) return ordinary;
  // Include clean changelist members too: an incoming change must not silently commit them.
  const ignored = parseStatusXml(await svnCapture(['status', '--xml', '--verbose', '--ignore-externals', '--changelist', 'ignore-on-commit', path]));
  return [...new Map([...ordinary, ...ignored].map(entry => [entry.path, entry])).values()];
}

export async function svnCapture(args: string[], options: { rejectStderr?: boolean } = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const context = logSvnCommand(args);
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    const child = spawn('svn', args);
    const stdoutLog = createSvnLineReader(line => logEvent(`${context} stdout`, line), true);
    const stderrLog = createSvnLineReader(line => logEvent(`${context} stderr`, line), true);
    child.stdout.on('data', chunk => {
      stdout.push(chunk);
      stdoutLog.write(chunk);
    });
    child.stderr.on('data', chunk => {
      stderr.push(chunk);
      stderrLog.write(chunk);
    });
    child.on('error', error => {
      logError(context, error);
      reject(error);
    });
    child.on('close', (code, signal) => {
      stdoutLog.end();
      stderrLog.end();
      logEvent(context, `结束 exitCode=${code} signal=${signal ?? '-'}`);
      if (code === 0 && !(options.rejectStderr && stderr.length)) resolve(decodeSvnOutput(Buffer.concat(stdout)));
      else reject(new Error(`svn ${args[0]} 失败: ${decodeSvnOutput(Buffer.concat(stderr))}`));
    });
  });
}

export function parseStatusXml(xml: string, expectedTargets?: string[]): StatusEntry[] {
  if (XMLValidator.validate(xml) !== true) throw new Error('SVN status XML 无效');
  const parsed = new XMLParser({ ignoreAttributes: false, parseTagValue: false, trimValues: false,
    isArray: name => ['target', 'entry', 'changelist'].includes(name),
  }).parse(xml);
  if (!parsed.status) throw new Error('SVN status 节点缺失');
  if (expectedTargets) {
    const targetKey = (path: string) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
    const reported: Array<{ '@_path'?: string }> = parsed.status.target ?? [];
    if (reported.some(target => typeof target['@_path'] !== 'string')) throw new Error('SVN 局部 status 返回无效目标路径');
    const keys = new Set(reported.map(target => targetKey(target['@_path']!)));
    if (keys.size !== expectedTargets.length || expectedTargets.some(path => !keys.has(targetKey(path)))) {
      throw new Error('SVN 局部 status 未完整返回请求的目标路径');
    }
  }
  const codes: Record<string, string> = { normal: ' ', none: ' ', modified: 'M', added: 'A', deleted: 'D', replaced: 'R',
    conflicted: 'C', missing: '!', obstructed: '~', unversioned: '?', ignored: 'I', external: 'X', incomplete: '!' };
  const entries: StatusEntry[] = [];
  interface StatusNode {
    entry?: Array<{ '@_path': string; 'wc-status'?: Record<string, string> }>;
    target?: StatusNode[];
    changelist?: Array<StatusNode & { '@_name': string }>;
  }
  const visit = (node: StatusNode, changelist?: string) => {
    for (const entry of node.entry ?? []) {
      const state = entry['wc-status'];
      if (!state) {
        if (expectedTargets) throw new Error('SVN 局部 status 缺少 wc-status 节点');
        continue;
      }
      entries.push({ path: entry['@_path'], text: codes[state['@_item']] ?? '~',
        property: codes[state['@_props']] ?? ' ', treeConflict: state['@_tree-conflicted'] === 'true', changelist });
    }
    for (const target of node.target ?? []) visit(target, changelist);
    for (const list of node.changelist ?? []) visit(list, list['@_name']);
  };
  visit(parsed.status);
  return entries;
}

export async function svnMergedRevisions(source: string, target: string, revisions: string[]): Promise<Set<string>> {
  if (!revisions.length) return new Set();
  const sorted = [...revisions].sort((a, b) => Number(a) - Number(b));
  const merged = await svnCapture(['mergeinfo', '--non-interactive', '--show-revs', 'merged',
    '-r', `${sorted[0]}:${sorted.at(-1)}`, source, target]);
  // Revision eligibility is determined by the branch root mergeinfo.
  return new Set(merged.split(/\r?\n/).filter(line => /^r\d+$/.test(line.trim()))
    .map(line => line.trim().slice(1)));
}

export const svnUpdate = (path: string, onLine: SvnLineCallback) =>
  svnExec(['update', '--non-interactive', '--accept', 'postpone', path], onLine);

export const svnMerge = (srcUrl: string, revArgs: string[], tgtPath: string, onLine: SvnLineCallback) =>
  svnExec(['merge', '--non-interactive', '--accept', 'postpone', ...revArgs, srcUrl, tgtPath], onLine);

export const svnResolve = (path: string, accept: 'theirs-full' | 'working', onLine: SvnLineCallback) =>
  svnExec(['resolve', '--non-interactive', '--accept', accept, '--depth', 'empty', '--', `${path}@`], onLine);

export async function svnCommit(path: string, message: string, onLine: (l: string) => void, targets?: string[]): Promise<boolean> {
  const directory = mkdtempSync(join(tmpdir(), 'svn-merge-message-'));
  const file = join(directory, 'message.txt');
  const targetsFile = join(directory, 'targets.txt');
  try {
    if (targets?.length === 0) return true;
    logEvent('提交', `工作副本: ${path}\n提交路径: ${JSON.stringify(targets ?? [path])}\n提交信息:\n${message}`);
    writeFileSync(file, message, 'utf8');
    if (targets) {
      if (targets.some(target => /[\r\n]/.test(target))) throw new Error('提交路径包含换行，无法安全提交');
      writeFileSync(targetsFile, targets.map(target => `${target}@`).join('\n'), 'utf8');
    }
    return await svnExec(['commit', ...(targets ? ['--targets', targetsFile, '--depth', 'empty'] : [path]),
      '--file', file, '--encoding', 'UTF-8', '--keep-changelists'], onLine);
  } finally {
    for (const temporary of [file, targetsFile]) {
      try { unlinkSync(temporary); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    rmdirSync(directory);
  }
}
