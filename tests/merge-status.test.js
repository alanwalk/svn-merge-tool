const assert = require('node:assert/strict');
const test = require('node:test');
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, relative } = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawnSync } = require('node:child_process');
const { mergeBranch, svnMerge, withLogSink } = require('../dist/engine/index.js');
const { svnReadStatusAsync, parseStatusXml } = require('../dist/engine/svn.js');
const { collectMergeNotification, planTargetedStatus, reconcileTargetedStatus } = require('../dist/engine/merge-status.js');

function notifications(root, lines) {
  const result = { paths: new Map(), textPaths: new Set(), sawChange: false };
  for (const line of lines) collectMergeNotification(root, result, ...line);
  return result;
}

test('unknown, skipped, conflict, structural, warning and unsafe notifications require a full scan', async () => {
  const root = mkdtempSync(join(tmpdir(), 'svnmerge-notifications-'));
  const file = join(root, 'file @ name.txt');
  writeFileSync(file, 'base');
  try {
    const normal = [[`--- Merging r5 into '${root}':`, 'stdout'], [`U    ${file}`, 'stdout'], [` U   ${root}`, 'stdout']];
    const safe = await planTargetedStatus(root, notifications(root, normal), [], [], []);
    assert.deepEqual(new Set(safe), new Set([root, file]));
    assert.throws(() => parseStatusXml('<status><changelist name="test"/></status>', [file]), /未完整返回/);
    assert.throws(() => parseStatusXml(`<status><target path="${file}"><entry path="${file}"></entry></target></status>`, [file]), /缺少 wc-status/);
    assert.deepEqual(parseStatusXml(`<status><target path="${file}"></target></status>`, [file]), []);

    const unsafeLines = [
      [`C    ${file}`, 'stdout'], [`A    ${file}`, 'stdout'], [`D    ${file}`, 'stdout'],
      [`R    ${file}`, 'stdout'], [`   C ${file}`, 'stdout'], [`Skipped '${file}'`, 'stdout'],
      ['Summary of conflicts:', 'stdout'], ['unknown SVN notification', 'stdout'],
      [`U    ${file}`, 'stderr'], [`U    ${file}`, 'stdout', `U    ${file} `],
      [`U    ${join(root, '..', 'outside.txt')}`, 'stdout'],
      [`U    ${join(root, '\ufffd.txt')}`, 'stdout'],
      [`U    ${join(root, 'missing.txt')}`, 'stdout'],
    ];
    for (const line of unsafeLines) {
      const result = await planTargetedStatus(root, notifications(root, [...normal, line]), [], [], []);
      assert.equal(result, undefined, `expected full scan for ${line.join(' ')}`);
    }
    assert.equal(await planTargetedStatus(root, notifications(root, []), [], [], []), undefined);
    assert.equal(await planTargetedStatus(root, notifications(root, normal), [], [file], []), undefined);
    assert.equal(await planTargetedStatus(root, notifications(root, normal), [], [], [file]), undefined);
    assert.equal(await planTargetedStatus(root, notifications(root, normal), [{ path: file, text: 'A', property: ' ', treeConflict: false }], [], []), undefined);
    const manyPaths = Array.from({ length: 129 }, (_, index) => [`U    ${join(root, `file${index}.txt`)}`, 'stdout']);
    assert.equal(await planTargetedStatus(root, notifications(root, manyPaths), [], [], []), undefined);

    const previous = [{ path: file, text: 'M', property: ' ', treeConflict: false }];
    assert.deepEqual(reconcileTargetedStatus(previous, [file], []), [], 'a clean path replaces its cached dirty state');
    for (const entry of [
      { ...previous[0], text: 'C' }, { ...previous[0], text: 'A' }, { ...previous[0], treeConflict: true },
      { ...previous[0], changelist: 'ignore-on-commit' }, { ...previous[0], path: join(root, 'unexpected') },
    ]) assert.equal(reconcileTargetedStatus(previous, [file], [entry]), undefined);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('targeted merge status matches full scans and exceptions trigger full scans', { timeout: 120000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'svnmerge-targeted-'));
  const run = (command, args) => {
    const result = spawnSync(command, args, { encoding: 'utf8', timeout: 30000, cwd: root });
    assert.equal(result.status, 0, `${command} ${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
    return result.stdout.trim();
  };
  const svn = (...args) => run('svn', ['--non-interactive', ...args]);
  try {
    const repo = join(root, 'repo');
    run('svnadmin', ['create', repo]);
    const url = pathToFileURL(repo).href;
    const seed = join(root, 'seed');
    mkdirSync(seed);
    for (const name of ['a @ file.txt', 'b.txt', 'ignored.txt', 'conflict.txt', 'second-conflict.txt', 'protected.txt']) writeFileSync(join(seed, name), 'base\n');
    svn('import', seed, `${url}/source`, '-m', 'initial');
    for (const branch of ['fast', 'full', 'fallback', 'protected', 'silent-protected', 'failed']) svn('copy', `${url}/source`, `${url}/${branch}`, '-m', 'branch');
    for (const branch of ['source', 'fast', 'full', 'fallback', 'protected', 'silent-protected', 'failed']) svn('checkout', `${url}/${branch}`, join(root, branch));
    for (const branch of ['fast', 'full']) {
      const workspace = join(root, branch);
      writeFileSync(join(workspace, 'conflict.txt'), 'branch content\n');
      writeFileSync(join(workspace, 'second-conflict.txt'), 'another branch change\n');
      svn('commit', workspace, '-m', 'diverge');
    }
    const protectedWorkspace = join(root, 'protected');
    svn('changelist', 'ignore-on-commit', join(protectedWorkspace, 'protected.txt'));
    const silentProtectedWorkspace = join(root, 'silent-protected');
    svn('changelist', 'ignore-on-commit', join(silentProtectedWorkspace, 'protected.txt'));
    const source = join(root, 'source');
    const commit = (file, contents) => {
      writeFileSync(join(source, file), contents);
      svn('commit', source, '-m', file);
      svn('update', source);
      return run('svnlook', ['youngest', repo]);
    };
    const revisions = [];
    revisions.push(commit('a @ file.txt', 'first\n'));
    revisions.push(commit('b.txt', 'second\n'));
    revisions.push(commit('a @ file.txt', 'base\n'));
    revisions.push(commit('ignored.txt', 'ignored incoming\n'));
    writeFileSync(join(source, 'second-conflict.txt'), 'second incoming\n');
    revisions.push(commit('conflict.txt', 'source conflict\n'));
    writeFileSync(join(source, 'added.txt'), 'new\n');
    svn('add', join(source, 'added.txt'));
    svn('commit', source, '-m', 'add file');
    svn('update', source);
    revisions.push(run('svnlook', ['youngest', repo]));
    revisions.push(commit('b.txt', 'final\n'));
    const protectedRevision = commit('protected.txt', 'protected incoming\n');
    const laterRevision = commit('b.txt', 'should not merge on protected branch\n');
    const initialHead = run('svnlook', ['youngest', repo]);

    const launch = async (branch, selected, overrides = {}) => {
      const lines = [], commands = [], batches = [];
      const result = await withLogSink((context, message) => {
        if (context.endsWith(' status') && message.startsWith('开始 svn ')) commands.push(JSON.parse(message.slice('开始 svn '.length)));
      }, () => mergeBranch(branch, join(root, branch), `${url}/source`, ['-c', selected.join(',')], line => lines.push(line), overrides, {
        ignorePaths: ['ignored.txt'], singleRevision: true,
        onBatch: batch => batches.push(batch),
      }));
      return { result, lines, commands, batches };
    };
    let conflictScans = 0;
    let mergingConflicts = false;
    const fast = await launch('fast', revisions, {
      merge: async (from, args, target, notify) => {
        mergingConflicts = args[1] === revisions[4];
        return svnMerge(from, args, target, notify);
      },
      status: async (path, options) => {
        if (mergingConflicts && !options?.targets) conflictScans++;
        return svnReadStatusAsync(path, options);
      },
    });
    assert.equal(conflictScans, 1, 'no extra scan after resolving intermediate conflicts');
    assert.deepEqual(fast.batches[4].conflicts.map(entry => entry.resolution), ['theirs-full', 'theirs-full']);
    assert.equal(readFileSync(join(root, 'fast/second-conflict.txt'), 'utf8'), 'second incoming\n');
    const full = await launch('full', revisions, {
      merge: async (from, args, target, notify) => {
        const ok = await svnMerge(from, args, target, notify);
        notify('unknown extra SVN output');
        return ok;
      },
    });
    assert.equal(fast.result.status, 'ready', JSON.stringify(fast.result));
    assert.equal(full.result.status, 'ready', JSON.stringify(full.result));
    const targeted = fast.commands.filter(args => args.includes('--depth') && args.includes('empty'));
    assert.equal(fast.commands.at(-1).at(-1), join(root, 'fast'));
    assert.ok(!fast.commands.at(-1).includes('--depth'));
    assert.equal(targeted.length, 3, fast.lines.join('\n'));
    assert.equal(full.commands.filter(args => args.includes('--depth')).length, 0);
    assert.ok(targeted[0].some(arg => arg.endsWith('a @ file.txt@')), 'peg revision-safe target path');
    const normalize = (branch, entries) => entries.map(entry => ({ ...entry, path: relative(join(root, branch), entry.path) }))
      .sort((a, b) => a.path.localeCompare(b.path));
    assert.deepEqual(normalize('fast', fast.result.changes), normalize('full', full.result.changes));
    assert.deepEqual(normalize('fast', fast.result.conflicts), normalize('full', full.result.conflicts));
    assert.ok(fast.batches[1].changes.some(entry => entry.path.endsWith('a @ file.txt')));
    assert.ok(!fast.batches[2].changes.some(entry => entry.path.endsWith('a @ file.txt')), 'clean path must be removed from the cached status');
    assert.ok(fast.batches[2].changes.some(entry => entry.path.endsWith('b.txt')), 'earlier changes must stay in cumulative status');
    for (const file of ['a @ file.txt', 'b.txt', 'ignored.txt', 'conflict.txt', 'added.txt']) {
      assert.deepEqual(readFileSync(join(root, 'fast', file)), readFileSync(join(root, 'full', file)));
    }
    assert.equal(readFileSync(join(root, 'fast/ignored.txt'), 'utf8'), 'base\n');
    assert.equal(readFileSync(join(root, 'fast/conflict.txt'), 'utf8'), 'source conflict\n');
    assert.equal(svn('propget', 'svn:mergeinfo', join(root, 'fast')), svn('propget', 'svn:mergeinfo', join(root, 'full')));

    let targetedAttempts = 0;
    const fallback = await launch('fallback', revisions.slice(0, 2), {
      status: async (path, options) => {
        if (options?.targets) {
          targetedAttempts++;
          throw new Error('simulated targeted scan failure');
        }
        return svnReadStatusAsync(path, options);
      },
    });
    assert.equal(targetedAttempts, 1);
    assert.equal(fallback.commands.length, 5, 'two initial reads, update, fallback and final scan');
    assert.equal(fallback.result.status, 'ready', JSON.stringify(fallback.result));
    assert.equal(readFileSync(join(root, 'fallback/b.txt'), 'utf8'), 'second\n');
    const failed = await launch('failed', revisions.slice(0, 2), {
      merge: async (from, args, target, notify) => {
        await svnMerge(from, args, target, notify);
        return false;
      },
    });
    assert.equal(failed.result.status, 'error');
    assert.equal(failed.commands.filter(args => args.includes('--depth')).length, 0);
    assert.ok(failed.result.changes.some(entry => entry.path.endsWith('a @ file.txt')));
    assert.equal(readFileSync(join(root, 'failed/b.txt'), 'utf8'), 'base\n');
    const protectedResult = await launch('protected', [protectedRevision, laterRevision]);
    assert.equal(protectedResult.result.status, 'conflict', JSON.stringify(protectedResult.result));
    assert.equal(protectedResult.commands.filter(args => args.includes('--depth')).length, 0);
    assert.equal(readFileSync(join(protectedWorkspace, 'b.txt'), 'utf8'), 'base\n');
    const silentProtected = await launch('silent-protected', revisions.slice(0, 2), {
      merge: async (from, args, target, notify) => {
        const merged = await svnMerge(from, args, target, notify);
        writeFileSync(join(target, 'protected.txt'), 'unreported local change\n');
        return merged;
      },
    });
    assert.equal(silentProtected.result.status, 'conflict', JSON.stringify(silentProtected.result));
    assert.equal(silentProtected.commands.filter(args => args.includes('--depth')).length, 1, 'fingerprint check must fall back after the targeted scan');
    assert.equal(readFileSync(join(silentProtectedWorkspace, 'b.txt'), 'utf8'), 'base\n');
    assert.equal(run('svnlook', ['youngest', repo]), initialHead, 'no merge may commit automatically');
    assert.ok(existsSync(join(root, 'fast/added.txt')));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('intermediate conflicts use one scan and only failed pure tree conflicts retry working', async () => {
  const root = join(tmpdir(), 'mock-merge');
  const tree = { path: join(root, 'tree'), treeConflict: true, text: ' ', property: ' ' };
  const mixed = { ...tree, path: join(root, 'mixed'), property: 'C' };
  const text = { ...tree, path: join(root, 'file'), treeConflict: false, text: 'C' };
  const retries = [];
  let merges = 0;
  let checks = 0;
  const ops = {
    exists: () => true,
    update: async () => true,
    merged: async () => new Set(),
    merge: async () => {
      merges++;
      return true;
    },
    status: () => {
      if (!merges) return [];
      checks++;
      return [tree, mixed, text];
    },
    resolve: async (path, accept) => {
      if (accept === 'working') retries.push(path);
      return accept === 'working';
    },
  };
  const options = { ignorePaths: [], singleRevision: true };
  const result = await mergeBranch('mock', root, 'source', ['-c', '1,2'], () => {}, ops, options);
  assert.equal(result.status, 'conflict', result.message);
  assert.equal(merges, 1);
  assert.equal(checks, 1);
  assert.deepEqual(retries, [tree.path]);
  assert.deepEqual(result.conflicts.map(entry => entry.resolution), ['working', 'unresolved', 'unresolved']);
});
