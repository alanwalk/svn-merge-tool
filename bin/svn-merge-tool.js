#!/usr/bin/env node
if (process.argv[2] === '--managed') {
  void require('../dist/engine/cli.js').managedMain();
} else {
  require('../dist/index.js');
}
