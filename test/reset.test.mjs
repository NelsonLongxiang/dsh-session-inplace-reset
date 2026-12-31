import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { executeReset, executeRecovery } from '../lib/reset.js';
import { recoveryStatus, ResetJournal } from '../lib/reset-journal.ts';
import { Ledger } from '../lib/ledger.ts';

function fixture({ failCreate = false, failReleaseRuntime = false, activity = [], wrongPreset = false, bigMessages = 0, reportedBytes, stalePreset = false, unhealthyAfterRelease = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsh-reset-isolated-'));
  const id = 'session-11111111-1111-1111-1111-111111111111';
  const forkId = 'session-22222222-2222-2222-2222-222222222222';
  const file = (sid) => join(home, 'sessions', 'bucket', sid, 'session.json');
  const shape = [['turn/start', { turn: 1 }], ['user/message', { content: [{ type: 'text', text: 'first task' }] }], ['turn/end', { turn: 1 }], ['turn/start', { turn: 2 }], ['turn/end', { turn: 2 }]];
  for (let index = 0; index < bigMessages; index++) shape.push(['turn/start', { turn: 3 + index }], ['user/message', { content: [{ type: 'text', text: 'x'.repeat(400_000) }] }], ['turn/end', { turn: 3 + index }]);
  shape.push(['session/title', { title: 'original title', messageSeqs: [] }]);
  const original = { header: { id, cwd: home, agentPreset: 'standard' }, events: shape.map(([type, data], seq) => ({ type, seq, data })) };
  const save = (sid, value) => { mkdirSync(join(file(sid), '..'), { recursive: true }); writeFileSync(file(sid), JSON.stringify(value)); };
  save(id, original);
  const bytes = readFileSync(file(id));
  const agents = new Map();
  let locked = false;
  let released = false;
  let releasedCurrent = false;
  let forkCalls = 0;
  let dataForkCalls = 0;
  const forkRequests = [];
  const lifecycle = {
    async run(sid, operation) {
      if (sid === id) { assert.equal(locked, false); locked = true; }
      try { return await operation({ release: async () => { released = true; agents.delete(sid); }, unfence() {} }); }
      finally { if (sid === id) locked = false; }
    },
    async releaseCurrent(sid) { if (failReleaseRuntime) throw new Error('injected release failure'); releasedCurrent = true; agents.delete(sid); },
  };
  let observeCalls = 0;
  let observeCallsAtFork;
  const persistence = {
    async flush() {},
    async stat(sid) { return existsSync(file(sid)) ? { sizeBytes: sid === id ? (reportedBytes ?? readFileSync(file(sid)).length) : readFileSync(file(sid)).length } : undefined; },
    async open(sid) {
      if (sid === id && unhealthyAfterRelease && releasedCurrent) return { header: { id }, read: async () => ({ events: [] }), close: async () => {} };
      const load = () => JSON.parse(readFileSync(file(sid), 'utf8'));
      return { header: load().header, read: async (from = 0) => ({ events: load().events.filter((event) => event.seq >= from) }), close: async () => {} };
    },
  };
  const controller = {
    async projections({ sessionId }) {
      const stored = JSON.parse(readFileSync(file(sessionId), 'utf8'));
      return { kind: 'sequenced', asOfSeq: stored.events.length - 1, values: sessionId === id ? { title: 'original title' } : {} };
    },
    async fork(request) {
      assert.ok(released, 'writer must close before the backup is observed');
      forkCalls++;
      observeCallsAtFork ??= observeCalls;
      forkRequests.push(request);
      if (stalePreset) throw new Error('agent-preset/not-found: Unknown agent preset: ptc-no-delegation');
      const source = JSON.parse(readFileSync(file(id), 'utf8'));
      const cut = request.atSeq === undefined ? source.events.length : source.events.findIndex((event) => event.seq === request.atSeq) + 1;
      assert.ok(cut > 0, 'fork boundary must name an existing event');
      save(forkId, { header: { ...source.header, id: forkId }, events: source.events.slice(0, cut) });
      return { sessionId: forkId };
    },
    async create(request) {
      const fresh = { header: { id, cwd: home, agentPreset: wrongPreset ? 'standard' : request.agentPreset }, events: [] };
      save(id, fresh);
      if (failCreate) throw new Error('injected create failure');
      agents.set(id, { status: 'idle', runMaintenance: (operation) => operation(), session: {
        append(type, data, options) {
          if (type === 'user/message') assert.equal(options?.surfaceOp, 'append', 'surface messages require the host surface marker');
          fresh.events.push({ type, data, seq: fresh.events.length, ...(options ?? {}) }); save(id, fresh);
        },
      } });
      return { sessionId: id };
    },
    async rename({ sessionId, title }) { agents.get(sessionId).session.append('session/title', { title, messageSeqs: [] }); },
    agents: { async resolveAgent(sid) { return { agent: { id: sid } }; } },
  };
  const presets = { async resolve(id = 'standard') {
    if (!['standard', 'minimal', 'broken'].includes(id)) throw new Error('Unknown agent preset');
    return { id, ...(id === 'broken' ? { broken: 'injected activation error' } : {}) };
  } };
  const archived = new Set();
  const workspaceSessions = new Set([forkId]);
  const workspaceRegistry = {
    get archivedSessionIds() { return [...archived]; },
    async archiveSession(sid) { archived.add(sid); },
    async unarchiveSession(sid) { archived.delete(sid); },
    list() { return [{ get sessionIds() { return [...workspaceSessions]; }, async detachSession(sid) { workspaceSessions.delete(sid); } }]; },
  };
  const services = { agentPresets: presets, agents: { get: (sid) => agents.get(sid) }, sessionPersistence: persistence, sessionController: controller, workspaceRegistry };
  const ctx = {
    get: (name) => services[name],
    waterfall: async () => activity,
    sessionQuery: { async observeSession(sid) { observeCalls++; const stored = JSON.parse(readFileSync(file(sid), 'utf8')); return { ...stored, data: { async fork(childId, { at }) { dataForkCalls++; save(childId, { header: { ...stored.header, id: childId }, events: stored.events.slice(0, at + 1) }); return { close: async () => {} }; } }, [Symbol.dispose]() {} }; } },
  };
  const rows = [];
  const ledger = { rows, append(record) { const row = { at: rows.length + 1, ...record }; rows.push(row); return row; } };
  const run = (options = {}, request = {}) => executeReset(ctx, ledger, lifecycle, home, { sessionId: id, confirmShortId: id.slice(8, 16), ...request }, { defaultK: 12, handoffHardCapKB: 512, buildHandoff: () => ({ k: 12, recent_messages: [{ role: 'user', text: 'task history' }] }), ...options });
  return { home, file, id, run, bytes, rows, agents, ctx, ledger, lifecycle, services, archived, workspaceSessions, released: () => released, forkCalls: () => forkCalls, forkRequests, observeCalls: () => observeCalls, observeCallsAtFork: () => observeCallsAtFork, dataForkCalls: () => dataForkCalls };
}

test('reset completes only after a new one-turn handoff is durably read back', async () => {
  const f = fixture(), { fork } = f.services.sessionController;
  let cache;
  f.services.sessionController.fork = async (request) => {
    const made = await fork(request);
    cache = join(f.home, 'storages', 'session_projcache', 'sessions', `${made.sessionId}.json`);
    mkdirSync(join(cache, '..'), { recursive: true }); writeFileSync(cache, '{}');
    return made;
  };
  const value = await f.run();
  assert.equal(value.phase, 'DONE');
  assert.equal(value.verified, true);
  assert.equal(value.before.totalTurns, 2);
  assert.equal(value.after.totalTurns, 1);
  assert.equal(value.backupTrimmedToSeq, undefined, 'small sessions keep the full-history fork');
  assert.equal(f.forkRequests.at(-1).atSeq, 5, 'small sessions fork through the last event');
  assert.equal(JSON.parse(readFileSync(f.file(f.id), 'utf8')).events.find((event) => event.type === 'session/title').data.title, 'original title');
  assert.ok(existsSync(join(value.quarantine, 'original', 'sessions', 'bucket', f.id, 'session.json')));
  assert.deepEqual(readFileSync(join(value.quarantine, 'original', 'sessions', 'bucket', f.id, 'session.json')), f.bytes);
  assert.equal(f.rows.at(-1).state, 'DONE');
  assert.equal(value.releaseWarning, undefined, 'runtime release must succeed on the happy path');
  assert.equal(value.backupDeleted, true, 'healthy reset deletes the archived backup fork');
  assert.equal(existsSync(f.file(value.forkId)), false, 'backup fork storage is removed');
  assert.equal(existsSync(cache), false, 'and what the Host derived from it');
  assert.equal(f.archived.has(value.forkId), false, 'fork leaves the archive set');
  assert.equal(f.workspaceSessions.has(value.forkId), false, 'fork is detached from its workspace');
  assert.equal(f.rows.find((row) => row.step === 'ARCHIVE_DELETE').state, 'DONE');
  assert.equal(f.agents.has(f.id), false, 'committed reset must release the rebuilt runtime so the next materialization cold-reads the log (seam turn-rewind fix)');
  assert.ok(f.rows.some((row) => row.step === 'RELEASE_RUNTIME' && row.state === 'DONE'));
});

test('the protected system head and handoff share one open turn with a closed step', async () => {
  const f = fixture();
  await f.run();
  const events = JSON.parse(readFileSync(f.file(f.id), 'utf8')).events.filter((event) => event.type !== 'session/title');
  assert.deepEqual(events.map((event) => [event.type, event.data.turn, event.data.step]), [
    ['turn/start', 1, undefined],
    ['step/start', 1, 1],
    ['system/message', 1, 1],
    ['step/end', 1, 1],
    ['user/message', undefined, undefined],
    ['turn/end', 1, undefined],
  ]);
  const head = events[2];
  assert.equal(head.surfaceOp, 'append');
  assert.equal(head.data.message.role, 'system');
  assert.equal(head.data.message.source.kind, 'system-prompt');
  assert.ok(head.data.message.id);
  assert.deepEqual(head.data.message.content, []);
});

test('an oversized source never materializes the full log and still resets verified', async () => {
  const f = fixture({ bigMessages: 3, reportedBytes: 49 * 1024 * 1024 });
  const value = await f.run({ forkSnapshotLimitKB: 1024 });
  assert.equal(value.phase, 'DONE');
  assert.equal(value.verified, true);
  assert.equal(value.before.oversized, true);
  assert.equal(value.before.totalTurns, null, 'oversized receipts do not fabricate turn counts');
  assert.equal(f.observeCallsAtFork(), 0, 'oversized backups must run observe-free through the fork');
  assert.equal(f.observeCalls(), 1, 'only the rebuilt one-turn log is observed afterwards');
  const trimmedTo = value.backupTrimmedToSeq;
  assert.ok(Number.isSafeInteger(trimmedTo) && trimmedTo >= 0 && trimmedTo < value.before.totalEvents - 1, 'oversized fork must cut before the last event');
  assert.equal(f.forkRequests.at(-1).atSeq, trimmedTo, 'fork is bounded to the estimated boundary');
  assert.equal(value.backupDeleted, true, 'oversized backup fork is deleted after verified reset');
  assert.equal(existsSync(f.file(value.forkId)), false);
  const forkRow = f.rows.find((row) => row.step === 'FORK');
  assert.equal(forkRow.detail.trimmedToSeq, trimmedTo);
  assert.ok(forkRow.detail.skippedEvents > 0);
  const verifyRow = f.rows.find((row) => row.step === 'VERIFY_F');
  assert.equal(verifyRow.detail.mode, 'structural', 'oversized backups verify structurally; integrity is guaranteed by the byte-exact quarantine original');
  assert.equal(verifyRow.detail.verifiedCount, trimmedTo + 1);
  const handoff = JSON.parse(readFileSync(f.file(f.id), 'utf8')).events.find((event) => event.type === 'user/message').data.content[0].text;
  assert.ok(handoff.includes('已裁剪') && handoff.includes(String(trimmedTo)), 'the rebuilt handoff names the trimmed snapshot and the preserved original');
  assert.deepEqual(readFileSync(join(value.quarantine, 'original', 'sessions', 'bucket', f.id, 'session.json')), f.bytes, 'full original remains byte-exact in quarantine');
});

test('rebirth defaults to the original preset and can explicitly choose another on the same ID', async () => {
  const original = fixture();
  const preserved = await original.run();
  assert.equal(preserved.before.agentPreset, 'standard');
  assert.equal(preserved.after.agentPreset, 'standard');
  const changed = fixture();
  const selected = await changed.run({}, { agentPreset: 'minimal' });
  assert.equal(selected.sessionId, changed.id);
  assert.equal(selected.before.agentPreset, 'standard');
  assert.equal(selected.after.agentPreset, 'minimal');
  assert.equal(JSON.parse(readFileSync(changed.file(changed.id), 'utf8')).header.agentPreset, 'minimal');
  assert.deepEqual(readFileSync(join(selected.quarantine, 'original', 'sessions/bucket', changed.id, 'session.json')), changed.bytes);
});

test('invalid, unavailable or broken preset choices fail before release, fork and storage changes', async () => {
  for (const agentPreset of ['', null, 42, ' minimal ', 'missing', 'broken']) {
    const f = fixture();
    await assert.rejects(f.run({}, { agentPreset }));
    assert.equal(f.released(), false);
    assert.equal(f.forkCalls(), 0);
    assert.deepEqual(readFileSync(f.file(f.id)), f.bytes);
  }
});

test('a preset that disappears during backup cannot quarantine the original', async () => {
  const f = fixture();
  await assert.rejects(f.run({ buildHandoff: () => { f.services.agentPresets.resolve = async () => { throw new Error('preset removed'); }; return { recent_messages: [] }; } }, { agentPreset: 'minimal' }), /preset removed/);
  assert.deepEqual(readFileSync(f.file(f.id)), f.bytes);
  assert.equal(recoveryStatus(f.home, f.id).operations.length, 0);
});

test('a wrong rebuilt preset is rejected and restores the original preset and exact bytes', async () => {
  const f = fixture({ wrongPreset: true });
  await assert.rejects(f.run({}, { agentPreset: 'minimal' }), /Agent预设与选择不一致/);
  assert.deepEqual(readFileSync(f.file(f.id)), f.bytes);
  assert.equal(f.rows.at(-1).state, 'ROLLED_BACK');
});

test('the chosen asynchronous model seed is saved exactly and its provenance is committed', async () => {
  const f = fixture();
  const seed = { kind: 'handoff-seed', version: 2, sourceSessionId: f.id, capturedThroughSeq: 5, historicalOnly: true, selected_messages: [{ role: 'user', text: 'first task', seq: 1 }] };
  const modelReportId = '33333333-3333-3333-3333-333333333333';
  const value = await f.run({ modelReportId, modelSourceHash: 'a'.repeat(64), buildHandoff: async (_events, _options, source) => { assert.equal(source.header.id, f.id); await Promise.resolve(); return seed; } }, { agentPreset: 'minimal' });
  assert.equal(value.after.agentPreset, 'minimal');
  assert.equal(value.handoffMode, 'model');
  assert.equal(value.modelReportId, modelReportId);
  const saved = JSON.parse(readFileSync(f.file(f.id), 'utf8')).events.find((event) => event.type === 'user/message').data.content[0].text;
  assert.ok(saved.endsWith(JSON.stringify(seed)));
  assert.equal(ResetJournal.load(f.home, value.operationId).events().at(-1).detail.modelReportId, modelReportId);
});

test('a rejected candidate cannot fork or replace storage and never falls back to recent sampling', async () => {
  const f = fixture();
  await assert.rejects(f.run({ buildHandoff: async () => { throw new Error('candidate expired'); } }), /candidate expired/);
  assert.equal(f.forkCalls(), 0);
  assert.deepEqual(readFileSync(f.file(f.id)), f.bytes);
  assert.equal(f.rows.at(-1).state, 'FAILED_UNCHANGED');
});

test('a committed reset reports releaseWarning without reversing the transaction', async () => {
  const f = fixture({ failReleaseRuntime: true });
  const value = await f.run();
  assert.equal(value.phase, 'DONE');
  assert.equal(value.verified, true);
  assert.match(value.releaseWarning, /injected release failure/);
  assert.match(value.releaseWarning, /请重新打开会话后再续写/);
  assert.equal(value.backupDeleted, undefined, 'unreleased runtime keeps the archived backup');
  assert.match(value.cleanupWarning, /已保留归档备份会话/);
  assert.ok(existsSync(f.file(value.forkId)));
  assert.equal(f.archived.has(value.forkId), true);
  const row = f.rows.find((r) => r.step === 'RELEASE_RUNTIME');
  assert.equal(row.state, 'WARN');
  assert.match(row.error, /injected release failure/);
  // 事务不翻案：重建后的会话仍为 1 轮交接，后续校验可用。
  assert.equal(value.after.totalTurns, 1);
  const again = await f.run();
  assert.equal(again.phase, 'DONE');
});

test('an unhealthy original keeps the archived backup instead of deleting it', async () => {
  const f = fixture({ unhealthyAfterRelease: true });
  const value = await f.run();
  assert.equal(value.phase, 'DONE');
  assert.equal(value.verified, true);
  assert.equal(value.backupDeleted, undefined);
  assert.match(value.cleanupWarning, /原会话提交后校验未通过/);
  assert.ok(existsSync(f.file(value.forkId)), 'backup fork remains stored');
  assert.equal(f.archived.has(value.forkId), true);
  assert.equal(f.workspaceSessions.has(value.forkId), true);
  assert.equal(f.rows.find((row) => row.step === 'ARCHIVE_DELETE').state, 'SKIPPED');
});

test('a stale source preset falls back to a data fork and still resets verified', async () => {
  const f = fixture({ stalePreset: true });
  const value = await f.run();
  assert.equal(value.phase, 'DONE');
  assert.equal(value.verified, true);
  assert.equal(f.forkCalls(), 1, 'host fork is attempted first');
  assert.equal(f.dataForkCalls(), 1, 'preset refusal uses the data fork fallback');
  assert.equal(value.backupDeleted, true, 'fallback backup is archived then deleted after verified reset');
  assert.equal(existsSync(f.file(value.forkId)), false, 'fallback backup storage is removed');
  assert.equal(f.archived.has(value.forkId), false);
  assert.equal(value.after.totalTurns, 1);
});

test('creation failure preserves the failed generation and restores exact original bytes', async () => {
  const f = fixture({ failCreate: true });
  await assert.rejects(f.run(), /已恢复原日志/);
  assert.deepEqual(readFileSync(f.file(f.id)), f.bytes);
  assert.equal(f.rows.at(-1).state, 'ROLLED_BACK');
  assert.equal(f.rows.some((row) => row.state === 'DONE'), false);
});

test('a verified committed reset is not rolled back when the optional history append fails', async () => {
  const f = fixture();
  const append = f.ledger.append;
  f.ledger.append = (row) => { if (row.state === 'DONE') throw new Error('injected history failure'); return append(row); };
  const value = await f.run();
  assert.equal(value.phase, 'DONE');
  assert.ok(value.auditWarning);
  assert.equal(ResetJournal.load(f.home, value.operationId).phase(), 'committed');
  assert.equal(JSON.parse(readFileSync(f.file(f.id), 'utf8')).events.filter((event) => event.type === 'turn/start').length, 1);
});

test('failed automatic recovery is HALTED, blocks another reset, and can be explicitly resumed', async (t) => {
  const f = fixture({ failCreate: true });
  const rename = fs.renameSync;
  let rejectRestore = true;
  const patched = t.mock.method(fs, 'renameSync', (from, to) => {
    if (rejectRestore && String(from).includes('original') && String(from).endsWith(f.id)) throw new Error('injected restore denial');
    return rename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => { patched.mock.restore(); syncBuiltinESMExports(); });
  await assert.rejects(f.run(), /请恢复原日志/);
  assert.equal(f.rows.at(-1).state, 'HALTED');
  const pending = recoveryStatus(f.home, f.id);
  assert.equal(pending.operations.length, 1);
  const count = f.forkCalls();
  await assert.rejects(f.run(), /未完成/);
  assert.equal(f.forkCalls(), count);
  rejectRestore = false;
  const value = await executeRecovery(f.ctx, f.ledger, f.lifecycle, f.home, { sessionId: f.id, operationId: pending.operations[0].operationId, confirmShortId: f.id.slice(8, 16) });
  assert.equal(value.phase, 'RECOVERED');
  assert.equal(value.verified, true);
  assert.deepEqual(readFileSync(f.file(f.id)), f.bytes);
  assert.equal(recoveryStatus(f.home, f.id).operations.length, 0);
});

test('a session that has gone on since its original came back is told as such', async () => {
  const f = fixture({ failCreate: true, failReleaseRuntime: true });
  await assert.rejects(f.run(), /请恢复原日志/);
  const [{ operationId }] = recoveryStatus(f.home, f.id).operations, place = join(f.file(f.id), '..');
  // The way back was cut off right after its first step, and the Host has added to the log since.
  fs.rmSync(place, { recursive: true });
  fs.renameSync(join(f.home, 'session-reset', 'quarantine', operationId, 'original', 'sessions', 'bucket', f.id), place);
  fs.appendFileSync(f.file(f.id), '\n');
  const value = await executeRecovery(f.ctx, f.ledger, f.lifecycle, f.home, { sessionId: f.id, operationId, confirmShortId: f.id.slice(8, 16) });
  assert.equal(value.phase, 'RECOVERED');
  assert.equal(value.wentOn, true);
  assert.deepEqual(readFileSync(f.file(f.id)), Buffer.concat([f.bytes, Buffer.from('\n')]));
});

function mockSchedules(f, { failResume = false, conflictOnPause, conflictOnResume, executionActive = false } = {}) {
  const task = (id, status, sessionId = f.id) => ({ id, status, target: { kind: 'session', sessionId }, updatedAt: 'original' });
  const rows = [task('first', 'active'), task('second', 'active'), task('prior-paused', 'paused'), task('prior-ended', 'ended'), task('other', 'active', 'other')];
  rows[0].executionActive = executionActive;
  const calls = [];
  let edits = 0;
  f.ctx.waterfall = async (_name, { sessionId }) => {
    const items = rows.filter(row => row.status === 'active' && row.target.sessionId === sessionId).map(({ id }) => ({ id }));
    return items.length ? [{ kind: 'schedule', items }] : [];
  };
  f.services.schedule = {
    async catalog() { return structuredClone(rows); },
    async edit({ id, expectedUpdatedAt, patch }, actor) {
      assert.equal(actor, f.id);
      const row = rows.find(row => row.id === id);
      calls.push([id, patch.active]);
      if (patch.active && failResume) throw new Error('no next occurrence');
      if (patch.active && id === conflictOnResume) row.updatedAt = 'changed-by-operator';
      if (!patch.active && id === conflictOnPause || row.updatedAt !== expectedUpdatedAt) return { code: 'schedule_conflict' };
      if (patch.active) assert.ok(!f.agents.has(f.id), 'do not re-arm against the rebuilt runtime');
      row.status = patch.active ? 'active' : 'paused';
      row.updatedAt = `edit ${++edits}`;
      return structuredClone(row);
    },
  };
  const fork = f.services.sessionController.fork;
  f.services.sessionController.fork = (request) => {
    assert.deepEqual(rows.slice(0, 2).map(row => row.status), ['paused', 'paused']);
    return fork(request);
  };
  return { rows, calls };
}

test('a reset that was left half-way is ended beside active schedules: paused for it, re-armed when the original is back', async (t) => {
  const f = fixture({ failCreate: true }), rename = fs.renameSync;
  let rejectRestore = true;
  const patched = t.mock.method(fs, 'renameSync', (from, to) => {
    if (rejectRestore && String(from).includes('original') && String(from).endsWith(f.id)) throw new Error('injected restore denial');
    return rename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => { patched.mock.restore(); syncBuiltinESMExports(); });
  await assert.rejects(f.run(), /请恢复原日志/);
  const [{ operationId }] = recoveryStatus(f.home, f.id).operations;
  const recover = () => executeRecovery(f.ctx, f.ledger, f.lifecycle, f.home, { sessionId: f.id, operationId, confirmShortId: f.id.slice(8, 16) });
  const { rows, calls } = mockSchedules(f), schedules = f.ctx.waterfall;
  // Work that is under way still stands in the way, and no schedule is touched for it.
  f.ctx.waterfall = async (...asked) => [...await schedules(...asked), { kind: 'turn', items: [] }];
  await assert.rejects(recover(), /后台活动，请等当前任务结束后再恢复/);
  assert.deepEqual(calls, []);
  // As long as the original is not back they stay paused, and it is said which.
  f.ctx.waterfall = schedules;
  await assert.rejects(recover(), /恢复未完成.*first、second/);
  assert.deepEqual(rows.map((row) => row.status), ['paused', 'paused', 'paused', 'ended', 'active']);
  // Asked for once more it finds them paused by itself: it still says which, and starts them with the original.
  calls.length = 0;
  await assert.rejects(recover(), /恢复未完成.*first、second/);
  assert.deepEqual(calls, []);
  rejectRestore = false;
  const receipt = await recover();
  assert.equal(receipt.phase, 'RECOVERED');
  assert.equal(receipt.schedulesResumed, 2);
  assert.equal(receipt.scheduleWarning, undefined);
  assert.deepEqual(calls, [['first', true], ['second', true]]);
  assert.deepEqual(rows.map((row) => row.status), ['active', 'active', 'paused', 'ended', 'active']);
  assert.deepEqual(readFileSync(f.file(f.id)), f.bytes);
});

test('the schedules a reset had paused start again when that very reset is ended, but for those that were changed since or whose pause was cut off', async (t) => {
  const rename = fs.renameSync;
  let rejectRestore;
  const patched = t.mock.method(fs, 'renameSync', (from, to) => {
    if (rejectRestore && String(from).includes('original')) throw new Error('injected restore denial');
    return rename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => { patched.mock.restore(); syncBuiltinESMExports(); });
  const again = (f, operationId, lifecycle = f.lifecycle) => executeRecovery(f.ctx, f.ledger, lifecycle, f.home, { sessionId: f.id, operationId, confirmShortId: f.id.slice(8, 16) });
  for (const [meanwhile, started, named] of [
    [() => {}, ['first', 'second'], undefined],
    [({ rows }) => { rows[1].updatedAt = 'changed by somebody'; }, ['first'], /second/],
    [({ rows }) => { rows.splice(1, 1); }, ['first'], undefined],
    // It belongs to another session now.
    [({ rows }) => { rows[1].target.sessionId = 'other'; }, ['first'], undefined],
    [({ f }) => { f.rows.splice(f.rows.findIndex((row) => row.step === 'SCHEDULE_PAUSE' && row.state === 'DONE' && row.detail.taskId === 'first'), 1); }, ['second'], /first/],
    [({ f, rows }) => { f.rows.splice(f.rows.findIndex((row) => row.step === 'SCHEDULE_PAUSE' && row.state === 'DONE' && row.detail.taskId === 'first'), 1); delete rows[0].updatedAt; }, ['second'], /first/],
    [({ rows }) => { Object.assign(rows[0], { status: 'active', updatedAt: 'by hand' }); }, ['first', 'second'], undefined],
    // It had started that one again itself, and somebody has paused it since.
    [({ f, rows, operationId }) => { f.ledger.append({ operationId, sessionId: f.id, step: 'SCHEDULE_RESUME', state: 'DONE', detail: { taskId: 'first' } }); rows[0].updatedAt = 'by hand'; }, ['second'], undefined],
  ]) {
    rejectRestore = true;
    const f = fixture({ failCreate: true }), { rows, calls } = mockSchedules(f);
    await assert.rejects(f.run(), /请恢复原日志.*first、second/);
    assert.deepEqual(rows.slice(0, 2).map((row) => row.status), ['paused', 'paused']);
    const [{ operationId }] = recoveryStatus(f.home, f.id).operations;
    // Another operation's are its own.
    f.ledger.append({ operationId: 'another', sessionId: f.id, step: 'SCHEDULE_PAUSE', state: 'DONE', detail: { taskId: 'prior-paused', pausedAtVersion: rows[2].updatedAt } });
    rejectRestore = false; calls.length = 0;
    // As long as the original is not on its way back they rest.
    await assert.rejects(again(f, operationId, { ...f.lifecycle, run: (sid, operation) => f.lifecycle.run(sid, (lease) => operation({ ...lease, release: async () => { throw new Error('injected release denial'); } })) }), /injected release denial/);
    assert.deepEqual(calls, []);
    meanwhile({ f, rows, operationId });
    const receipt = await again(f, operationId);
    assert.equal(receipt.schedulesResumed, started.length);
    assert.deepEqual(calls.filter(([, active]) => active).map(([id]) => id).sort(), started);
    if (named) assert.match(receipt.scheduleWarning, named); else assert.equal(receipt.scheduleWarning, undefined);
    assert.deepEqual(rows.filter((row) => started.includes(row.id)).map((row) => row.status), started.map(() => 'active'));
  }
});

test('which of a schedule\'s pauses was the last is told by its time, not by the names of the ledgers each start of the Host keeps', async (t) => {
  const rename = fs.renameSync;
  let rejectRestore = true;
  const patched = t.mock.method(fs, 'renameSync', (from, to) => {
    if (rejectRestore && String(from).includes('original')) throw new Error('injected restore denial');
    return rename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => { patched.mock.restore(); syncBuiltinESMExports(); });
  let clock = Date.now();
  t.mock.method(Date, 'now', () => ++clock);
  for (const refusedFirst of [true, false]) {
    const f = fixture({ failCreate: true }), { rows } = mockSchedules(f);
    let starts = 9, ledger;
    // The later a start, the earlier its ledger stands in the folder.
    const start = () => { ledger = new Ledger(f.home); Object.assign(ledger, { path: join(f.home, 'session-reset', `operations-${starts--}.jsonl`) }); };
    const recover = (operationId) => executeRecovery(f.ctx, ledger, f.lifecycle, f.home, { sessionId: f.id, operationId, confirmShortId: f.id.slice(8, 16) });
    rejectRestore = true; start();
    await assert.rejects(executeReset(f.ctx, ledger, f.lifecycle, f.home, { sessionId: f.id, confirmShortId: f.id.slice(8, 16) }, { defaultK: 12, handoffHardCapKB: 512, buildHandoff: () => ({ k: 12, recent_messages: [{ role: 'user', text: 'task history' }] }) }), /请恢复原日志/);
    const [{ operationId }] = recoveryStatus(f.home, f.id).operations;
    // Somebody starts them again by hand.
    for (const row of rows.slice(0, 2)) Object.assign(row, { status: 'active', updatedAt: 'by hand' });
    if (refusedFirst) {
      const kept = join(f.home, 'session-reset', 'quarantine', operationId, 'original', 'sessions', 'bucket', f.id, 'session.json');
      writeFileSync(kept, 'damaged');
      await assert.rejects(recover(operationId), /恢复未完成/);
      assert.deepEqual(rows.slice(0, 2).map((row) => row.status), ['active', 'active']);
      writeFileSync(kept, f.bytes);
    }
    start();
    await assert.rejects(recover(operationId), /恢复未完成.*first、second/);
    assert.deepEqual(rows.slice(0, 2).map((row) => row.status), ['paused', 'paused']);
    rejectRestore = false; start();
    const receipt = await recover(operationId);
    assert.deepEqual([receipt.schedulesResumed, receipt.scheduleWarning], [2, undefined], String(refusedFirst));
    assert.deepEqual(rows.slice(0, 2).map((row) => row.status), ['active', 'active']);
  }
});

test('a schedule that changes while a recovery pauses it ends that recovery, in its own words', async () => {
  const f = fixture({ failCreate: true, failReleaseRuntime: true });
  await assert.rejects(f.run(), /请恢复原日志/);
  const [{ operationId }] = recoveryStatus(f.home, f.id).operations, { rows, calls } = mockSchedules(f, { conflictOnPause: 'second' });
  await assert.rejects(executeRecovery(f.ctx, f.ledger, f.lifecycle, f.home, { sessionId: f.id, operationId, confirmShortId: f.id.slice(8, 16) }), /定时任务 second 状态已变化，未执行恢复/);
  assert.deepEqual(calls, [['first', false], ['second', false], ['first', true]]);
  assert.deepEqual(rows.slice(0, 2).map((row) => row.status), ['active', 'active']);
});

test('a recovery that is refused before anything was moved leaves the schedules as it found them, and names those that rest since the reset', async (t) => {
  const rename = fs.renameSync;
  let rejectRestore = true;
  const patched = t.mock.method(fs, 'renameSync', (from, to) => {
    if (rejectRestore && String(from).includes('original')) throw new Error('injected restore denial');
    return rename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => { patched.mock.restore(); syncBuiltinESMExports(); });
  const f = fixture({ failCreate: true }), { rows, calls } = mockSchedules(f);
  await assert.rejects(f.run(), /请恢复原日志/);
  rejectRestore = false;
  const [{ operationId }] = recoveryStatus(f.home, f.id).operations;
  const recover = (release = async () => {}) => executeRecovery(f.ctx, f.ledger, { ...f.lifecycle, run: (sid, operation) => f.lifecycle.run(sid, (lease) => operation({ ...lease, release })) }, f.home, { sessionId: f.id, operationId, confirmShortId: f.id.slice(8, 16) });
  // Somebody has started the first one again, and the original is damaged.
  Object.assign(rows[0], { status: 'active', updatedAt: 'by hand' });
  const kept = join(f.home, 'session-reset', 'quarantine', operationId, 'original', 'sessions', 'bucket', f.id, 'session.json');
  writeFileSync(kept, 'damaged');
  for (let n = 0; n < 2; n++) {
    calls.length = 0;
    // The runtime is released only once all of them rest.
    await assert.rejects(recover(async () => { assert.deepEqual(rows.slice(0, 2).map((row) => row.status), ['paused', 'paused']); }), /恢复未完成.*恢复：second。请先确认会话已安全恢复/);
    assert.deepEqual(calls, [['first', false], ['first', true]]);
    assert.deepEqual(rows.slice(0, 2).map((row) => row.status), ['active', 'paused']);
    assert.match(ResetJournal.load(f.home, operationId).events().at(-1).detail.error, /原件不完整/);
  }
  // The same when its runtime cannot be released.
  calls.length = 0;
  await assert.rejects(recover(async () => { throw new Error('injected release denial'); }), /injected release denial/);
  assert.deepEqual(calls, [['first', false], ['first', true]]);
  // Where its own record cannot be read any more nobody knows whether something was moved: they rest.
  calls.length = 0;
  const damaged = join(f.home, 'session-reset', 'transactions', operationId, 'events', '99999999-damaged.json');
  await assert.rejects(recover(async () => writeFileSync(damaged, 'damaged')), /恢复未完成.*second、first/);
  assert.deepEqual(calls, [['first', false]]);
  fs.rmSync(damaged);
  writeFileSync(kept, f.bytes);
  assert.equal((await recover()).schedulesResumed, 2);
  assert.deepEqual(rows.slice(0, 2).map((row) => row.status), ['active', 'active']);
});

test('reset pauses only its active schedules before backup and re-arms the same tasks after release', async () => {
  const f = fixture();
  const { rows, calls } = mockSchedules(f);
  const receipt = await f.run();
  assert.equal(receipt.schedulesResumed, 2);
  assert.deepEqual(calls, [['first', false], ['second', false], ['first', true], ['second', true]]);
  assert.deepEqual(rows.map(row => row.status), ['active', 'active', 'paused', 'ended', 'active']);
  assert.equal(f.rows.filter(row => row.step === 'SCHEDULE_PAUSE' && row.state === 'INTENT').length, 2);
});

test('busy schedules refuse before any task edit or backup', async () => {
  const f = fixture();
  const { calls } = mockSchedules(f, { executionActive: true });
  await assert.rejects(f.run(), /定时任务在执行/);
  assert.deepEqual(calls, []);
  assert.equal(f.forkCalls(), 0);
});

test('a partial pause is compensated without forking on a schedule version conflict', async () => {
  const f = fixture();
  const { rows, calls } = mockSchedules(f, { conflictOnPause: 'second' });
  await assert.rejects(f.run(), /second.*状态已变化/);
  assert.equal(f.forkCalls(), 0);
  assert.deepEqual(calls, [['first', false], ['second', false], ['first', true]]);
  assert.deepEqual(rows.slice(0, 2).map(row => row.status), ['active', 'active']);
});

test('schedules resume after verified rollback, never while the rebuilt runtime cannot be released', async () => {
  const rolledBack = fixture({ failCreate: true });
  const { rows } = mockSchedules(rolledBack);
  await assert.rejects(rolledBack.run(), /已恢复原日志/);
  assert.deepEqual(rows.slice(0, 2).map(row => row.status), ['active', 'active']);
  assert.deepEqual(readFileSync(rolledBack.file(rolledBack.id)), rolledBack.bytes);

  const unreleased = fixture({ failReleaseRuntime: true });
  const { calls } = mockSchedules(unreleased);
  const receipt = await unreleased.run();
  assert.equal(receipt.phase, 'DONE');
  assert.match(receipt.scheduleWarning, /请先确认会话已安全恢复/);
  assert.deepEqual(calls, [['first', false], ['second', false]]);
});

test('a resume conflict does not overwrite the operator or reverse a committed reset', async () => {
  const f = fixture();
  const { rows } = mockSchedules(f, { conflictOnResume: 'first' });
  const receipt = await f.run();
  assert.equal(receipt.phase, 'DONE');
  assert.equal(receipt.schedulesResumed, 1);
  assert.match(receipt.scheduleWarning, /first/);
  assert.equal(rows[0].updatedAt, 'changed-by-operator');
  assert.equal(rows[0].status, 'paused');
  assert.equal(ResetJournal.load(f.home, receipt.operationId).phase(), 'committed');
});

test('a schedule with no next occurrence stays paused and is reported without undoing the reset', async () => {
  const f = fixture();
  const { rows } = mockSchedules(f, { failResume: true });
  const receipt = await f.run();
  assert.equal(receipt.phase, 'DONE');
  assert.equal(receipt.schedulesResumed, undefined);
  assert.match(receipt.scheduleWarning, /first、second/);
  assert.deepEqual(rows.slice(0, 2).map(row => row.status), ['paused', 'paused']);
});

test('background activity refuses before creating any backup or changing source data', async () => {
  const f = fixture({ activity: [{ kind: 'job' }] });
  await assert.rejects(f.run(), /后台活动/);
  assert.equal(f.forkCalls(), 0);
  assert.deepEqual(readFileSync(f.file(f.id)), f.bytes);
  assert.equal(f.rows.length, 0);
});
