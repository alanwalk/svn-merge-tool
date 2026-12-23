const assert = require('node:assert/strict');
const test = require('node:test');
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawnSync } = require('node:child_process');

test('managed entry applies project and global rules, never commits, and blocks protected touches', { timeout: 120000 }, () => {
  const root = mkdtempSync(join(tmpdir(), 'svnmerge-managed-'));
  const env = { ...process.env, HOME: root, USERPROFILE: root };
  const run = (command, args) => {
    const result = spawnSync(command, args, { encoding: 'utf8', timeout: 30000, env, cwd: root });
    assert.equal(result.status, 0, `${command} ${args.join(' ')}\n${result.stdout}\n${result.stderr}`);
    return result.stdout.trim();
  };
  const svn = (...args) => run('svn', ['--non-interactive', ...args]);
  const bin = resolve('bin/svn-merge-tool.js');
  try {
    writeFileSync(join(root, '.svnmergerc'), 'checkUpdate: false\ncopyToClipboard: false\nglobal-ignore: [global.txt]\n');
    const repo = join(root, 'repo');
    run('svnadmin', ['create', repo]);
    const url = pathToFileURL(repo).href;
    const seed = join(root, 'seed');
    mkdirSync(seed);
    for (const name of ['normal.txt', 'ignored.txt', 'global.txt', 'protected.txt']) writeFileSync(join(seed, name), 'base\n');
    svn('import', seed, `${url}/source`, '-m', 'initial');
    for (const branch of ['target', 'protected', 'standalone']) svn('copy', `${url}/source`, `${url}/${branch}`, '-m', 'branch');
    for (const branch of ['source', 'target', 'protected', 'standalone']) svn('checkout', `${url}/${branch}`, join(root, branch));
    for (const branch of ['target', 'protected']) {
      const workspace = join(root, branch);
      writeFileSync(join(workspace, 'svnmerge.yaml'), 'commit: true\nignore: [svnmerge.yaml, ignored.txt]\n');
      svn('changelist', 'ignore-on-commit', join(workspace, 'protected.txt'));
    }
    const standalone = join(root, 'standalone');
    const standaloneConfig = join(standalone, 'svnmerge.yaml');
    writeFileSync(standaloneConfig, 'commit: true\nignore: [svnmerge.yaml, ignored.txt]\n');
    svn('add', standaloneConfig);
    svn('commit', standaloneConfig, '-m', 'standalone config');
    const source = join(root, 'source');
    for (const name of ['normal.txt', 'ignored.txt', 'global.txt']) writeFileSync(join(source, name), 'incoming\n');
    svn('commit', source, '-m', 'merge');
    const revision = Number(run('svnlook', ['youngest', repo]));
    const launch = (branch, revisions) => {
      const result = spawnSync(process.execPath, [bin, '--managed'], {
        encoding: 'utf8', timeout: 30000, env, cwd: root,
        input: JSON.stringify({ workspace: join(root, branch), from: `${url}/source`, revisions }),
      });
      assert.equal(result.stderr, '');
      const events = result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
      return { status: result.status, events, result: events.at(-1).result };
    };
    const merged = launch('target', [revision]);
    assert.equal(merged.status, 0, JSON.stringify(merged.events));
    assert.equal(merged.result.status, 'ready');
    assert.ok(merged.events.some(event => event.type === 'progress'));
    assert.ok(merged.events.some(event => event.type === 'log' && event.context.includes('merge stdout')));
    assert.equal(Number(run('svnlook', ['youngest', repo])), revision);
    for (const name of ['ignored.txt', 'global.txt', 'protected.txt']) {
      assert.equal(readFileSync(join(root, 'target', name), 'utf8'), 'base\n');
    }
    assert.equal(readFileSync(join(root, 'target/normal.txt'), 'utf8'), 'incoming\n');

    // The branch root is authoritative even when a subtree retains explicit stale mergeinfo.
    const mergedTarget = join(root, 'target');
    svn('commit', mergedTarget, '-m', 'record managed merge');
    svn('propset', 'svn:mergeinfo', '/source/normal.txt:1', join(mergedTarget, 'normal.txt'));
    svn('commit', join(mergedTarget, 'normal.txt'), '-m', 'historical subtree mergeinfo');
    svn('update', mergedTarget);
    const recursive = svn('mergeinfo', '--show-revs', 'eligible', '--depth', 'infinity', '-r', String(revision), `${url}/source`, mergedTarget);
    assert.match(recursive, new RegExp(`r${revision}\\*`));
    const rootOnly = launch('target', [revision]);
    assert.equal(rootOnly.status, 0, JSON.stringify(rootOnly.events));
    assert.equal(rootOnly.result.status, 'unchanged');
    assert.deepEqual(rootOnly.result.skippedRevisions, [String(revision)]);
    assert.equal(rootOnly.events.filter(event => event.type === 'log' && event.context.includes('mergeinfo') && event.message.startsWith('开始 svn') && event.message.includes('--depth')).length, 0);

    // The existing interactive command uses the same engine and still honors its
    // own auto-commit setting after the user confirms the merge.
    const interactive = spawnSync(process.execPath, [bin, '-c', standaloneConfig, '-w', standalone, '-f', `${url}/source`, '-r', String(revision)], {
      encoding: 'utf8', timeout: 30000, env, cwd: root, input: 'y\n',
    });
    assert.equal(interactive.status, 0, interactive.stdout + '\n' + interactive.stderr);
    assert.match(interactive.stdout, /提交成功/);
    assert.equal(svn('cat', `${url}/standalone/normal.txt`), 'incoming');
    assert.equal(svn('cat', `${url}/standalone/ignored.txt`), 'base');
    assert.equal(svn('cat', `${url}/standalone/global.txt`), 'base');

    writeFileSync(join(source, 'protected.txt'), 'incoming protected\n');
    svn('commit', source, '-m', 'touch protected');
    const protectedRevision = Number(run('svnlook', ['youngest', repo]));
    const blocked = launch('protected', [protectedRevision]);
    assert.equal(blocked.status, 1);
    assert.equal(blocked.result.status, 'conflict');
    assert.ok(blocked.result.conflicts.some(conflict => conflict.reason.includes('ignore-on-commit')));
    assert.equal(Number(run('svnlook', ['youngest', repo])), protectedRevision);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
