const assert = require('node:assert/strict');
const test = require('node:test');

const { parseSvnStatusOutput } = require('../dist/svn');

test('ignores conflict summaries when collecting commit targets', () => {
  const output = [
    'M       C:\\wc\\modified.txt',
    ' M      C:\\wc\\props-only',
    'C       C:\\wc\\text-conflict.txt',
    '      C C:\\wc\\tree-conflict',
    'Summary of conflicts:',
    '  Text conflicts: 1',
    '  Tree conflicts: 1',
  ].join('\r\n');

  const result = parseSvnStatusOutput(output);

  assert.deepEqual(
    result.modifications.map(({ path }) => path),
    ['C:\\wc\\modified.txt', 'C:\\wc\\props-only'],
  );
  assert.deepEqual(
    result.conflicts.map(({ path, type }) => ({ path, type })),
    [
      { path: 'C:\\wc\\text-conflict.txt', type: 'text' },
      { path: 'C:\\wc\\tree-conflict', type: 'tree' },
    ],
  );
});
