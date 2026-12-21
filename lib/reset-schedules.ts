import type { OperationLedger } from './ledger.ts';

type Activity = { kind: string; items?: readonly { id: string }[] };
type Task = { id: string; status: string; updatedAt?: string; executionActive?: boolean; target?: { kind: string; sessionId?: string } };
type Schedule = {
  catalog(): Promise<Task[]>;
  edit(request: { id: string; action: 'update'; expectedUpdatedAt: string | null; patch: { active: boolean } }, actorSessionId: string): Promise<Task | { code: string }>;
};

function resetSchedules(ctx: any, ledger: OperationLedger, operationId: string, sessionId: string) {
  const paused = new Map<string, string>();
  const uncertain = new Set<string>();
  let schedule: Schedule | undefined;
  const activity = (): Promise<readonly Activity[]> => ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]));
  const targetsSession = (task: Task) => (task.target?.kind === 'session' || task.target?.kind === 'new_once') && task.target.sessionId === sessionId;
  const append = (step: string, state: string, detail: object) => ledger.append({ operationId, sessionId, step, state, detail });
  return {
    async pause() {
      const active = await activity();
      if (active.some(row => row.kind !== 'schedule')) throw new Error('会话仍有后台活动，请等当前任务结束后再重置');
      schedule = ctx.get('schedule');
      if (!schedule || typeof schedule.catalog !== 'function' || typeof schedule.edit !== 'function') {
        if (!active.length && !schedule) return;
        throw new Error('宿主不支持安全地自动暂停定时任务，请在自动化任务里手动暂停后再重置');
      }
      const tasks = (await schedule.catalog()).filter(targetsSession);
      const armed = tasks.filter(task => task.status === 'active');
      const reported = new Set(active.flatMap(row => row.items?.map(item => item.id) ?? []));
      if (armed.length !== reported.size || armed.some(task => !reported.has(task.id)) || (!armed.length && active.length)) throw new Error('定时任务状态已变化，请重试重置');
      if (tasks.some(task => task.executionActive)) throw new Error('会话仍有定时任务在执行，请等任务结束后再重置');
      for (const task of armed) {
        const expectedUpdatedAt = task.updatedAt ?? null;
        // shortcut: a crash between host writes needs manual review, until the scheduler offers a recoverable pause lease.
        append('SCHEDULE_PAUSE', 'INTENT', { taskId: task.id, expectedUpdatedAt });
        uncertain.add(task.id);
        const result = await schedule.edit({ id: task.id, action: 'update', expectedUpdatedAt, patch: { active: false } }, sessionId);
        if ('code' in result) {
          uncertain.delete(task.id);
          throw new Error(`定时任务 ${task.id} 状态已变化，未执行重置`);
        }
        if (result.id !== task.id || !targetsSession(result) || result.status !== 'paused' || typeof result.updatedAt !== 'string' || !result.updatedAt || result.updatedAt === expectedUpdatedAt) throw new Error(`无法核实定时任务 ${task.id} 的暂停结果，未执行重置`);
        paused.set(task.id, result.updatedAt);
        uncertain.delete(task.id);
        append('SCHEDULE_PAUSE', 'DONE', { taskId: task.id, pausedAtVersion: result.updatedAt });
        if (result.executionActive) throw new Error('会话仍有定时任务在执行，请等任务结束后再重置');
      }
      if ((await activity()).length || (await schedule.catalog()).some(task => targetsSession(task) && (task.status === 'active' || task.executionActive))) throw new Error('暂停后会话仍有后台活动或调度，未执行重置');
    },
    async finish(safeToResume: boolean, unfence: () => void) {
      const needsReview = [...uncertain];
      let resumed = 0;
      if (safeToResume && paused.size) unfence();
      for (const [id, expectedUpdatedAt] of paused) {
        let ok = false;
        if (safeToResume && schedule) {
          try {
            const result = await schedule.edit({ id, action: 'update', expectedUpdatedAt, patch: { active: true } }, sessionId);
            if (!('code' in result)) ok = result.id === id && targetsSession(result) && result.status === 'active';
          } catch { /* An expired rule or host error must not undo a committed reset. */ }
        }
        if (ok) resumed++; else needsReview.push(id);
        try { append('SCHEDULE_RESUME', ok ? 'DONE' : 'WARN', { taskId: id, attempted: safeToResume }); } catch { /* The pause intent is already durable. */ }
      }
      const warning = needsReview.length ? `未能确认以下定时任务已恢复：${needsReview.join('、')}。${safeToResume ? '请在「自动化任务」核对状态；任务可能已被修改或没有下一次触发。' : '请先确认会话已安全恢复并重新加载，再到「自动化任务」检查并按需恢复。'}` : undefined;
      return { ...(resumed ? { schedulesResumed: resumed } : {}), ...(warning ? { scheduleWarning: warning } : {}) };
    },
  };
}

export async function withResetSchedules<T extends object>(ctx: any, ledger: OperationLedger, operationId: string, sessionId: string, lease: { unfence(): void }, reset: (state: { pause(): Promise<void>; safeToResume: boolean }) => Promise<T>) {
  const schedules = resetSchedules(ctx, ledger, operationId, sessionId);
  const state = { pause: schedules.pause, safeToResume: true };
  let result: T;
  try {
    result = await reset(state);
  } catch (error) {
    const { scheduleWarning } = await schedules.finish(state.safeToResume, () => lease.unfence());
    if (scheduleWarning) throw new Error(`${error instanceof Error ? error.message : String(error)}；${scheduleWarning}`, { cause: error });
    throw error;
  }
  return { ...result, ...await schedules.finish(state.safeToResume, () => lease.unfence()) };
}
