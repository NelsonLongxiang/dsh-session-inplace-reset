import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { ResetJournal, fingerprint, recoveryStatus } from '../lib/reset-journal.ts';

const sessionId = 'session-11111111-1111-1111-1111-111111111111';
const backupId = 'session-22222222-2222-2222-2222-222222222222';
const log = `sessions/bucket/${sessionId}`, cache = `storages/session_projcache/sessions/${sessionId}.json`, rewind = `rewind-snapshots/${sessionId}`;
async function fixture() {
  const home = await mkdtemp(join(tmpdir(), 'reset-journal-'));
  const originals = new Map([
    [`${log}/log.bin`, Buffer.from([0, 1, 2, 255, 10])],
    [`${rewind}/record.bin`, Buffer.from('original rewind')],
  ]);
  const put = async (path: string, content: Buffer | string) => { await mkdir(dirname(join(home, path)), { recursive: true }); await writeFile(join(home, path), content); };
  for (const [path, content] of originals) await put(path, content);
  await put(cache, 'folded from the original');
  const journal = await ResetJournal.create(home, sessionId, randomUUID(), backupId);
  const verify = async () => { for (const [path, content] of originals) assert.deepEqual(await readFile(join(home, path)), content); };
  return { home, journal, verify, originals, put, there: (path: string) => fs.existsSync(join(home, path)) };
}

test('new generation is preserved and original entities are restored byte-for-byte', async () => {
  const f = await fixture();
  await f.journal.quarantineOriginal();
  await mkdir(join(f.home, 'sessions/bucket', sessionId), { recursive: true });
  await writeFile(join(f.home, 'sessions/bucket', sessionId, 'new.txt'), 'new generation');
  const result = await f.journal.restoreOriginal();
  await f.verify();
  assert.equal(await readFile(join(result.preservation, 'sessions/bucket', sessionId, 'new.txt'), 'utf8'), 'new generation');
  assert.equal(f.journal.phase(), 'recovered');
  await assert.rejects(f.journal.restoreOriginal(), /已经完成/);
  assert.equal(recoveryStatus(f.home, sessionId).operations.length, 0);
});

test('the cache the Host derives from the log is no original: set aside with each generation, never verified nor put back', async () => {
  const f = await fixture();
  assert.deepEqual(f.journal.manifest.entries.map((entry) => entry.path), [log, rewind]);
  await f.journal.quarantineOriginal();
  assert.equal(f.there(cache), false, 'the new generation begins without the cache of the old one');
  assert.equal(await readFile(join(f.journal.quarantine, 'original', cache), 'utf8'), 'folded from the original');
  await f.put(cache, 'folded from the new generation');
  const { preservation } = await f.journal.restoreOriginal();
  await f.verify();
  assert.equal(await readFile(join(preservation, cache), 'utf8'), 'folded from the new generation');
  assert.equal(f.there(cache), false, 'the Host builds it anew');
});

test('the Host may write its derived cache at any moment of the isolation and of the way back', async (t) => {
  const f = await fixture(), at = join(f.home, cache), originalRename = fs.renameSync, originalStream = fs.createReadStream;
  let writes = 0;
  const hostWrites = () => { fs.mkdirSync(dirname(at), { recursive: true }); fs.writeFileSync(at, `written by the Host ${++writes}`); };
  const renames = t.mock.method(fs, 'renameSync', (from: Parameters<typeof fs.renameSync>[0], to: Parameters<typeof fs.renameSync>[1]) => { originalRename(from, to); hostWrites(); });
  const streams = t.mock.method(fs, 'createReadStream', (path: Parameters<typeof fs.createReadStream>[0], options?: Parameters<typeof fs.createReadStream>[1]) => { hostWrites(); assert.notEqual(String(path), at, 'what changes by itself is not verified'); return originalStream(path, options); });
  syncBuiltinESMExports();
  t.after(() => { renames.mock.restore(); streams.mock.restore(); syncBuiltinESMExports(); });
  await f.journal.quarantineOriginal();
  await f.put(`${log}/new.txt`, 'new generation');
  await f.journal.restoreOriginal();
  await f.verify();
  assert.equal(f.journal.phase(), 'recovered');
  assert.ok(writes > 10);
});

test('a derived cache that cannot be moved holds up neither the isolation nor the way back', async (t) => {
  const f = await fixture(), originalRename = fs.renameSync;
  const patched = t.mock.method(fs, 'renameSync', (from: Parameters<typeof fs.renameSync>[0], to: Parameters<typeof fs.renameSync>[1]) => {
    if (String(from).endsWith(`${sessionId}.json`)) throw Object.assign(new Error('the Host has it open'), { code: 'EPERM' });
    return originalRename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => { patched.mock.restore(); syncBuiltinESMExports(); });
  await f.journal.quarantineOriginal();
  await f.journal.restoreOriginal();
  await f.verify();
  assert.equal(f.journal.phase(), 'recovered');
});

// Up to 0.13.11 the manifest names the cache among the originals, and a way back stopped where the Host had written it anew.
for (const [state, stuck] of [
  ['with everything back, the cache overwritten since', async (f: Awaited<ReturnType<typeof fixture>>) => { await f.put(cache, 'written by the Host'); }],
  ['with the log back, another cache in the way of the old one', async (f: Awaited<ReturnType<typeof fixture>>) => { await f.put(join('session-reset/quarantine', f.journal.manifest.operationId, 'original', cache), 'folded from the original'); await f.put(cache, 'written by the Host'); }],
  ['cut off while the session was built anew', async (f: Awaited<ReturnType<typeof fixture>>) => {
    for (const path of [log, cache, rewind]) { const to = join(f.journal.quarantine, 'original', path); fs.mkdirSync(dirname(to), { recursive: true }); fs.renameSync(join(f.home, path), to); }
    await f.put(`${log}/new.txt`, 'new generation'); await f.put(cache, 'folded from the new generation');
  }],
] as const) test(`a reset that an earlier version left half-way is ended: ${state}`, async () => {
  const f = await fixture(), manifest = { ...f.journal.manifest, entries: [...f.journal.manifest.entries, { path: cache, original: await fingerprint(join(f.home, cache)) }] };
  await writeFile(join(f.journal.directory, 'manifest.json'), JSON.stringify(manifest));
  await stuck(f); f.journal.record('recovery_required', { recoveryError: '恢复路径冲突，原件未覆盖' });
  assert.equal(recoveryStatus(f.home, sessionId).operations.length, 1);
  const journal = ResetJournal.load(f.home, f.journal.manifest.operationId);
  await journal.restoreOriginal();
  await f.verify();
  assert.equal(journal.phase(), 'recovered');
  assert.deepEqual(recoveryStatus(f.home, sessionId), { sessionId, operations: [], issues: [] });
});

/** As an earlier version left it: the originals were put back, then its way back stopped, and the Host has loaded the session since. */
async function wentOn(more = ' and on', beside: Record<string, string> = {}) {
  const f = await fixture(), at = (path: string) => join(f.home, path);
  // As in the real folder, the empty lock stands before the log.
  for (const [name, content] of Object.entries({ 'a.lock': '', ...beside })) await f.put(`${log}/${name}`, content);
  const journal = await ResetJournal.create(f.home, sessionId, randomUUID(), backupId);
  await journal.quarantineOriginal();
  for (const path of [log, rewind]) { await mkdir(dirname(at(path)), { recursive: true }); fs.renameSync(join(journal.quarantine, 'original', path), at(path)); }
  journal.record('recovery_required');
  fs.appendFileSync(at(`${log}/log.bin`), more);
  const there = () => [log, rewind].flatMap((path) => fs.readdirSync(at(path)).sort().map((name) => `${name}: ${fs.readFileSync(at(`${path}/${name}`)).toString('latin1')}`));
  return { ...f, at, journal, there, aside: (path: string) => join(journal.quarantine, 'original', path) };
}

test('a session that has gone on from its whole original since is ended as it stands', async () => {
  const f = await wentOn();
  // What was kept beside the log has gone on, too.
  await f.put(`${rewind}/later.bin`, 'a later record');
  const before = f.there();
  const { preservation, ...told } = await f.journal.restoreOriginal();
  assert.deepEqual(told, { originalVerified: true, wentOn: true });
  assert.deepEqual(f.there(), before);
  assert.equal(before[1], 'log.bin: \x00\x01\x02\xff\n and on');
  assert.equal(fs.existsSync(join(preservation, 'sessions')), false);
  assert.deepEqual([f.journal.phase(), f.journal.events().at(-1)!.detail], ['recovered', { preservation, wentOn: true }]);
});

test('what lies in folders beside its log counts as well', async () => {
  const f = await wentOn(' and on', { 'more/deep/kept.bin': 'a longer one than what was added' });
  assert.equal((await f.journal.restoreOriginal()).wentOn, true);
  assert.equal(await readFile(f.at(`${log}/more/deep/kept.bin`), 'utf8'), 'a longer one than what was added');
});

test('what came to a session that has gone on, and was not there when it was set aside, stays as well', async () => {
  const f = await fixture();
  fs.renameSync(join(f.home, rewind), join(f.home, 'elsewhere'));
  const journal = await ResetJournal.create(f.home, sessionId, randomUUID(), backupId);
  await journal.quarantineOriginal();
  await mkdir(dirname(join(f.home, log)), { recursive: true }); fs.renameSync(join(journal.quarantine, 'original', log), join(f.home, log));
  fs.appendFileSync(join(f.home, log, 'log.bin'), ' and on');
  await f.put(`${rewind}/later.bin`, 'a later record');
  const { preservation } = await journal.restoreOriginal();
  assert.equal(await readFile(join(f.home, rewind, 'later.bin'), 'utf8'), 'a later record');
  assert.equal(fs.existsSync(preservation), false);
  assert.equal(journal.phase(), 'recovered');
});

test('what came with a generation that failed is set aside with it', async () => {
  const f = await fixture();
  fs.renameSync(join(f.home, rewind), join(f.home, 'elsewhere'));
  const journal = await ResetJournal.create(f.home, sessionId, randomUUID(), backupId);
  await journal.quarantineOriginal();
  await f.put(`${log}/log.bin`, 'the new one'); await f.put(`${rewind}/its.bin`, 'its record');
  const { preservation } = await journal.restoreOriginal();
  assert.equal(fs.existsSync(join(f.home, rewind)), false);
  assert.equal(await readFile(join(preservation, rewind, 'its.bin'), 'utf8'), 'its record');
  assert.equal((await readFile(join(f.home, log, 'log.bin'))).toString('latin1'), '\x00\x01\x02\xff\n');
});

test('what is still aside comes back also where the session has gone on', async () => {
  const f = await wentOn();
  fs.renameSync(f.at(rewind), f.aside(rewind));
  await f.put(`${rewind}/later.bin`, 'a later record');
  const { preservation } = await f.journal.restoreOriginal();
  assert.deepEqual(f.there(), ['a.lock: ', 'log.bin: \x00\x01\x02\xff\n and on', 'record.bin: original rewind']);
  assert.equal(await readFile(join(preservation, `${rewind}/later.bin`), 'utf8'), 'a later record');
  assert.equal(f.journal.phase(), 'recovered');
});

test('only the whole original with more behind it is one that has gone on', async () => {
  const text = (name: string, bytes: Buffer | string) => (f: Awaited<ReturnType<typeof wentOn>>) => f.put(`${log}/${name}`, bytes);
  for (const [state, change] of [
    ['one byte of it differs', text('log.bin', Buffer.from([0, 1, 3, 255, 10, 32, 32]))],
    ['it is shorter', text('log.bin', Buffer.from([0, 1, 2, 255]))],
    ['the more stands before it', text('log.bin', Buffer.from([32, 32, 0, 1, 2, 255, 10]))],
    ['another file came to it', text('other.bin', 'x')],
    ['the more stands in the other file', async (f: Awaited<ReturnType<typeof wentOn>>) => { await f.put(`${log}/log.bin`, Buffer.from([0, 1, 2, 255])); await f.put(`${log}/a.lock`, 'xxx'); }],
    ['the more stands in what was empty', async (f: Awaited<ReturnType<typeof wentOn>>) => { await f.put(`${log}/log.bin`, Buffer.from([0, 1, 2, 255, 10])); await f.put(`${log}/a.lock`, 'x'); }],
    ['the log is as it was, and what belongs to it is not', async (f: Awaited<ReturnType<typeof wentOn>>) => { await f.put(`${log}/log.bin`, Buffer.from([0, 1, 2, 255, 10])); await f.put(`${rewind}/record.bin`, 'something else'); }],
    ['what belongs to it is nowhere', async (f: Awaited<ReturnType<typeof wentOn>>) => { fs.renameSync(f.at(rewind), join(f.home, 'elsewhere')); }],
    ['what is still aside is damaged', async (f: Awaited<ReturnType<typeof wentOn>>) => { fs.cpSync(f.at(rewind), f.aside(rewind), { recursive: true }); await writeFile(join(f.aside(rewind), 'record.bin'), 'damaged'); await f.put(`${rewind}/later.bin`, 'a later record'); }],
    ['the log is gone', async (f: Awaited<ReturnType<typeof wentOn>>) => { fs.renameSync(f.at(log), join(f.home, 'elsewhere')); fs.mkdirSync(f.at(log)); }],
  ] as const) {
    const f = await wentOn(); await change(f);
    const all = () => fs.readdirSync(f.home, { recursive: true, encoding: 'utf8' }).sort(), before = all();
    await assert.rejects(f.journal.restoreOriginal(), /原件不完整或摘要不符/, state);
    assert.deepEqual(all(), before, state);
    assert.equal(f.journal.phase(), 'recovery_required', state);
  }
});

test('one that does not stand as it was at the end is not called recovered; asked for once more it is one that has gone on', async (t) => {
  const f = await fixture(), originalRename = fs.renameSync, at = join(f.home, log);
  await f.journal.quarantineOriginal();
  const patched = t.mock.method(fs, 'renameSync', (from: Parameters<typeof fs.renameSync>[0], to: Parameters<typeof fs.renameSync>[1]) => { originalRename(from, to); if (String(to) === at) fs.appendFileSync(join(at, 'log.bin'), ' and on'); });
  syncBuiltinESMExports();
  t.after(() => { patched.mock.restore(); syncBuiltinESMExports(); });
  await assert.rejects(f.journal.restoreOriginal(), /恢复后的原件独立校验失败/);
  assert.equal(f.journal.phase(), 'recovering');
  await f.journal.restoreOriginal();
  assert.equal(f.journal.phase(), 'recovered');
  assert.equal((await readFile(join(at, 'log.bin'))).toString('latin1'), '\x00\x01\x02\xff\n and on');
});

test('an original that is in its place stays there, also when the Host adds to it while it is recovered', async (t) => {
  const f = await wentOn(''), originalRename = fs.renameSync, at = f.at(`${log}/log.bin`);
  let first = true;
  const patched = t.mock.method(fs, 'renameSync', (from: Parameters<typeof fs.renameSync>[0], to: Parameters<typeof fs.renameSync>[1]) => {
    originalRename(from, to);
    // It has been verified, and the first event of the way back is written down.
    if (first) { first = false; fs.appendFileSync(at, ' and on'); }
  });
  syncBuiltinESMExports();
  t.after(() => { patched.mock.restore(); syncBuiltinESMExports(); });
  await assert.rejects(f.journal.restoreOriginal(), /恢复路径冲突，原件未覆盖/);
  assert.equal((await readFile(at)).toString('latin1'), '\x00\x01\x02\xff\n and on');
  assert.equal((await f.journal.restoreOriginal()).wentOn, true);
  assert.equal(f.journal.phase(), 'recovered');
});

test('nothing is moved along a link: neither an original, on both its ways, nor the derived cache', async () => {
  const linked = (home: string, folder: string) => { fs.renameSync(join(home, folder), join(home, 'elsewhere')); fs.symlinkSync(join(home, 'elsewhere'), join(home, folder)); };
  const all = (home: string) => fs.readdirSync(home, { recursive: true, encoding: 'utf8' }).sort();
  const isolating = await fixture(); linked(isolating.home, 'rewind-snapshots');
  await assert.rejects(isolating.journal.quarantineOriginal(), /含链接/);
  assert.equal(fs.existsSync(join(isolating.home, 'elsewhere', sessionId, 'record.bin')), true);
  // Where it is to go back to, and where it is kept.
  for (const folder of ['sessions/bucket', 'original/sessions']) {
    const f = await fixture(); await f.journal.quarantineOriginal();
    if (folder === 'sessions/bucket') linked(f.home, folder); else linked(f.home, join('session-reset/quarantine', f.journal.manifest.operationId, folder));
    const before = all(f.home); await assert.rejects(f.journal.restoreOriginal(), /含链接/, folder); assert.deepEqual(all(f.home), before, folder);
  }
  // The cache stays where it is, and holds up nothing.
  const f = await fixture(); linked(f.home, 'storages');
  await f.journal.quarantineOriginal(); await f.journal.restoreOriginal(); await f.verify();
  assert.equal(await readFile(join(f.home, 'elsewhere', cache.slice('storages/'.length)), 'utf8'), 'folded from the original');
  // Known beforehand, nothing is begun: also where the Host has not written one yet.
  const early = await fixture(); fs.renameSync(join(early.home, cache), join(early.home, 'the cache')); linked(early.home, 'storages');
  await assert.rejects(ResetJournal.create(early.home, sessionId, randomUUID(), backupId), /含链接/);
});

test('an original that is aside comes back, whatever stands in its place', async () => {
  const f = await wentOn();
  fs.cpSync(f.at(log), f.aside(log), { recursive: true });
  await writeFile(join(f.aside(log), 'log.bin'), Buffer.from([0, 1, 2, 255, 10]));
  await f.put(`${rewind}/record.bin`, 'something else');
  await assert.rejects(f.journal.restoreOriginal(), /原件不完整或摘要不符/, 'what belongs to it is verified then');
  await f.put(`${rewind}/record.bin`, 'original rewind');
  const { preservation } = await f.journal.restoreOriginal();
  await f.verify();
  assert.equal((await readFile(join(preservation, `${log}/log.bin`))).toString('latin1'), '\x00\x01\x02\xff\n and on');
});

test('filesystem placement recovers a rename whose event was never committed', async () => {
  const f = await fixture();
  const relative = f.journal.manifest.entries[0].path;
  const destination = join(f.journal.quarantine, 'original', relative);
  await mkdir(dirname(destination), { recursive: true });
  fs.renameSync(join(f.home, relative), destination);
  const reloaded = ResetJournal.load(f.home, f.journal.manifest.operationId);
  assert.equal(reloaded.phase(), 'prepared');
  await reloaded.restoreOriginal();
  await f.verify();
});

test('process termination during isolation leaves a discoverable and recoverable transaction', async () => {
  const f = await fixture();
  const script = join(f.home, 'crash-runner.mjs');
  // Pass the actual URL, avoiding platform-specific file URL reconstruction.
  const source = `import { ResetJournal } from ${JSON.stringify(new URL('../lib/reset-journal.ts', import.meta.url).href)}; import {renameSync,mkdirSync} from 'node:fs'; import {join,dirname} from 'node:path'; const j=ResetJournal.load(${JSON.stringify(f.home)},${JSON.stringify(f.journal.manifest.operationId)}); j.record('quarantining'); const e=j.manifest.entries[0]; const to=join(j.quarantine,'original',e.path); mkdirSync(dirname(to),{recursive:true}); renameSync(join(j.home,e.path),to); console.log('READY'); setInterval(()=>{},1000);`;
  await writeFile(script, source);
  const child = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'pipe'] });
  let ready = false;
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => { child.kill(); reject(new Error('Crash fixture did not become ready')); }, 10000);
    child.stdout.on('data', (chunk) => { if (chunk.toString().includes('READY')) { ready = true; clearTimeout(timeout); child.kill('SIGKILL'); } });
    child.on('exit', () => { clearTimeout(timeout); if (!ready) reject(new Error('Child exited before the crash boundary')); else resolve(); });
    child.on('error', reject);
  });
  assert.equal(recoveryStatus(f.home, sessionId).operations.length, 1);
  await ResetJournal.load(f.home, f.journal.manifest.operationId).restoreOriginal();
  await f.verify();
});

test('partial quarantine and partial recovery failures can be retried without overwriting originals', async (t) => {
  const f = await fixture();
  const originalRename = fs.renameSync;
  let failIsolation = true, failRestore = false;
  const patched = t.mock.method(fs, 'renameSync', (from: Parameters<typeof fs.renameSync>[0], to: Parameters<typeof fs.renameSync>[1]) => {
    if (failIsolation && String(from).endsWith(join('rewind-snapshots', sessionId))) throw new Error('injected isolation failure');
    if (failRestore && String(from).includes('original') && String(from).endsWith(sessionId)) throw new Error('injected restore failure');
    return originalRename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => { patched.mock.restore(); syncBuiltinESMExports(); });
  await assert.rejects(f.journal.quarantineOriginal(), /isolation failure/);
  failIsolation = false; failRestore = true;
  await assert.rejects(f.journal.restoreOriginal(), /restore failure/);
  assert.equal(recoveryStatus(f.home, sessionId).operations.length, 1);
  failRestore = false;
  await ResetJournal.load(f.home, f.journal.manifest.operationId).restoreOriginal();
  await f.verify();
});

test('corrupt or path-tampered manifests cannot restore arbitrary files', async () => {
  const f = await fixture();
  const path = join(f.journal.directory, 'manifest.json');
  const manifest = JSON.parse(await readFile(path, 'utf8'));
  manifest.entries[0].path = '../credentials';
  await writeFile(path, JSON.stringify(manifest));
  assert.throws(() => ResetJournal.load(f.home, f.journal.manifest.operationId), /无效/);
  assert.equal(recoveryStatus(f.home, sessionId).issues.length, 1);
  await f.verify();
});

test('uncommitted event temporaries are ignored; committed damaged events fail closed', async () => {
  const f = await fixture();
  await mkdir(join(f.journal.directory, 'events'), { recursive: true });
  await writeFile(join(f.journal.directory, 'events/interrupted.tmp'), '{');
  assert.equal(ResetJournal.load(f.home, f.journal.manifest.operationId).phase(), 'prepared');
  await writeFile(join(f.journal.directory, 'events/00000001-damaged.json'), '{');
  assert.equal(recoveryStatus(f.home, sessionId).issues.length, 1);
});
