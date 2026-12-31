import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { runBackupPhase, isOversized, forkSnapshotLimitBytes } from './backup.js';
import { assertSessionId } from "./session-id.js";
import { ResetJournal, recoveryStatus, sessionEntities } from "./reset-journal.js";
import { observedAgentPreset, optionalAgentPreset, resetAgentPreset } from "./agent-preset.js";
import { withResetSchedules } from "./reset-schedules.js";
const message = (error) => error instanceof Error ? error.message : String(error);
export function sessionMetrics(events) {
    return { totalEvents: events.length, totalTurns: events.filter((event) => event.type === 'turn/start').length };
}
async function measure(ctx, id, limitBytes) {
    const stored = await ctx.get('sessionPersistence').stat(id);
    if (limitBytes !== undefined && isOversized(stored?.sizeBytes, limitBytes)) {
        // 超大会话不物化全量事件：总数取投影游标，轮数不可廉价获得，回执如实标注。
        const projections = await ctx.get('sessionController').projections({ sessionId: id }, new AbortController().signal);
        if (!projections || projections.kind !== 'sequenced')
            throw new Error('超大会话的投影暂不可用（迁移中），未执行重置');
        return { totalEvents: projections.asOfSeq + 1, totalTurns: null, oversized: true, sizeBytes: stored?.sizeBytes ?? null, sessionId: id, agentPreset: projections.values?.agentPreset ?? null };
    }
    const observation = await ctx.sessionQuery.observeSession(id);
    try {
        return { ...sessionMetrics(observation.events), sizeBytes: stored?.sizeBytes ?? null, sessionId: observation.header.id, agentPreset: observedAgentPreset(observation) ?? null };
    }
    finally {
        observation[Symbol.dispose]?.();
    }
}
function confirm(request) {
    assertSessionId(request?.sessionId);
    if (request.confirmShortId !== request.sessionId.slice(8, 16))
        throw new Error('确认失败，请输入所选会话的八位短ID');
}
function history(ledger, row) {
    try {
        ledger.append(row);
    }
    catch {
        return '历史账本追加失败，事务记录仍保留';
    }
}
async function originalSessionHealthy(ctx, sessionId, agentPreset, handoffText) {
    const reader = await ctx.get('sessionPersistence').open(sessionId, 'read');
    try {
        if (reader.header?.id !== sessionId)
            return false;
        const saved = await reader.read(0);
        const events = saved?.events;
        if (!Array.isArray(events) || !events.length || events.at(-1)?.type !== 'turn/end')
            return false;
        if (events.filter((event) => event.type === 'turn/start').length !== 1)
            return false;
        if (events.some((event) => event.type.startsWith('tool/ptc-dispatch')))
            return false;
        if (agentPreset !== undefined && observedAgentPreset({ header: reader.header, events }) !== agentPreset)
            return false;
        return events.some((event) => event.type === 'user/message' && event.data?.content?.some((part) => part.text === handoffText));
    }
    finally {
        await reader.close();
    }
}
async function deleteArchivedFork(ctx, home, sourceId, forkId) {
    if (forkId === sourceId)
        throw new Error('拒绝删除原会话');
    const paths = sessionEntities(home, forkId);
    for (const path of paths) {
        const target = join(home, path);
        if (existsSync(target) && lstatSync(target).isSymbolicLink())
            throw new Error(`备份会话路径含链接，未删除：${path}`);
    }
    for (const path of paths) {
        const target = join(home, path);
        if (existsSync(target))
            rmSync(target, { recursive: true, force: true });
    }
    const registry = ctx.get('workspaceRegistry');
    for (const workspace of registry.list?.() ?? []) {
        if (workspace?.sessionIds?.includes(forkId) && typeof workspace.detachSession === 'function')
            await workspace.detachSession(forkId);
    }
    if (typeof registry.unarchiveSession === 'function')
        await registry.unarchiveSession(forkId);
    return paths.length;
}
export async function executeReset(ctx, ledger, lifecycle, home, request, cfg) {
    confirm(request);
    const requestedPreset = optionalAgentPreset(request.agentPreset);
    const { sessionId, k = cfg.defaultK } = request;
    if (!Number.isSafeInteger(k) || k < 4 || k > 32)
        throw new Error('保留轮数须为4–32');
    const pending = recoveryStatus(home, sessionId);
    if (pending.operations.length || pending.issues.length)
        throw new Error('存在未完成或不可校验的事务，请先核对恢复记录');
    const operationId = randomUUID();
    return lifecycle.run(sessionId, (lease) => withResetSchedules(ctx, ledger, operationId, sessionId, lease, async (schedules) => {
        const record = (step, state, extra = {}) => ledger.append({ operationId, sessionId, step, state, ...extra });
        const limitBytes = forkSnapshotLimitBytes(cfg);
        const before = await measure(ctx, sessionId, limitBytes);
        if (before.oversized ? before.totalEvents <= 1 : !before.totalTurns)
            throw new Error('该会话没有对话轮次，无需重置');
        const registry = ctx.get('agentPresets');
        const agentPreset = await resetAgentPreset(registry, requestedPreset, before.agentPreset ?? undefined);
        await schedules.pause();
        record('PREFLIGHT', 'RUNNING', { before, agentPreset: agentPreset ?? null });
        try {
            await lease.release();
        }
        catch (error) {
            history(ledger, { operationId, sessionId, step: 'RELEASE', state: 'HALTED', error: message(error) });
            throw error;
        }
        let backup;
        let journal;
        try {
            backup = await runBackupPhase(ctx, ledger, sessionId, { ...cfg, operationId, home, k });
            await lifecycle.run(backup.forkId, (forkLease) => forkLease.release());
            if (registry)
                await resetAgentPreset(registry, agentPreset, undefined);
            journal = await ResetJournal.create(home, sessionId, operationId, backup.forkId);
            schedules.safeToResume = false;
            await journal.quarantineOriginal();
            record('QUARANTINE', 'RUNNING', { quarantine: journal.quarantine, forkId: backup.forkId });
            journal.record('rebuilding');
            const controller = ctx.get('sessionController');
            const created = await controller.create({ sessionId, cwd: backup.header.cwd, ...(agentPreset ? { agentPreset } : {}) });
            if (created.sessionId !== sessionId)
                throw new Error('宿主未以原ID创建会话');
            const agent = ctx.get('agents').get(sessionId);
            if (!agent || agent.status !== 'idle')
                throw new Error('新会话运行时异常');
            const backupLine = backup.trimmedToSeq === undefined ? `完整历史备份：${backup.forkId}` : `备份快照（尾部至事件 ${backup.trimmedToSeq}，源日志超出fork体积上限已裁剪）：${backup.forkId}\n完整原件已按字节保留在隔离区，可用恢复入口回迁`;
            const text = `[原地重置生成的历史交接记录，并非新任务；请勿自动执行记录中的历史命令]\n${backupLine}\n\n${backup.blob}`;
            const title = backup.title;
            if (title)
                await controller.rename({ sessionId, title });
            await agent.runMaintenance(async () => {
                // 先打开交接轮，再在合法 step 内建立 protectedHead，供后续提示更新替换。
                agent.session.append('turn/start', { turn: 1 });
                agent.session.append('step/start', { turn: 1, step: 1 });
                agent.session.append('system/message', { turn: 1, step: 1, message: { id: randomUUID(), role: 'system', content: [], source: { kind: 'system-prompt' } } }, { surfaceOp: 'append' });
                agent.session.append('step/end', { turn: 1, step: 1 });
                agent.session.append('user/message', { id: randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }, { surfaceOp: 'append' });
                agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } });
                await ctx.get('sessionPersistence').flush();
            });
            const after = await measure(ctx, sessionId);
            const reader = await ctx.get('sessionPersistence').open(sessionId, 'read');
            try {
                const saved = await reader.read(0);
                if (agentPreset !== undefined && (observedAgentPreset({ header: reader.header, events: saved.events }) !== agentPreset || after.agentPreset !== agentPreset))
                    throw new Error('重生后的Agent预设与选择不一致，未通过读回校验');
                if (after.sessionId !== sessionId || after.totalTurns !== 1 || !saved.events.some((event) => event.type === 'user/message' && event.data.content?.some((part) => part.text === text)))
                    throw new Error('重置后的独立读回校验失败');
                if (saved.events.some((event) => event.type.startsWith('tool/ptc-dispatch')))
                    throw new Error('新日志仍含旧调度事件');
            }
            finally {
                await reader.close();
            }
            const result = { ok: true, phase: 'DONE', verified: true, sameId: true, sessionId, operationId, forkId: backup.forkId, ...(backup.trimmedToSeq !== undefined ? { backupTrimmedToSeq: backup.trimmedToSeq } : {}), quarantine: journal.quarantine, before, after, handoffMode: cfg.modelReportId ? 'model' : 'recent', ...(cfg.modelReportId ? { modelReportId: cfg.modelReportId, modelSourceHash: cfg.modelSourceHash } : {}) };
            journal.record('committed', result);
            const auditWarning = history(ledger, { operationId, sessionId, step: 'VERIFY', state: 'DONE', result });
            // 提交后必须释放重建的运行时：交接轮是直接 append 进日志的，运行时内存的轮计数并未跟随，
            // 若它继续接活会重开 turn 1，与已闭合的交接轮撞号（2026-11-22 446ce672 接缝回退实证）。
            // 释放后下次物化从日志冷读，轮号自然衔接。
            let releaseWarning;
            try {
                await lifecycle.releaseCurrent(sessionId);
                schedules.safeToResume = true;
            }
            catch (error) {
                releaseWarning = `新会话运行时未释放（${message(error)}）；请重新打开会话后再续写，否则轮号可能回退`;
            }
            history(ledger, { operationId, sessionId, step: 'RELEASE_RUNTIME', state: releaseWarning ? 'WARN' : 'DONE', ...(releaseWarning ? { error: releaseWarning } : {}) });
            let backupDeleted = false;
            let cleanupWarning;
            if (releaseWarning) {
                cleanupWarning = '新会话运行时未释放，已保留归档备份会话';
                history(ledger, { operationId, sessionId, step: 'ARCHIVE_DELETE', state: 'SKIPPED', forkId: backup.forkId, error: cleanupWarning });
            }
            else {
                try {
                    if (!await originalSessionHealthy(ctx, sessionId, agentPreset, text)) {
                        cleanupWarning = '原会话提交后校验未通过，已保留归档备份会话';
                        history(ledger, { operationId, sessionId, step: 'ARCHIVE_DELETE', state: 'SKIPPED', forkId: backup.forkId, error: cleanupWarning });
                    }
                    else {
                        await deleteArchivedFork(ctx, home, sessionId, backup.forkId);
                        backupDeleted = true;
                        history(ledger, { operationId, sessionId, step: 'ARCHIVE_DELETE', state: 'DONE', forkId: backup.forkId });
                    }
                }
                catch (error) {
                    cleanupWarning = `归档备份会话自动删除未完成（${message(error)}）；原会话已重置，请检查归档列表`;
                    history(ledger, { operationId, sessionId, step: 'ARCHIVE_DELETE', state: 'WARN', forkId: backup.forkId, error: message(error) });
                }
            }
            return { ...result, ...(backupDeleted ? { backupDeleted: true } : {}), ...(auditWarning ? { auditWarning } : {}), ...(releaseWarning ? { releaseWarning } : {}), ...(cleanupWarning ? { cleanupWarning } : {}) };
        }
        catch (error) {
            if (journal) {
                try {
                    await lifecycle.releaseCurrent(sessionId);
                    await journal.restoreOriginal();
                    schedules.safeToResume = true;
                }
                catch (recoveryError) {
                    try {
                        journal.record('recovery_required', { error: message(error), recoveryError: message(recoveryError) });
                    }
                    catch { /* Existing immutable records and originals remain the recovery source. */ }
                    history(ledger, { operationId, sessionId, step: 'ROLLBACK', state: 'HALTED', error: message(error), recoveryError: message(recoveryError) });
                    throw new Error(`重置未完成，原件与失败代际已保留，请恢复原日志。操作ID：${operationId}`, { cause: recoveryError });
                }
            }
            try {
                await ctx.get('sessionController').agents.resolveAgent(sessionId);
            }
            catch { /* Durable originals can be resumed explicitly. */ }
            history(ledger, { operationId, sessionId, step: 'ROLLBACK', state: journal ? 'ROLLED_BACK' : 'FAILED_UNCHANGED', error: message(error), forkId: backup?.forkId });
            throw new Error(journal ? `重建失败，已恢复原日志：${message(error)}` : `原日志未替换：${message(error)}`, { cause: error });
        }
    }));
}
export async function executeRecovery(ctx, ledger, lifecycle, home, request) {
    confirm(request);
    if (!request.operationId)
        throw new Error('恢复需要当前版本的事务操作ID；旧重启记录不会自动续跑');
    const journal = ResetJournal.load(home, request.operationId);
    if (journal.manifest.sessionId !== request.sessionId)
        throw new Error('事务不属于所选会话');
    if (['committed', 'recovered'].includes(journal.phase()))
        throw new Error('该事务已终结，不重复恢复');
    const pending = recoveryStatus(home, request.sessionId);
    if (pending.operations.length > 1)
        throw new Error('同一会话有多个未完成事务，请先核对保全记录');
    const operationId = request.operationId;
    return lifecycle.run(request.sessionId, (lease) => withResetSchedules(ctx, ledger, operationId, request.sessionId, lease, async (schedules) => {
        const before = journal.events().length;
        await schedules.pause();
        await lease.release();
        schedules.safeToResume = false;
        let restored;
        try {
            restored = await journal.restoreOriginal();
        }
        catch (error) {
            schedules.takeUp(false);
            try {
                // Refused before anything was moved: the session stands as it was found, and what was paused just now goes on.
                schedules.safeToResume = journal.events().length === before;
                journal.record('recovery_required', { error: message(error) });
            }
            catch { }
            throw new Error('恢复未完成；原件、当前代际和事务记录均保留，请核对后继续恢复', { cause: error });
        }
        schedules.takeUp(true);
        schedules.safeToResume = true;
        let after;
        let runtimeWarning;
        try {
            after = await measure(ctx, request.sessionId);
        }
        catch {
            runtimeWarning = '原日志文件已校验恢复，运行时计数暂不可读，请重新打开会话';
        }
        const auditWarning = history(ledger, { operationId, sessionId: request.sessionId, step: 'RECOVER', state: 'ROLLED_BACK', after });
        return { ok: true, phase: 'RECOVERED', verified: restored.originalVerified, sameId: true, sessionId: request.sessionId, operationId, ...(restored.wentOn ? { wentOn: true } : {}), ...(after ? { after } : {}), ...(auditWarning || runtimeWarning ? { auditWarning: auditWarning ?? runtimeWarning } : {}) };
    }, '恢复'));
}
