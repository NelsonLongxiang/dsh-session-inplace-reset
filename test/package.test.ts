import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

test('normal node_modules imports use compiled JS and never require TypeScript stripping', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const sandbox = await mkdtemp(join(tmpdir(), 'reset-installed-package-'));
  const installed = join(sandbox, 'node_modules/@local/dsh-session-inplace-reset');
  await cp(join(root, 'dist'), join(installed, 'dist'), { recursive: true });
  const metadata = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  await writeFile(join(installed, 'package.json'), JSON.stringify(metadata));
  for (const endpoint of ['.', './client', './preview', './typert']) assert.match(metadata.exports[endpoint], /^\.\/dist\/.+\.js$/);
  const imports = ['decision-model.js', 'evaluation-settings.js', 'reset-journal.js', 'reset-transaction.js', 'register-rpc.js'].map((name) => `await import(${JSON.stringify(pathToFileURL(join(installed, 'dist', name)).href)});`).join('\n');
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', imports], { encoding: 'utf8', timeout: 10000 });
  assert.equal(child.status, 0, child.stderr);
});

test('entry finishes the schema dependency ESM import before requiring its CJS wrapper', async (t) => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  await mkdir(join(root, 'tmp'), { recursive: true });
  const sandbox = await mkdtemp(join(root, 'tmp/schema-import-'));
  t.after(() => rm(sandbox, { recursive: true, force: true }));
  const installed = join(sandbox, 'node_modules/@local/dsh-session-inplace-reset');
  await cp(join(root, 'dist'), join(installed, 'dist'), { recursive: true });
  await cp(join(root, 'package.json'), join(installed, 'package.json'));
  for (const [name, metadata, source] of [
    ['cosmokit', { type: 'module', main: 'index.js' }, 'globalThis.schemaDependencyReady = true; export const ready = true;'],
    ['schemastery', { main: 'index.cjs' }, `if (!globalThis.schemaDependencyReady) throw new Error('ESM dependency not ready');
      const schema = new Proxy(() => schema, { get: () => schema }); module.exports = schema;`],
    ['cordis', { type: 'module', main: 'index.js' }, 'export const symbols = {};'],
  ] as const) {
    const dir = join(sandbox, 'node_modules/@deepseek-ai', name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'package.json'), JSON.stringify(metadata));
    await writeFile(join(dir, metadata.main), source);
  }
  const child = spawnSync(process.execPath, ['--input-type=module', '-e',
    `await import(${JSON.stringify(pathToFileURL(join(installed, 'dist/index.js')).href)});`], { encoding: 'utf8', timeout: 10000 });
  assert.equal(child.status, 0, child.stderr);
});
