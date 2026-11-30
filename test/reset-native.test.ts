import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { executeReset } from '../dist/reset-transaction.js';
import { createSessionLifecycle } from '../lib/session-lifecycle.js';

// Host packages are supplied by the explicit native-test launcher, never a live profile.
const runtime = process.env.DSH_RESET_RUNTIME_ROOT;
const testRoot = process.env.DSH_RESET_TEST_ROOT;
if (!runtime || !testRoot) throw new Error('Run node --run test:native -- --runtime-root <packages> --task <key>');
const load = (name: string) => import(pathToFileURL(join(runtime, name, 'lib/index.js')).href);
const [{ Context, symbols }, llm, session, projection, prompt, tools, nativeTools, agents, loop, jsonl] = await Promise.all([
  load('cordis'), load('dsh-llm'), load('dsh-session'), load('dsh-session-projection'),
  load('dsh-system-prompt'), load('dsh-tools'), load('dsh-tool-executor-native'), load('dsh-agent'),
  load('dsh-agent-loop'), load('dsh-session-persistence-jsonl'),
]);

// Dynamic imports match the selected Host build; no independently installed Host types are assumed.
class ScriptedModel extends llm.LlmAdapter {
  calls = 0;
  async resolveModel(provider: string, model: string) { return { provider, id: model, name: model }; }
  async *stream() {
    this.calls++;
    yield { type: 'block-start', index: 0, blockType: 'text' };
    yield { type: 'text-delta', index: 0, text: 'synthetic response' };
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'synthetic response' } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  }
}

async function fixture() {
  const home = await mkdtemp(join(testRoot!, 'fixture-'));
  const ctx = new Context();
  let lifecycle: ReturnType<typeof createSessionLifecycle> | undefined;
  try {
    await ctx.plugin(llm.default);
    await ctx.plugin(session.default);
    await ctx.plugin(projection.default);
    await ctx.plugin(prompt.default);
    await ctx.plugin(tools.default);
    await ctx.plugin(nativeTools);
    await ctx.plugin(agents.default);
    await ctx.plugin(jsonl, { root: join(home, 'sessions') });
    await ctx.plugin(loop.default, { agents: [] });
    const model = new ScriptedModel();
    ctx.llm.registerAdapter(['synthetic'], model);
    const agentOptions = { provider: 'synthetic', model: 'synthetic' };
    const observe = async (id: string) => {
      const reader = await ctx.sessionPersistence.open(id, 'read');
      try { return { header: reader.header, events: (await reader.read(0)).events, [Symbol.dispose]() {} }; }
      finally { await reader.close(); }
    };
    // These narrow API adapters delegate creation, replay and backup to real Host factories.
    // They intentionally omit unrelated browser/workspace/model-provider composition.
    const controller = {
      ctx,
      async create({ sessionId, cwd }: { sessionId: string; cwd: string }) {
        await ctx.agentLoop.createAgent(ctx, { sessionId, meta: { cwd }, agentOptions });
        return { sessionId };
      },
      async fork({ sessionId, atSeq }: { sessionId: string; atSeq: number }) {
        const source = await observe(sessionId);
        const forkId = 'session-' + randomUUID();
        await ctx.agentLoop.createAgent(ctx, { sessionId: forkId, meta: { cwd: source.header.cwd },
          seed: source.events.filter((event: { seq: number }) => event.seq <= atSeq), agentOptions });
        return { sessionId: forkId };
      },
      async rename({ sessionId, title }: { sessionId: string; title: string }) {
        ctx.agents.get(sessionId).session.append('session/title', { title, messageSeqs: [] });
      },
      agents: {
        ctx,
        async resolveAgent(sessionId: string) {
          const live = ctx.agents.get(sessionId);
          if (live) return { agent: live };
          const owned = await ctx.agentLoop.resume(ctx, { resumeSessionId: sessionId, agentOptions });
          return { agent: owned.agent };
        },
      },
    };
    ctx.provide('sessionController', controller);
    ctx.provide('sessionQuery', { observeSession: observe });
    ctx.provide('workspaceRegistry', { async archiveSession() {} });
    lifecycle = createSessionLifecycle(ctx, symbols);
    const sessionId = 'session-' + randomUUID();
    const original = (await ctx.agentLoop.createAgent(ctx, { sessionId, meta: { cwd: home }, agentOptions })).agent;
    original.followup(llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'synthetic original task' }] }));
    await original.whenIdle();
    await ctx.sessionPersistence.flush();
    assert.equal(model.calls, 1);
    const records: Record<string, unknown>[] = [];
    const ledger = { append(row: Record<string, unknown>) { records.push(row); return row; } };
    return { home, ctx, model, sessionId, original, lifecycle, controller, observe, ledger,
      async dispose() {
        await lifecycle!.dispose();
        await ctx.fiber.dispose();
        await rm(home, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await lifecycle?.dispose();
    await ctx.fiber.dispose();
    await rm(home, { recursive: true, force: true });
    throw error;
  }
}

for (const sourceKind of ['user', 'a2a-relay']) {
  test('full committed reset resumes ' + sourceKind + ' as turn 2 and survives a cold read', { timeout: 10_000 }, async () => {
    const f = await fixture();
    try {
      const result = await executeReset(f.ctx, f.ledger, f.lifecycle, f.home,
        { sessionId: f.sessionId, confirmShortId: f.sessionId.slice(8, 16) },
        { defaultK: 12, handoffHardCapKB: 512, buildHandoff: () => ({ kind: 'handoff-seed', k: 12,
          recent_messages: [{ role: 'user', text: 'synthetic retained task' }] }) });
      assert.equal(result.phase, 'DONE');
      assert.equal(result.verified, true);
      assert.equal(result.releaseWarning, undefined);
      const resumed = (await f.controller.agents.resolveAgent(f.sessionId)).agent;
      assert.notEqual(resumed, f.original);
      resumed.followup(llm.createUserMessage({ source: { kind: sourceKind }, content: [{ type: 'text', text: 'continue synthetic retained task' }] }));
      await resumed.whenIdle();
      assert.equal(f.model.calls, 2, 'the continuation must reach the scripted model');
      assert.equal(resumed.session.snapshotEvents().filter((e: { type: string }) => e.type === 'turn/end').at(-1).data.reason.kind, 'completed');
      await f.lifecycle.run(f.sessionId, (lease: { release(): Promise<void> }) => lease.release());
      // A fresh backend instance cannot reuse the reset writer's decode cache.
      const coldContext = new Context();
      let cold;
      try {
        await coldContext.plugin(jsonl, { root: join(f.home, 'sessions') });
        const reader = await coldContext.sessionPersistence.open(f.sessionId, 'read');
        try { cold = await reader.read(0); }
        finally { await reader.close(); }
      } finally { await coldContext.fiber.dispose(); }
      assert.deepEqual(cold.events.filter((e: { type: string }) => e.type === 'turn/start').map((e: { data: { turn: number } }) => e.data.turn), [1, 2]);
      const reopened = (await f.controller.agents.resolveAgent(f.sessionId)).agent;
      assert.deepEqual(reopened.session.snapshotEvents().filter((e: { type: string }) => e.type === 'turn/start').map((e: { data: { turn: number } }) => e.data.turn), [1, 2]);
      const evidence = { sourceKind, turns: [1, 2], coldReplay: 'VALID', phase: result.phase, modelCalls: f.model.calls };
      await writeFile(join(testRoot!, 'result-' + sourceKind + '.json'), JSON.stringify(evidence, null, 2) + '\n');
    } finally { await f.dispose(); }
  });
}
