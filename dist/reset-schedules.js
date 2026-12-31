function resetSchedules(ctx, ledger, operationId, sessionId, does) {
    const paused = new Map();
    const uncertain = new Set();
    let schedule;
    /** Those that rested when this run looked at them first. */
    let resting = [];
    let back = true;
    const activity = () => ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]));
    const targetsSession = (task) => (task.target?.kind === 'session' || task.target?.kind === 'new_once') && task.target.sessionId === sessionId;
    const append = (step, state, detail) => ledger.append({ operationId, sessionId, step, state, detail });
    return {
        async pause() {
            const active = await activity();
            if (active.some(row => row.kind !== 'schedule'))
                throw new Error(`会话仍有后台活动，请等当前任务结束后再${does}`);
            schedule = ctx.get('schedule');
            if (!schedule || typeof schedule.catalog !== 'function' || typeof schedule.edit !== 'function') {
                if (!active.length && !schedule)
                    return;
                throw new Error(`宿主不支持安全地自动暂停定时任务，请在自动化任务里手动暂停后再${does}`);
            }
            const tasks = (await schedule.catalog()).filter(targetsSession);
            const armed = tasks.filter(task => task.status === 'active');
            resting = tasks.filter(task => task.status === 'paused');
            const reported = new Set(active.flatMap(row => row.items?.map(item => item.id) ?? []));
            if (armed.length !== reported.size || armed.some(task => !reported.has(task.id)) || (!armed.length && active.length))
                throw new Error(`定时任务状态已变化，请重试${does}`);
            if (tasks.some(task => task.executionActive))
                throw new Error(`会话仍有定时任务在执行，请等任务结束后再${does}`);
            for (const task of armed) {
                const expectedUpdatedAt = task.updatedAt ?? null;
                // shortcut: a crash between host writes needs manual review, until the scheduler offers a recoverable pause lease.
                append('SCHEDULE_PAUSE', 'INTENT', { taskId: task.id, expectedUpdatedAt });
                uncertain.add(task.id);
                const result = await schedule.edit({ id: task.id, action: 'update', expectedUpdatedAt, patch: { active: false } }, sessionId);
                if ('code' in result) {
                    uncertain.delete(task.id);
                    throw new Error(`定时任务 ${task.id} 状态已变化，未执行${does}`);
                }
                if (result.id !== task.id || !targetsSession(result) || result.status !== 'paused' || typeof result.updatedAt !== 'string' || !result.updatedAt || result.updatedAt === expectedUpdatedAt)
                    throw new Error(`无法核实定时任务 ${task.id} 的暂停结果，未执行${does}`);
                paused.set(task.id, result.updatedAt);
                uncertain.delete(task.id);
                append('SCHEDULE_PAUSE', 'DONE', { taskId: task.id, pausedAtVersion: result.updatedAt });
                if (result.executionActive)
                    throw new Error(`会话仍有定时任务在执行，请等任务结束后再${does}`);
            }
            if ((await activity()).length || (await schedule.catalog()).some(task => targetsSession(task) && (task.status === 'active' || task.executionActive)))
                throw new Error(`暂停后会话仍有后台活动或调度，未执行${does}`);
        },
        /**
         * What this very operation had paused before it was left half-way goes along with what is paused now, once its session is back. Until then all of
         * them are named; afterwards those that were changed since, or whose pause was cut off between two writes, for a look by hand.
         */
        takeUp(isBack) {
            back = isBack;
            const left = new Map();
            // Each start of the Host keeps a ledger of its own, under a random name: which row came after which only `at` tells.
            for (const row of ledger.rows.filter(row => row.operationId === operationId).sort((a, b) => Number(a.at) - Number(b.at))) {
                const { taskId, pausedAtVersion } = (row.detail ?? {});
                if (!taskId)
                    continue;
                if (row.step === 'SCHEDULE_PAUSE')
                    left.set(taskId, pausedAtVersion);
                if (row.step === 'SCHEDULE_RESUME' && row.state === 'DONE')
                    left.delete(taskId);
            }
            for (const { id, updatedAt } of resting)
                if (left.has(id)) {
                    if (back && updatedAt && updatedAt === left.get(id))
                        paused.set(id, updatedAt);
                    else
                        uncertain.add(id);
                }
        },
        async finish(safeToResume, unfence) {
            const needsReview = [...uncertain];
            let resumed = 0;
            if (safeToResume && paused.size)
                unfence();
            for (const [id, expectedUpdatedAt] of paused) {
                let ok = false;
                if (safeToResume && schedule) {
                    try {
                        const result = await schedule.edit({ id, action: 'update', expectedUpdatedAt, patch: { active: true } }, sessionId);
                        if (!('code' in result))
                            ok = result.id === id && targetsSession(result) && result.status === 'active';
                    }
                    catch { /* An expired rule or host error must not undo a committed reset. */ }
                }
                if (ok)
                    resumed++;
                else
                    needsReview.push(id);
                try {
                    append('SCHEDULE_RESUME', ok ? 'DONE' : 'WARN', { taskId: id, attempted: safeToResume });
                }
                catch { /* The pause intent is already durable. */ }
            }
            const warning = needsReview.length ? `未能确认以下定时任务已恢复：${needsReview.join('、')}。${safeToResume && back ? '请在「自动化任务」核对状态；任务可能已被修改或没有下一次触发。' : '请先确认会话已安全恢复并重新加载，再到「自动化任务」检查并按需恢复。'}` : undefined;
            return { ...(resumed ? { schedulesResumed: resumed } : {}), ...(warning ? { scheduleWarning: warning } : {}) };
        },
    };
}
export async function withResetSchedules(ctx, ledger, operationId, sessionId, lease, reset, does = '重置') {
    const schedules = resetSchedules(ctx, ledger, operationId, sessionId, does);
    const state = { pause: schedules.pause, takeUp: schedules.takeUp, safeToResume: true };
    let result;
    try {
        result = await reset(state);
    }
    catch (error) {
        const { scheduleWarning } = await schedules.finish(state.safeToResume, () => lease.unfence());
        if (scheduleWarning)
            throw new Error(`${error instanceof Error ? error.message : String(error)}；${scheduleWarning}`, { cause: error });
        throw error;
    }
    return { ...result, ...await schedules.finish(state.safeToResume, () => lease.unfence()) };
}
