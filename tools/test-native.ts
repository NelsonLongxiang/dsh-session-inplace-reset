import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

// Explicit runtime inputs keep this test independent of live profiles and model credentials.
const { values } = parseArgs({ options: {
  'runtime-root': { type: 'string' },
  'runtime-node': { type: 'string', default: process.execPath },
  task: { type: 'string' },
  unit: { type: 'boolean', default: false },
} });
if ((!values.unit && !values['runtime-root']) || !values.task || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(values.task)) {
  throw new Error('Use --runtime-root <@deepseek-ai packages> --task <task-key> [--runtime-node <Node or Electron>]');
}
const project = fileURLToPath(new URL('../', import.meta.url));
const taskRoot = join(project, 'tmp', values.task, 'native-reset');
mkdirSync(taskRoot, { recursive: true });
const output = mkdtempSync(join(taskRoot, values.unit ? 'unit-' : 'run-'));
console.log('Isolated test output: ' + output);
const command = values.unit ? ['--run', 'test'] : ['--test', 'test/reset-native.test.ts'];
const result = spawnSync(values.unit ? process.execPath : values['runtime-node']!, command, {
  cwd: project,
  stdio: 'inherit',
  timeout: 60_000,
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1',
    TMPDIR: output, TEMP: output, TMP: output,
    ...(values['runtime-root'] ? { DSH_RESET_RUNTIME_ROOT: resolve(values['runtime-root']) } : {}), DSH_RESET_TEST_ROOT: output },
});
if (result.error) throw result.error;
if (result.signal) throw new Error('Native reset tests terminated by ' + result.signal);
process.exitCode = result.status ?? 1;
