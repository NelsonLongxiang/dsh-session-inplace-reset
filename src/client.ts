import type * as ReactTypes from 'react';
import type { ModelReport } from '../lib/model-handoff.ts';
import type { ResetMemoryReport } from '../lib/memory-reclaim.ts';
import type { PreviewTaskView } from '../lib/model-previews.ts';
import type { TopicTaskView } from '../lib/topic-previews.ts';
import type { SessionModelSelection } from '../lib/session-model.ts';
import type { EvaluationSettingsView } from '../lib/evaluation-settings.ts';

import type { recoveryStatus, listRecoveryStatus } from '../lib/reset-journal.ts';

type Complete = { ok: true; phase: 'DONE'; verified: true; sameId: true; sessionId: string; before: { totalTurns: number | null; totalEvents: number }; after: { totalTurns: number; totalEvents: number; agentPreset?: string | null }; forkId?: string; backupTrimmedToSeq?: number; operationId?: string; auditWarning?: string; releaseWarning?: string; schedulesResumed?: number; scheduleWarning?: string; backupDeleted?: boolean; cleanupWarning?: string; handoffMode?: 'model' | 'recent'; modelReportId?: string; modelSourceHash?: string; memory?: ResetMemoryReport };
type Recovered = { ok: true; phase: 'RECOVERED'; verified: true; sameId: true; sessionId: string; operationId: string; wentOn?: boolean; after?: { totalTurns: number; totalEvents: number }; auditWarning?: string; schedulesResumed?: number; scheduleWarning?: string };
type RecoveryView = ReturnType<typeof recoveryStatus> & { warnings: string[] };
type RecoveryIndexView = ReturnType<typeof listRecoveryStatus> & { warnings: string[] };
type Success = Complete | Recovered;
type Result = Success | { phase: 'NOT_RESET'; note: string; forkId?: string };
type AgentPresetRow = { id: string; name?: string; description?: string; isDefault: boolean; broken?: string };
type DryRun = { topicModel?: { selection: SessionModelSelection; source: 'session' | 'default' }; agentPreset?: string | null; sessionId: string; totalTurns: number | null; totalEvents: number; messages: number; size: number; k: number; oversized?: boolean; a2aRoster?: { joined: true; hostA2aUnfixed: boolean | null; warning: string }; canReset?: boolean; blockedReason?: string };
type DialogTarget = { sessionId: string; displayTitle?: string; completed?: Success; recoveryOnly?: true };
type OverlayTarget = DialogTarget | { kind: 'recoveries' };
type DialogProps = DialogTarget & { onClose: () => void };
type MenuProps = { sessionId: string; displayTitle?: string; useMenuOpenState: () => [boolean, (value: boolean) => void] };
interface ClientContext { slots: { inject(name: string, mount: () => unknown): unknown; register(options: object, component: ReactTypes.ComponentType<any>): () => void }; effect(mount: () => unknown, label: string): unknown }
declare global { interface Window { __ModuleLoader__: { load(plugin: { id: string; factory(require: (name: string) => unknown): unknown }): void } } }

// 会话行菜单入口；预览独立挂在 shell.overlay，关闭菜单不会丢失目标会话。
window.__ModuleLoader__.load({
  id: '@local/dsh-session-inplace-reset',
  factory(require) {
    const React = require('react') as typeof ReactTypes;
    const { MenuItemButton, Modal, Button } = require('@deepseek-ai/dsh-client-ui-primitives') as Record<string, ReactTypes.ComponentType<any>>;
    const h = React.createElement;
    const completedKey = '@local/dsh-session-inplace-reset/completed';
    const isSuccess = (value: any, id: string): value is Success => value?.ok === true && value.verified === true && value.sameId === true && value.sessionId === id && (value.phase === 'DONE' ? (value.before?.totalTurns === null || Number.isSafeInteger(value.before?.totalTurns)) && Number.isSafeInteger(value.after?.totalTurns) : value.phase === 'RECOVERED' && typeof value.operationId === 'string');

    const validRecovery = (value: RecoveryIndexView) => !!value && Array.isArray(value.operations) && Array.isArray(value.issues) && Array.isArray(value.warnings) && value.issues.every((item) => typeof item === 'string') && value.warnings.every((item) => typeof item === 'string') && value.operations.every((operation) => /^session-[a-f0-9-]{36}$/i.test(operation.sessionId) && /^[a-f0-9-]{36}$/i.test(operation.operationId) && typeof operation.createdAt === 'string');

    const errorMessage = (reason: unknown) => reason instanceof Error ? reason.message : String(reason);
    const previewPhases: Record<PreviewTaskView['progress']['phase'], string> = { preparing: '准备材料', inventory: '梳理全局任务', resolution: '核对任务闭环与撤销', selection: '并行筛选', audit: '并行核对', repair: '保守候选复核', aggregation: '汇总结果', complete: '评估结束' };
    const contextSummary = (report: ModelReport) => ({ goal: report.continuation?.goal ?? '', task: report.continuation?.entries.filter((entry) => entry.kinds.includes('task')).length ?? 0, constraint: report.continuation?.entries.filter((entry) => entry.kinds.includes('constraint')).length ?? 0, change: report.continuation?.entries.filter((entry) => entry.kinds.includes('change')).length ?? 0 });
    const topicPhases = { preparing: '读取会话模型', topics: '分析候选主题', merging: '汇总主题', complete: '主题分析结束' };
    const modelLabel = (value: SessionModelSelection) => `${value.provider} / ${value.model}${value.reasoningEffort ? ` · ${value.reasoningEffort}` : ''}`;
    const checkLabels: Record<string, string> = { constraints: '目标与约束', state: '任务状态与纠正', faithful: '角色、来源与事实边界' };

    async function rpc<T = any>(method: string, args: object, signal?: AbortSignal): Promise<T> {
      const endpoint = method.includes('/') ? method : `sessionReset/${method}`;
      const rpcId = crypto.randomUUID();
      const response = await fetch(`/api/${endpoint}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'client-request', rpcId, method: endpoint, payload: { args } }),
        signal,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const full = await response.json();
      if (full.rpcId !== rpcId) throw new Error('响应与请求不匹配，请重试');
      if (!full.result?.ok) throw new Error(full.result?.error?.message ?? '请求失败');
      return full.result.value;
    }

    const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    /** 严格校验单次评估进度视图；手动预览与自动模式共用同一准入。 */
    function acceptPreviewProgress(value: PreviewTaskView, sessionId: string, taskId?: string): PreviewTaskView {
      const p = value?.progress;
      if (value?.sessionId !== sessionId || taskId !== undefined && value.taskId !== taskId || !/^[a-f0-9-]{36}$/i.test(value.taskId ?? '') || typeof value.running !== 'boolean' || !Number.isFinite(Date.parse(value.startedAt)) || !p || !Object.hasOwn(previewPhases, p.phase) || !(['completedBatches', 'totalBatches', 'running', 'concurrency', 'requestCount', 'requestLimit', 'assessed', 'sourceTotal'] as const).every((key) => Number.isSafeInteger(p[key]) && p[key] >= 0) || p.completedBatches > p.totalBatches || p.running > p.concurrency || p.concurrency < 1 || p.concurrency > 4 || p.requestCount > p.requestLimit || p.assessed > p.sourceTotal) throw new Error('评估进度不完整或不属于所选任务');
      return value;
    }

    /** 严格校验评估报告；pass 必须携带完整核对证据，与手动预览共用同一准入。 */
    function acceptModelReport(value: ModelReport | undefined, sessionId: string): ModelReport {
      if (!value) throw new Error('评估已结束但未收到完整报告，请重新预览');
      if (value?.sessionId !== sessionId || typeof value.reportId !== 'string' || !/^[a-f0-9-]{36}$/i.test(value.reportId) || !/^[a-f0-9]{64}$/.test(value.sourceHash) || value.mode !== 'shadow' || value.applied !== false || !['pass', 'fail', 'pending', 'unavailable'].includes(value.status) || !Array.isArray(value.selected) || !Array.isArray(value.checks) || !Number.isSafeInteger(value.coverage?.assessed) || !Number.isSafeInteger(value.coverage?.total) || value.coverage.assessed < 0 || value.coverage.total < value.coverage.assessed) throw new Error('模型预览数据不完整或不属于所选会话');
      if (!value.selected.every((item) => typeof item?.text === 'string' && typeof item.id === 'string' && Number.isSafeInteger(item.seq)) || !value.checks.every((check) => ['constraints', 'state', 'faithful'].includes(check?.key) && Number.isFinite(check.probability) && check.probability >= 0 && check.probability <= 1 && ['pass', 'fail', 'pending'].includes(check.outcome))) throw new Error('模型预览的原文或核对项无效');
      const context = value.continuation;
      if (!context || context.scopeOnly !== true || typeof context.goal !== 'string' || !/^[a-f0-9]{64}$/.test(context.hash) || !Array.isArray(context.entries) || !context.entries.every((entry) => typeof entry.candidate?.id === 'string' && typeof entry.candidate.text === 'string' && Number.isSafeInteger(entry.candidate.seq) && Array.isArray(entry.kinds) && entry.kinds.every((kind) => ['task', 'constraint', 'change'].includes(kind)))) throw new Error('缺少可校验的续接目标或全局任务清单');
      if (value.status === 'pass' && (!context.coverage.complete || !context.resolutionComplete || context.uncertain || context.overflow)) throw new Error('全局任务清单未完整核对，不能显示通过');
      if (value.status === 'pass' && (value.auditComplete !== true || !value.coverage.complete || value.budgetOmissions && value.budgetOmissions > 0 || !value.selected.length || new Set(value.checks.map((check) => check.key)).size !== 3 || !value.checks.every((check) => check.outcome === 'pass' && check.probability >= 0.7))) throw new Error('未收到完整的模型核对，不能显示通过');
      return value;
    }

    // 一键自动重置在弹窗之外运行：关闭弹窗、切换会话均不打断，右下角浮标持续显示进度。
    type AutoMode = 'evaluate' | 'full';
    type AutoPhase = 'evaluating' | 'executing' | 'done' | 'failed';
    type AutoRun = { sessionId: string; displayTitle?: string; mode: AutoMode; phase: AutoPhase; startedAt: string; task: PreviewTaskView | null; done?: Complete; error?: string };
    const autoRuns = new Map<string, AutoRun>();
    let autoCache: AutoRun[] = [];
    const autoListeners = new Set<() => void>();
    const notifyAuto = () => { autoCache = [...autoRuns.values()]; for (const listener of autoListeners) listener(); };
    const subscribeAuto = (listener: () => void) => { autoListeners.add(listener); return () => autoListeners.delete(listener); };
    const autoSnapshot = () => autoCache;
    const autoActive = (sessionId: string) => { const run = autoRuns.get(sessionId); return !!run && (run.phase === 'evaluating' || run.phase === 'executing'); };
    const saveReceipt = (id: string, title: string | undefined, value: Complete) => {
      const { ok, phase, verified, sameId, sessionId, before, after, forkId, backupTrimmedToSeq, operationId, auditWarning, releaseWarning, schedulesResumed, scheduleWarning, backupDeleted, cleanupWarning, handoffMode, modelReportId, modelSourceHash, memory } = value;
      try { window.sessionStorage.setItem(completedKey, JSON.stringify({ sessionId: id, displayTitle: title, completed: { ok, phase, verified, sameId, sessionId, before, after, forkId, backupTrimmedToSeq, operationId, auditWarning, releaseWarning, schedulesResumed, scheduleWarning, backupDeleted, cleanupWarning, handoffMode, modelReportId, modelSourceHash, memory } })); } catch { /* 后台回执仅尽力保存；弹窗与浮标已直接展示结果。 */ }
    };
    /** 自动模式的执行链：评估仅在完整通过时应用候选，从不退回近期采样。 */
    async function startAutoReset(sessionId: string, displayTitle: string | undefined, mode: AutoMode, agentPreset: string) {
      if (autoActive(sessionId)) return;
      const run: AutoRun = { sessionId, displayTitle, mode, phase: mode === 'evaluate' ? 'evaluating' : 'executing', startedAt: new Date().toISOString(), task: null };
      autoRuns.set(sessionId, run);
      notifyAuto();
      const confirmShortId = sessionId.slice(8, 16);
      const finish = (patch: Partial<AutoRun>) => { Object.assign(run, patch); notifyAuto(); };
      try {
        if (mode === 'full') {
          const value = await rpc<Complete>('sessionResetExecute', { request: { sessionId, confirmShortId, k: 32, ...(agentPreset ? { agentPreset } : {}) } });
          if (!isSuccess(value, sessionId) || value.phase !== 'DONE' || agentPreset && value.after?.agentPreset !== agentPreset) throw new Error('未收到重置成功的读回校验，不能判定完成');
          finish({ phase: 'done', done: value });
          saveReceipt(sessionId, displayTitle, value);
          return;
        }
        let task = acceptPreviewProgress(await rpc<PreviewTaskView>('sessionResetModelPreviewStartWithGoal', { request: { sessionId, continuationGoal: '' } }), sessionId);
        finish({ task });
        while (task.running) {
          await delay(800);
          task = acceptPreviewProgress(await rpc<PreviewTaskView>('sessionResetModelPreviewStatus', { request: { sessionId, taskId: task.taskId } }), sessionId, task.taskId);
          finish({ task });
        }
        if (task.error) throw new Error(task.error);
        const report = acceptModelReport(task.report, sessionId);
        if (report.status !== 'pass') throw new Error(`评估结果为 ${report.status}，未自动重置；按约定不退回近期采样`);
        finish({ task: null, phase: 'executing' });
        const value = await rpc<Complete>('sessionResetExecuteModel', { request: { sessionId, confirmShortId, modelReportId: report.reportId, sourceHash: report.sourceHash, continuationGoal: report.continuation!.goal } });
        if (!isSuccess(value, sessionId) || value.phase !== 'DONE' || value.handoffMode !== 'model' || value.modelReportId !== report.reportId || value.modelSourceHash !== report.sourceHash) throw new Error('未收到模型候选重置的读回校验，不能判定完成');
        finish({ phase: 'done', done: value });
        saveReceipt(sessionId, displayTitle, value);
      } catch (reason) {
        finish({ phase: 'failed', error: errorMessage(reason) });
      }
    }

    function ResetDialog({ sessionId, displayTitle, onClose, completed, recoveryOnly }: DialogProps) {
      const [dry, setDry] = React.useState<DryRun | null>(null);
      const [loading, setLoading] = React.useState(true);
      const [executing, setExecuting] = React.useState(false);
      const [result, setResult] = React.useState<Result | null>(completed ?? null);
      const [error, setError] = React.useState<string | null>(null);
      const [confirmText, setConfirmText] = React.useState('');
      const [attempt, setAttempt] = React.useState(0);
      const [presets, setPresets] = React.useState<AgentPresetRow[] | null>(null);
      const [presetError, setPresetError] = React.useState<string | null>(null);
      const [agentPreset, setAgentPreset] = React.useState('');
      const [presetAttempt, setPresetAttempt] = React.useState(0);
      const [model, setModel] = React.useState<ModelReport | null>(null);
      const [continuationGoal, setContinuationGoal] = React.useState('');
      const [selectedTopics, setSelectedTopics] = React.useState<string[]>([]);
      const [selectedModel, setSelectedModel] = React.useState<ModelReport | null>(null);
      const [modelLoading, setModelLoading] = React.useState(false);
      const [modelError, setModelError] = React.useState<string | null>(null);
      const [modelTask, setModelTask] = React.useState<PreviewTaskView | null>(null);
      const modelRequest = React.useRef<AbortController | null>(null);
      const [topicTask, setTopicTask] = React.useState<TopicTaskView | null>(null);
      const [topicLoading, setTopicLoading] = React.useState(false);
      const [topicError, setTopicError] = React.useState<string | null>(null);
      const topicRequest = React.useRef<AbortController | null>(null);
      const topicOptions = React.useRef<HTMLFieldSetElement | null>(null);
      const readyTopics = topicTask?.report?.status === 'ready' ? topicTask.taskId : '';
      React.useEffect(() => { if (readyTopics) topicOptions.current?.scrollIntoView({ block: 'nearest' }); }, [readyTopics]);
      const [recovery, setRecovery] = React.useState<RecoveryView | null>(null);
      const [recoveryAttempt, setRecoveryAttempt] = React.useState(0);
      const [recoveryError, setRecoveryError] = React.useState<string | null>(null);
      const [recovering, setRecovering] = React.useState(false);
      const recoveryReady = !!recovery && !recovery.operations.length && !recovery.issues.length;
      React.useEffect(() => () => { modelRequest.current?.abort(); topicRequest.current?.abort(); }, []);
      const shortId = sessionId.slice(8, 16);
      const autoList = React.useSyncExternalStore(subscribeAuto, autoSnapshot, autoSnapshot);
      const autoRun = autoList.find((run) => run.sessionId === sessionId) ?? null;
      const autoBusy = autoRun !== null && (autoRun.phase === 'evaluating' || autoRun.phase === 'executing');
      const shown: Result | null = result ?? (autoRun?.phase === 'done' && autoRun.done ? autoRun.done : null);
      const close = () => { if (!executing && !recovering) onClose(); };
      const useGoal = (value: string, topicIds: string[] = []) => { setContinuationGoal(value); setSelectedTopics(topicIds); setModel(null); setSelectedModel(null); setModelTask(null); setConfirmText(''); };
      const acceptTopics = (value: TopicTaskView, taskId?: string) => {
        const p = value?.progress;
        if (value?.sessionId !== sessionId || taskId && value.taskId !== taskId || !/^[a-f0-9-]{36}$/i.test(value.taskId ?? '') || typeof value.running !== 'boolean' || !value.model || typeof value.model.provider !== 'string' || !value.model.provider || typeof value.model.model !== 'string' || !value.model.model || !['session', 'default'].includes(value.modelSource) || !p || !Object.hasOwn(topicPhases, p.phase) || !(['completedBatches', 'totalBatches', 'running', 'concurrency', 'requests'] as const).every((key) => Number.isSafeInteger(p[key]) && p[key] >= 0) || p.completedBatches > p.totalBatches || p.running > p.concurrency || p.concurrency < 1 || p.concurrency > 4) throw new Error('主题分析数据不完整或不属于所选会话');
        if (value.error) throw new Error(value.error);
        const report = value.report;
        if (report && (report.sessionId !== sessionId || !/^[a-f0-9]{64}$/.test(report.sourceHash) || !['ready', 'unavailable'].includes(report.status) || !Array.isArray(report.topics) || report.topics.length > 3 || !report.topics.every((topic) => typeof topic.id === 'string' && typeof topic.title === 'string' && typeof topic.goal === 'string' && topic.goal.length <= 2000 && Array.isArray(topic.evidence) && topic.evidence.length > 0 && topic.evidence.every((item) => typeof item.quote === 'string' && Number.isSafeInteger(item.seq))) || !Number.isSafeInteger(report.coverage?.assessed) || !Number.isSafeInteger(report.coverage?.total) || report.coverage.assessed < 0 || report.coverage.assessed > report.coverage.total)) throw new Error('候选主题或引用来源不可校验');
        return value;
      };
      const previewTopics = async () => {
        if (!dry || executing || recovering || modelLoading || topicLoading) return;
        const controller = new AbortController(); topicRequest.current = controller;
        setTopicLoading(true); setTopicError(null); setTopicTask(null); setSelectedTopics([]); setConfirmText('');
        try {
          let task = acceptTopics(await rpc<TopicTaskView>('sessionResetTopicPreviewStart', { sessionId }, controller.signal));
          const taskId = task.taskId;
          if (!controller.signal.aborted) setTopicTask(task);
          while (task.running) {
            await new Promise((resolve) => setTimeout(resolve, 800));
            if (controller.signal.aborted) return;
            task = acceptTopics(await rpc<TopicTaskView>('sessionResetTopicPreviewStatus', { request: { sessionId, taskId } }, controller.signal), taskId);
            if (!controller.signal.aborted) setTopicTask(task);
          }
          if (!task.report) throw new Error('未收到完整的主题分析');
        } catch (reason) { if (!controller.signal.aborted) setTopicError(errorMessage(reason)); }
        finally { if (!controller.signal.aborted) setTopicLoading(false); }
      };
      const chooseTopic = async (topicId: string, checked: boolean) => {
        if (!topicTask || topicLoading || modelLoading || executing || recovering || autoBusy) return;
        const controller = new AbortController(); topicRequest.current = controller;
        setTopicLoading(true); setTopicError(null);
        try {
          const value = acceptTopics(await rpc<TopicTaskView>('sessionResetTopicPreviewStatus', { request: { sessionId, taskId: topicTask.taskId } }, controller.signal), topicTask.taskId);
          const topics = value.report?.status === 'ready' ? value.report.topics : [];
          if (!topics.some((item) => item.id === topicId) || value.running) throw new Error('候选主题已变化，请重新分析');
          const wanted = new Set(checked ? [...selectedTopics, topicId] : selectedTopics.filter((id) => id !== topicId));
          const picked = topics.filter((item) => wanted.has(item.id));
          if (picked.length !== wanted.size) throw new Error('部分已选主题已变化，请重新分析');
          const goal = picked.length === 1 ? picked[0].goal : picked.map((item, index) => `${index + 1}. ${item.title}\n${item.goal}`).join('\n\n');
          if (goal.length > 2000) throw new Error('合并目标超过2000字，请减少主题或手动编辑；未截断目标');
          if (!controller.signal.aborted) { setTopicTask(value); useGoal(goal, picked.map((item) => item.id)); }
        } catch (reason) { if (!controller.signal.aborted) setTopicError(errorMessage(reason)); }
        finally { if (!controller.signal.aborted) setTopicLoading(false); }
      };

      React.useEffect(() => {
        if (completed || recoveryOnly) { setLoading(false); return; }
        const controller = new AbortController();
        setLoading(true);
        setDry(null);
        setError(null);
        rpc<DryRun>('sessionResetDryRun', { sessionId }, controller.signal).then((value) => {
          if (value?.sessionId !== sessionId || !(['totalEvents', 'messages', 'size', 'k'] as const).every((key) => Number.isFinite(value[key]) && value[key] >= 0)) {
            throw new Error('预览数据不完整或不属于所选会话，请重试');
          }
          if (!controller.signal.aborted) setDry(value);
        }).catch((reason) => {
          if (!controller.signal.aborted) setError(String(reason.message ?? reason));
        }).finally(() => {
          if (!controller.signal.aborted) setLoading(false);
        });
        return () => controller.abort();
      }, [sessionId, attempt, recoveryOnly, completed]);

      React.useEffect(() => {
        if (completed || recoveryOnly) return;
        const controller = new AbortController();
        setPresetError(null);
        rpc<{ presets: AgentPresetRow[] }>('agentPresets/list', {}, controller.signal).then((value) => {
          if (!Array.isArray(value?.presets) || !value.presets.every((row) => typeof row.id === 'string' && !!row.id && typeof row.isDefault === 'boolean' && (row.name === undefined || typeof row.name === 'string') && (row.broken === undefined || typeof row.broken === 'string'))) throw new Error('Agent预设列表不可校验');
          if (!controller.signal.aborted) setPresets(value.presets);
        }).catch((reason) => { if (!controller.signal.aborted) setPresetError(errorMessage(reason)); });
        return () => controller.abort();
      }, [sessionId, presetAttempt, recoveryOnly, completed]);

      React.useEffect(() => {
        if (completed) return;
        const controller = new AbortController();
        setRecovery(null);
        rpc<RecoveryView>('sessionResetRecoveryStatus', { sessionId }, controller.signal).then((value) => {
          if (value?.sessionId !== sessionId || !validRecovery(value) || !value.operations.every((operation) => operation.sessionId === sessionId)) throw new Error('恢复状态不可校验，未允许新的重置');
          if (!controller.signal.aborted) setRecovery(value);
        }).catch((reason) => { if (!controller.signal.aborted) setRecoveryError(errorMessage(reason)); });
        return () => controller.abort();
      }, [sessionId, recoveryAttempt]);
      const recover = async (operationId: string) => {
        if (executing || recovering || modelLoading || topicLoading || autoBusy || confirmText.trim() !== shortId) return;
        setRecovering(true);
        setRecoveryError(null);
        try {
          const value = await rpc<Recovered>('sessionResetResume', { request: { sessionId, operationId, confirmShortId: confirmText.trim() } });
          if (!isSuccess(value, sessionId) || value.phase !== 'RECOVERED') throw new Error('未收到原日志恢复校验');
          setResult(value);
          try {
            window.sessionStorage.setItem(completedKey, JSON.stringify({ sessionId, displayTitle, completed: value }));
            window.location.reload();
          } catch { setRecoveryError('原日志已校验恢复，请刷新当前标签页以读取原历史。'); }
        } catch (reason) { setRecoveryError(errorMessage(reason)); setAttempt((value) => value + 1); }
        finally { setRecovering(false); setRecoveryAttempt((value) => value + 1); }
      };

      const previewModel = async () => {
        if (!dry || executing || recovering || modelLoading || topicLoading) return;
        const controller = new AbortController();
        modelRequest.current = controller;
        setModelLoading(true);
        setModel(null);
        setSelectedModel(null);
        setModelError(null);
        setModelTask(null);
        try {
          let task = acceptPreviewProgress(await rpc<PreviewTaskView>('sessionResetModelPreviewStartWithGoal', { request: { sessionId, continuationGoal } }, controller.signal), sessionId);
          const acceptTask = (value: PreviewTaskView) => { acceptPreviewProgress(value, sessionId, task.taskId); if (!controller.signal.aborted) setModelTask(value); };
          acceptTask(task);
          while (task.running) {
            await new Promise((resolve) => setTimeout(resolve, 800));
            if (controller.signal.aborted) return;
            task = await rpc<PreviewTaskView>('sessionResetModelPreviewStatus', { request: { sessionId, taskId: task.taskId } }, controller.signal);
            acceptTask(task);
          }
          if (task.error) throw new Error(task.error);
          const value = acceptModelReport(task.report, sessionId);
          if (!controller.signal.aborted) setModel(value);
        } catch (reason) {
          if (!controller.signal.aborted) setModelError(errorMessage(reason));
        } finally {
          if (!controller.signal.aborted) setModelLoading(false);
        }
      };

      const execute = async () => {
        if (!dry || dry.canReset === false || !recoveryReady || loading || executing || modelLoading || topicLoading || recovering || autoBusy || confirmText.trim() !== shortId) return;
        setExecuting(true);
        setError(null);
        try {
          const value = await rpc(selectedModel ? 'sessionResetExecuteModel' : 'sessionResetExecute', {
            request: { sessionId, confirmShortId: confirmText.trim(), ...(agentPreset ? { agentPreset } : {}), ...(selectedModel ? { modelReportId: selectedModel.reportId, sourceHash: selectedModel.sourceHash, continuationGoal: selectedModel.continuation!.goal } : {}) },
          });
          if (!isSuccess(value, sessionId) || value.phase !== 'DONE' || agentPreset && value.after?.agentPreset !== agentPreset || selectedModel && (value.handoffMode !== 'model' || value.modelReportId !== selectedModel.reportId || value.modelSourceHash !== selectedModel.sourceHash)) {
            setResult({ phase: 'NOT_RESET', note: value?.reason ?? value?.note ?? '未收到重置成功的读回校验，不能判定完成', forkId: value?.forkId });
            return;
          }
          setResult(value);
          setDry(null);
          try {
            saveReceipt(sessionId, displayTitle, value);
            window.location.reload();
          } catch { setError('后端重置已校验完成，请刷新当前标签页以清除旧统计。'); }
        } catch (reason) {
          setResult({ phase: 'NOT_RESET', note: errorMessage(reason) });
          setRecoveryAttempt((value) => value + 1);
        } finally {
          setExecuting(false);
        }
      };

      return h(Modal, {
        open: true,
        title: recoveryOnly || completed?.phase === 'RECOVERED' ? '恢复原日志' : '原地重置会话',
        onClose: close,
        closeLabel: '关闭',
        footer: h(React.Fragment, null,
          h(Button, { variant: 'outline', disabled: executing || recovering, onClick: close }, '关闭'),
          !shown && !recoveryOnly && h(Button, {
            variant: 'primary',
            disabled: !dry || dry.canReset === false || !recoveryReady || loading || executing || modelLoading || topicLoading || recovering || autoBusy || confirmText.trim() !== shortId,
            onClick: execute,
          }, executing ? (selectedModel ? '正在应用候选…' : '正在备份…') : selectedModel ? '应用候选并重置' : '备份并重置'),
        ),
      },
        h('div', { 'data-inplace-reset-session': sessionId, 'aria-busy': loading || executing || recovering || modelLoading || topicLoading, style: { maxHeight: '65vh', overflowY: 'auto', paddingRight: 4 } },
          h('p', { style: { marginTop: 0, overflowWrap: 'anywhere' } }, displayTitle || '未命名会话'),
          h('code', { style: { fontSize: 12, overflowWrap: 'anywhere' } }, sessionId),
          loading && h('p', { role: 'status' }, '正在读取该会话的预览…'),
          error && h('p', { role: 'alert' }, error),
          !shown && !recoveryOnly && !loading && !dry && h(Button, { variant: 'outline', onClick: () => setAttempt((n) => n + 1) }, '重新读取预览'),
          dry && h('div', { 'data-inplace-reset-stats': true, style: { margin: '16px 0' } },
            h('div', null, `原日志轮次：${typeof dry.totalTurns === 'number' ? dry.totalTurns.toLocaleString() : dry.oversized ? '超大日志，未全量统计' : '未提供'}`),
            h('div', null, `事件数：${dry.totalEvents.toLocaleString()}${dry.oversized ? '（超大日志：只读尾部窗口，完整原件由隔离区保全）' : ''}`),
            dry.a2aRoster && h('div', { 'data-inplace-reset-a2a-risk': String(dry.a2aRoster.hostA2aUnfixed) }, dry.a2aRoster.warning),
            h('div', null, `消息数：${dry.messages.toLocaleString()}`),
            h('div', null, `交接包大小：${((selectedModel?.size ?? dry.size) / 1024).toFixed(1)} KB`),
            h('div', null, selectedModel ? `已选模型候选 ${selectedModel.selected.length} 个片段；新日志收敛为 1 轮交接记录` : `交接包最多采样 ${dry.k} 轮；新日志收敛为 1 轮交接记录`),
            dry.canReset === false && h('p', { role: 'alert' }, `当前不可重置：${dry.blockedReason}`),
          ),
          !shown && !recoveryOnly && dry && h('section', { 'data-inplace-reset-auto': true, style: { margin: '16px 0', padding: 12, border: '1px solid var(--dsw-alias-border-l3)', borderRadius: 8 } },
            h('b', null, '一键自动重置'),
            h('p', { style: { fontSize: 12, margin: '6px 0' } }, '点击后自动执行并转入后台；可关闭本弹窗或查看其他会话，右下角浮标显示进度与结果。两种模式都跳过短ID输入，绑定当前所示会话。'),
            h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
              h(Button, { variant: 'outline', 'data-inplace-reset-auto-evaluate': true, disabled: !recoveryReady || loading || executing || recovering || modelLoading || topicLoading || autoBusy || dry.canReset === false, onClick: () => { void startAutoReset(sessionId, displayTitle, 'evaluate', agentPreset); } }, '按评估重置'),
              h(Button, { variant: 'outline', 'data-inplace-reset-auto-full': true, disabled: !recoveryReady || loading || executing || recovering || modelLoading || topicLoading || autoBusy || dry.canReset === false, onClick: () => { void startAutoReset(sessionId, displayTitle, 'full', agentPreset); } }, '全套全选重置'),
            ),
            h('p', { style: { fontSize: 12, marginBottom: 0 } }, '按评估：模型筛选并核对，全部通过才自动应用候选并重置；未通过即停止，不退回近期采样，会产生模型调用。全套全选：不调用模型，最大 32 轮全量采样直接备份并重置。'),
          ),
          autoRun && h('div', { 'data-inplace-reset-auto-run': `${autoRun.mode}:${autoRun.phase}`, role: 'status', 'aria-live': 'polite', style: { margin: '12px 0', padding: 12, border: '1px solid var(--dsw-alias-border-l3)', borderRadius: 8 } },
            h('b', { style: { animation: autoBusy ? 'inplaceResetPulse 1.6s ease-in-out infinite' : undefined } }, `${({ evaluate: '按评估重置', full: '全套全选重置' } as const)[autoRun.mode]} · ${({ evaluating: '模型评估中', executing: '备份与重建中', done: '已完成并校验', failed: '未完成' } as const)[autoRun.phase]}`),
            autoRun.phase === 'evaluating' && (autoRun.task ? h(React.Fragment, null,
              h('p', { style: { fontSize: 12, margin: '6px 0 4px' } }, `${previewPhases[autoRun.task.progress.phase]} · ${autoRun.task.progress.completedBatches} / ${autoRun.task.progress.totalBatches} 批 · 并行 ${autoRun.task.progress.running} / ${autoRun.task.progress.concurrency}`),
              h('progress', { 'aria-label': '自动评估批次进度', max: Math.max(1, autoRun.task.progress.totalBatches), value: autoRun.task.progress.totalBatches ? autoRun.task.progress.completedBatches : undefined, style: { width: '100%', height: 8 } }),
            ) : h('p', { style: { fontSize: 12, margin: '6px 0 0' } }, '正在准备材料并拆分批次…')),
            autoRun.phase === 'executing' && h('div', { style: { height: 6, borderRadius: 3, background: 'var(--dsw-alias-border-l3)', overflow: 'hidden', marginTop: 8, position: 'relative' } }, h('span', { style: { position: 'absolute', top: 0, bottom: 0, left: 0, width: '40%', borderRadius: 3, background: 'var(--dsw-alias-label-primary, currentColor)', animation: 'inplaceResetSlide 1.1s ease-in-out infinite' } })),
            autoRun.phase === 'failed' && h('p', { role: 'alert', style: { marginBottom: 0 } }, `自动重置未完成：${autoRun.error}`),
            autoBusy && h('p', { style: { fontSize: 12, marginBottom: 0 } }, '已在后台运行；完成或失败都会在这里和右下角浮标显示。'),
          ),
          !shown && !recoveryOnly && dry && h('section', { 'data-inplace-reset-preset': true, style: { margin: '16px 0' } },
            h('label', { htmlFor: 'inplace-reset-agent-preset' }, '重生后的 Agent 预设'),
            h('select', { id: 'inplace-reset-agent-preset', value: agentPreset, disabled: executing || recovering || modelLoading || !presets, onChange: (event: ReactTypes.ChangeEvent<HTMLSelectElement>) => { setAgentPreset(event.target.value); setConfirmText(''); }, style: { display: 'block', width: '100%', marginTop: 6, padding: 8, color: 'inherit', background: 'var(--dsw-alias-bg-base)', border: '1px solid var(--dsw-alias-border-l3)', borderRadius: 6 } },
              h('option', { value: '' }, `沿用原预设${dry.agentPreset ? `（${presets?.find((row) => row.id === dry.agentPreset)?.name ?? dry.agentPreset}）` : '（原会话未指定，使用宿主默认）'}`),
              presets?.map((row) => h('option', { key: row.id, value: row.id, disabled: row.broken !== undefined }, `${row.name ?? row.id}${row.name && row.name !== row.id ? ` (${row.id})` : ''}${row.isDefault ? ' · 默认' : ''}${row.broken !== undefined ? ' · 不可用' : ''}`)),
            ),
            h('p', { style: { fontSize: 12 } }, '预设决定重生后的工具和工作方式。历史备份保留原预设，失败恢复原会话。'),
            agentPreset && h('p', { 'data-inplace-reset-preset-choice': agentPreset }, `已选择：${presets?.find((row) => row.id === agentPreset)?.name ?? agentPreset}`),
            presetError && h(React.Fragment, null, h('p', { role: 'alert' }, `预设列表读取失败：${presetError}。可继续沿用原预设。`), h(Button, { variant: 'outline', onClick: () => setPresetAttempt((value) => value + 1) }, '重读预设列表')),
          ),
          recoveryError && h('p', { role: 'alert', 'data-reset-recovery-error': true }, recoveryError),
          recovery && (recovery.operations.length > 0 || recovery.issues.length > 0 || recovery.warnings.length > 0) && h('section', { 'data-reset-recovery': true },
            h('b', null, recovery.operations.length || recovery.issues.length ? '存在未完成的重置' : '历史记录提示'),
            recovery.operations.length > 0 && h('p', null, '恢复前会校验原件，并先保留原位可能已有的新内容。请输入下方短ID后明确选择恢复。'),
            recovery.warnings.slice(0, 5).map((warning, index) => h('p', { key: `warning-${index}`, role: 'status' }, warning)),
            recovery.issues.map((issue, index) => h('p', { key: index, role: 'alert' }, issue)),
            recovery.operations.map((operation) => h('div', { key: operation.operationId },
              h('p', null, `操作 ${operation.operationId} · ${operation.createdAt}`),
              h(Button, { variant: 'outline', disabled: executing || recovering || modelLoading || topicLoading || recovery.operations.length !== 1 || confirmText.trim() !== shortId, onClick: () => recover(operation.operationId) }, recovering ? '正在恢复…' : '恢复原日志'),
            )),
          ),
          !shown && dry && h('div', { 'data-inplace-reset-model': true, style: { margin: '16px 0' } },
            h('section', { 'data-inplace-reset-topics': true, style: { marginBottom: 16, padding: 12, border: '1px solid var(--dsw-alias-border-l3)', borderRadius: 8 } },
              h('b', null, '候选续接主题'),
              (topicTask?.model ?? dry.topicModel?.selection) && h('p', { 'data-inplace-reset-topic-model': true, style: { fontSize: 12, overflowWrap: 'anywhere' } }, `主题分析模型：${modelLabel(topicTask?.model ?? dry.topicModel!.selection)}${(topicTask?.modelSource ?? dry.topicModel?.source) === 'default' ? '（会话沿用宿主默认）' : '（本会话已选模型）'}`),
              h(Button, { variant: 'outline', disabled: loading || executing || recovering || modelLoading || topicLoading || autoBusy, onClick: previewTopics }, topicLoading ? '正在分析主题…' : topicTask?.report ? '检查并更新候选主题' : '使用本会话模型分析主题'),
              h('p', { style: { fontSize: 12 } }, '先由当前会话模型提出带原文引用的主题，选择后填写下方目标；只做分析，不运行历史命令。'),
              topicLoading && topicTask && h('div', { 'data-inplace-reset-topic-progress': topicTask.progress.phase, role: 'status', 'aria-live': 'polite' },
                h('p', null, `${topicPhases[topicTask.progress.phase]} · ${topicTask.progress.completedBatches} / ${topicTask.progress.totalBatches} 批 · 并行 ${topicTask.progress.running} / ${topicTask.progress.concurrency}`),
                h('progress', { 'aria-label': '候选主题分析进度', max: Math.max(1, topicTask.progress.totalBatches), value: topicTask.progress.totalBatches ? topicTask.progress.completedBatches : undefined, style: { width: '100%' } }),
              ),
              topicError && h('p', { role: 'alert' }, topicError),
              topicTask?.report && h('div', { 'data-inplace-reset-topic-result': topicTask.report.status },
                topicTask.report.status === 'unavailable' && h('p', { role: 'alert' }, `主题分析未成功，暂无可选主题。${topicTask.report.note}`),
                topicTask.report.status === 'ready' && !topicTask.report.topics.length && h('p', { role: 'status' }, '本次未识别到有依据的主题，可直接填写续接目标。'),
                topicTask.report.topics.length > 0 && h('fieldset', { ref: topicOptions, 'data-inplace-reset-topic-options': true, disabled: topicLoading || modelLoading || executing || recovering || autoBusy, style: { margin: '12px 0', padding: 8, border: '1px solid var(--dsw-alias-border-l3)', borderRadius: 6 } },
                  h('legend', { 'data-inplace-reset-topic-count': topicTask.report.topics.length }, `已生成 ${topicTask.report.topics.length} 个候选主题，可多选`),
                  topicTask.report.topics.map((topic, index) => h('label', { key: topic.id, 'data-inplace-reset-topic-option': topic.id, style: { display: 'flex', alignItems: 'flex-start', gap: 8, padding: '8px 4px', cursor: 'pointer', overflowWrap: 'anywhere' } },
                    h('input', { type: 'checkbox', value: topic.id, checked: selectedTopics.includes(topic.id), onChange: (event: ReactTypes.ChangeEvent<HTMLInputElement>) => chooseTopic(topic.id, event.target.checked), style: { marginTop: 4, flexShrink: 0 } }),
                    h('span', null, `${index + 1}. ${topic.title}`),
                  )),
                ),
                topicTask.report.topics.length > 0 && h('p', { 'data-inplace-reset-selected-topic-count': selectedTopics.length, style: { fontSize: 12 } }, `已选 ${selectedTopics.length} 个主题；按列表顺序合并到续接目标。取消全部恢复默认范围，手动编辑目标会清除勾选。`),
                h('small', null, `主题材料 ${topicTask.report.coverage.assessed} / ${topicTask.report.coverage.total} 个片段`),
                !topicTask.report.coverage.complete && h('p', null, '部分主题材料未覆盖，候选不代表完整会话主题。'),
                topicTask.report.topics.filter((topic) => selectedTopics.includes(topic.id)).map((topic) => h('article', { key: topic.id, 'data-inplace-reset-topic': topic.id, style: { paddingTop: 10, marginTop: 10, borderTop: '1px solid var(--dsw-alias-border-l3)' } },
                  h('b', null, `已选：${topic.title}`), h('p', null, topic.goal),
                  h('details', null, h('summary', null, '查看主题来源原文'), topic.evidence.map((item, index) => h('div', { key: index }, h('small', null, `事件 #${item.seq} · ${item.historical ? '历史引用' : item.role}${item.truncated ? ' · 原文节选' : ''}`), h('blockquote', { style: { margin: '6px 0', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: 12 } }, item.quote)))),
                )),
                h('details', { style: { marginTop: 8 } }, h('summary', null, '查看分析范围与说明'), h('p', { style: { fontSize: 12 } }, topicTask.report.note)),
              ),
            ),
            h('label', { htmlFor: 'inplace-reset-continuation-goal' }, '续接目标'),
            h('textarea', { id: 'inplace-reset-continuation-goal', value: continuationGoal, maxLength: 2000, rows: selectedTopics.length > 1 ? 6 : 2, placeholder: '留空：接续全部未完成任务，保留持续约束与有效纠正', disabled: executing || recovering || modelLoading || topicLoading, onChange: (event: ReactTypes.ChangeEvent<HTMLTextAreaElement>) => useGoal(event.target.value), style: { display: 'block', width: '100%', boxSizing: 'border-box', marginTop: 6, padding: 8, color: 'inherit', background: 'var(--dsw-alias-bg-base)', border: '1px solid var(--dsw-alias-border-l3)', borderRadius: 6 } }),
            h('p', { style: { fontSize: 12 } }, '此目标决定模型筛选范围；其他主题的未完成任务和持续约束也会保留。修改目标后需重新预览，筛选目标不增加操作授权。'),
            h(Button, { variant: 'outline', disabled: loading || executing || recovering || modelLoading || topicLoading || autoBusy, onClick: previewModel }, modelLoading ? '正在筛选并核对…' : '模型筛选预览'),
            h('p', { style: { fontSize: 12 } }, '预览先不修改会话。通过检查后可明确选用这份候选；未选择时使用近期采样。'),
            h('p', { style: { fontSize: 12 } }, '先梳理全局清单再并行筛选，最多64批、192次请求；每阶段最多4个请求并行，完成即停止。'),
            modelLoading && !modelTask && h('p', { role: 'status' }, '正在准备材料并拆分批次…'),
            modelLoading && modelTask && h('section', { 'data-inplace-reset-progress': modelTask.progress.phase, role: 'status', 'aria-live': 'polite', style: { padding: 12, margin: '12px 0', border: '1px solid var(--dsw-alias-border-l3)', borderRadius: 8 } },
              h('b', null, previewPhases[modelTask.progress.phase]),
              h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: 12, margin: '8px 0', fontSize: 12 } },
                h('span', null, `本阶段完成 ${modelTask.progress.completedBatches} / ${modelTask.progress.totalBatches} 批`),
                h('span', { 'data-inplace-reset-parallel': modelTask.progress.running }, `并行 ${modelTask.progress.running} / ${modelTask.progress.concurrency}`),
              ),
              h('progress', { 'aria-label': `${previewPhases[modelTask.progress.phase]}批次进度`, max: Math.max(1, modelTask.progress.totalBatches), value: modelTask.progress.totalBatches ? modelTask.progress.completedBatches : undefined, style: { width: '100%', height: 8 } }),
              h('p', { style: { fontSize: 12, marginBottom: 0 } }, `已梳理 ${modelTask.progress.catalogued ?? 0} / ${modelTask.progress.sourceTotal} 个片段 · 已评分 ${modelTask.progress.assessed} 个 · 已用 ${modelTask.progress.requestCount} / ${modelTask.progress.requestLimit} 次请求 · 已用时 ${Math.max(0, Math.floor((Date.now() - Date.parse(modelTask.startedAt)) / 1000))} 秒`),
            ),
            modelLoading && h('p', { style: { fontSize: 12 } }, '关闭窗口后评估会继续；来源和配置未变时，再次预览可接回当前任务。'),
            modelError && h('p', { role: 'alert' }, modelError),
            model && h('div', { 'data-inplace-reset-model-status': model.status, 'data-inplace-reset-model-report': model.reportId, role: 'status' },
              h('b', null, ({ pass: '送评材料内检查通过', fail: '预览未通过', pending: '预览待核验', unavailable: '模型未评估' })[model.status]),
              h('p', null, `送评 ${model.coverage.assessed} / ${model.coverage.total} 个文本片段；保留 ${model.selected.length} 个${model.size ? `；交接包 ${(model.size / 1024).toFixed(1)} KB` : ''}`),
              h('section', { 'data-inplace-reset-continuation': contextSummary(model).goal, style: { margin: '12px 0' } },
                h('b', null, '本次续接依据'),
                h('p', { 'data-inplace-reset-goal': true }, model.continuation!.goal),
                h('p', null, `清单梳理 ${model.continuation!.coverage.assessed} / ${model.continuation!.coverage.total} 个片段；任务 ${contextSummary(model).task} · 约束 ${contextSummary(model).constraint} · 纠正/状态变更 ${contextSummary(model).change}`),
                h('small', null, '状态为模型推断。清单原文优先保留，不把闭环判断当独立验证。'),
                (model.continuation!.uncertain || model.continuation!.overflow) && h('p', { role: 'alert' }, model.continuation!.overflow ? '清单超过共享预算，未截断原文，不能应用。' : '任务分类或闭环状态存在待核验项，不能应用。'),
                h('details', null, h('summary', null, '查看任务、约束与纠正的原文依据'),
                  h('div', { style: { maxHeight: 240, overflow: 'auto' } }, model.continuation!.entries.map((entry) => h('div', { key: entry.candidate.id, style: { marginTop: 10 } },
                    h('small', null, `${entry.kinds.map((kind) => ({ task: '任务', constraint: '约束', change: '纠正/变更' })[kind]).join('、')} · 事件 #${entry.candidate.seq} · ${entry.candidate.historical ? '历史引用' : entry.candidate.role} · ${entry.candidate.id}`),
                    entry.resolved && h('p', { style: { fontSize: 12 } }, entry.resolved.outcome === 'pass' ? '模型推断可能已闭环/撤销；原文仍保留' : entry.resolved.outcome === 'pending' ? '闭环/撤销状态待核验' : '未发现充分闭环/撤销依据'),
                    h('pre', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: 12 } }, entry.candidate.text),
                  ))),
                ),
              ),
              !!model.batchCount && h('p', null, `筛选 ${model.batchCount} 批，核对 ${model.auditAttempts?.reduce((sum, attempt) => sum + (attempt.batches?.length ?? 0), 0) ?? 0} 批；使用 ${model.requestCount} 次请求${model.concurrency ? `；并行峰值 ${model.peakConcurrency ?? 0} / ${model.concurrency}` : ''}。`),
              !model.coverage.complete && h('p', null, '存在未送评文本，不能视为完整覆盖。'),
              (model.budgetOmissions ?? 0) > 0 && h('p', null, `体积预算另省略 ${model.budgetOmissions} 个待保留片段。`),
              h('ul', null, model.checks.map((check) => h('li', { key: check.key }, `${checkLabels[check.key] ?? check.key}：${({ pass: '通过', fail: '未通过', pending: '待核验' })[check.outcome]}（${model.batchCount && model.batchCount > 1 ? '最低批次P' : 'P'}=${Number(check.probability).toFixed(2)}）`))),
              model.strategy === 'conservative' && h('p', null, '本候选保守保留了全部送评原文，已重新核对；未改写原来的必要程度评分。'),
              h('p', { style: { fontSize: 12 } }, model.note),
              h(Button, { variant: 'outline', 'data-inplace-reset-use-model': true, 'aria-pressed': selectedModel?.reportId === model.reportId, disabled: model.status !== 'pass' || loading || executing || recovering || modelLoading || autoBusy || dry.canReset === false, onClick: () => setSelectedModel(model) }, selectedModel?.reportId === model.reportId ? '已选用此候选' : '本次使用模型候选'),
              selectedModel && h(Button, { variant: 'ghost', disabled: executing || recovering || autoBusy, onClick: () => setSelectedModel(null) }, '改用近期采样'),
              selectedModel && h('p', { role: 'status', 'data-inplace-reset-selected-model': selectedModel.reportId }, '本次重置将保存这份候选。请先查看原文及来源，再输入短ID确认。执行前会重新核对会话和评估配置。'),
              h('details', null,
                h('summary', null, '查看保留原文及来源'),
                h('div', { style: { maxHeight: 260, overflow: 'auto' } }, model.selected.map((item) => h('div', { key: item.id, style: { marginTop: 12 } },
                  h('small', null, `事件 #${item.seq} · ${item.historical ? '历史引用' : item.role === 'assistant' ? '助手陈述' : item.role === 'tool' ? '工具返回' : item.sourceKind === 'user' ? '用户消息' : '上下文消息'} · 片段 ${item.id}${item.retention === 'pending' || item.superseded === 'pending' ? ' · 保留待核验' : model.strategy === 'conservative' && item.retention === 'fail' ? ' · 保守保留原文' : ''}${item.superseded === 'pass' ? ' · 可能已被后续纠正，需对照来源' : ''}`),
                  h('pre', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', fontSize: 12 } }, item.text),
                ))),
              ),
            ),
          ),
          (!shown || !!recovery?.operations.length) && h(React.Fragment, null,
            h('p', null, recoveryOnly ? '恢复会先保留原位的新内容，再按摘要校验原日志。投递到此会话的已启用定时任务会临时暂停，原日志回来后恢复。' : '重置前会验证历史备份。投递到此会话的已启用定时任务会临时暂停，安全完成后恢复。正在运行或无法安全释放的会话会拒绝操作。'),
            h('label', { htmlFor: 'inplace-reset-confirm' }, `输入 ${shortId} 确认所选会话`),
            h('input', {
              id: 'inplace-reset-confirm',
              value: confirmText,
              onChange: (event: ReactTypes.ChangeEvent<HTMLInputElement>) => setConfirmText(event.target.value),
              autoComplete: 'off',
              disabled: loading || executing || modelLoading || topicLoading || recovering,
              style: { display: 'block', width: '100%', boxSizing: 'border-box', marginTop: 6, padding: 8, color: 'inherit', background: 'var(--dsw-alias-bg-base)', border: '1px solid var(--dsw-alias-border-l3)', borderRadius: 6 },
            }),
          ),
          shown && h('div', { role: shown.phase === 'NOT_RESET' ? 'alert' : 'status', 'data-inplace-reset-result': shown.phase },
            h('b', null, shown.phase === 'DONE' ? '重置已完成并校验' : shown.phase === 'RECOVERED' ? '原日志已恢复并校验' : '未重置'),
            shown.phase === 'DONE' && h('p', { 'data-inplace-reset-after': true }, `原日志轮次：${Number.isSafeInteger(shown.before.totalTurns) ? shown.before.totalTurns : '未统计'} → ${shown.after.totalTurns}；事件数：${shown.before.totalEvents} → ${shown.after.totalEvents}`),
            shown.phase === 'DONE' && shown.memory && Array.isArray(shown.memory.warnings) && ['heapUsed', 'rss'].every((key) => Number.isFinite(shown.memory?.before?.[key as keyof NodeJS.MemoryUsage]) && Number.isFinite(shown.memory?.after?.[key as keyof NodeJS.MemoryUsage])) && h('div', { 'data-inplace-reset-memory': true },
              h('p', null, `同进程内存观测：堆 ${(shown.memory.before.heapUsed / 1048576).toFixed(1)} → ${(shown.memory.after.heapUsed / 1048576).toFixed(1)} MB；RSS ${(shown.memory.before.rss / 1048576).toFixed(1)} → ${(shown.memory.after.rss / 1048576).toFixed(1)} MB`),
              h('small', null, `已清理 ${shown.memory.queryEntries + shown.memory.persistenceEntries} 项读取缓存；${shown.memory.gcCompleted ? '已请求运行时回收' : '等待自然回收'}。其他会话活动会影响进程总量。`),
              shown.memory.warnings.map((warning, index) => h('p', { key: index, role: 'status' }, warning)),
            ),
            shown.phase === 'NOT_RESET' && h('p', null, shown.note),
            shown.phase === 'RECOVERED' && shown.wentOn && h('p', null, '日志之前已回到原处，会话又接着用过：日志后来的内容原样留着。原处的 rewind 记录只看了还在不在；原来的若这次才搬回来，之后新写的在保全目录里。'),
            shown.phase !== 'NOT_RESET' && shown.auditWarning && h('p', { role: 'alert' }, shown.auditWarning),
            shown.phase === 'DONE' && shown.releaseWarning && h('p', { role: 'alert' }, shown.releaseWarning),
            shown.phase !== 'NOT_RESET' && !!shown.schedulesResumed && h('p', null, `已恢复 ${shown.schedulesResumed} 个定时任务。`),
            shown.phase === 'DONE' && shown.backupDeleted && h('p', { 'data-inplace-reset-backup-deleted': true }, '已自动删除归档备份会话。'),
            shown.phase === 'DONE' && shown.cleanupWarning && h('p', { role: 'alert' }, shown.cleanupWarning),
            shown.phase !== 'NOT_RESET' && shown.scheduleWarning && h('p', { role: 'alert' }, shown.scheduleWarning),
            shown.phase === 'DONE' && shown.handoffMode === 'model' && h('p', { 'data-inplace-reset-applied-model': shown.modelReportId }, `交接来源：模型候选 ${shown.modelReportId}`),
            shown.phase === 'DONE' && shown.after.agentPreset && h('p', { 'data-inplace-reset-after-preset': shown.after.agentPreset }, `重生后的 Agent 预设：${shown.after.agentPreset}`),
            shown.phase === 'DONE' && shown.forkId && h('p', { style: { overflowWrap: 'anywhere' } }, `历史备份：${shown.forkId}`),
            shown.phase === 'DONE' && shown.backupTrimmedToSeq !== undefined && h('p', { 'data-inplace-reset-backup-trimmed': shown.backupTrimmedToSeq }, `备份快照裁剪至事件 ${shown.backupTrimmedToSeq}（源日志超出fork体积上限）；完整原件在隔离区按字节保留。`),
          ),
        ),
      );
    }

    function RecoveryList({ onChoose, onClose }: { onChoose: (id: string) => void; onClose: () => void }) {
      const [view, setView] = React.useState<RecoveryIndexView | null>(null);
      const [error, setError] = React.useState<string | null>(null);
      const [attempt, setAttempt] = React.useState(0);
      React.useEffect(() => {
        const controller = new AbortController();
        setError(null);
        setView(null);
        rpc<RecoveryIndexView>('sessionResetRecoveries', {}, controller.signal).then((value) => {
          if (!validRecovery(value)) throw new Error('恢复列表不可校验');
          if (!controller.signal.aborted) setView(value);
        }).catch((reason) => { if (!controller.signal.aborted) setError(errorMessage(reason)); });
        return () => controller.abort();
      }, [attempt]);
      return h(Modal, { open: true, title: '恢复中断重置', onClose, closeLabel: '关闭', footer: h(Button, { variant: 'outline', onClick: () => setAttempt((value) => value + 1) }, '刷新列表') },
        h('div', { 'data-reset-recoveries-list': true },
          !view && !error && h('p', { role: 'status' }, '正在读取恢复记录…'),
          error && h('p', { role: 'alert' }, error),
          view && h(React.Fragment, null,
            !view.operations.length && !view.issues.length && h('p', null, '没有待恢复的重置。'),
            view.issues.map((issue, index) => h('p', { key: index, role: 'alert' }, issue)),
            view.warnings.slice(0, 5).map((warning, index) => h('p', { key: `warning-${index}` }, warning)),
            view.operations.map((operation) => h('div', { key: operation.operationId, style: { marginTop: 12 } },
              h('p', { style: { overflowWrap: 'anywhere' } }, `${operation.sessionId} · ${operation.createdAt}`),
              h(Button, { variant: 'outline', onClick: () => onChoose(operation.sessionId) }, '核对并恢复…'),
            )),
          ),
        ),
      );
    }

    function EvaluationSettings() {
      const [view, setView] = React.useState<EvaluationSettingsView | null>(null);
      const [apiBase, setApiBase] = React.useState('');
      const [apiKey, setApiKey] = React.useState('');
      const [loading, setLoading] = React.useState(true);
      const [saving, setSaving] = React.useState(false);
      const [error, setError] = React.useState<string | null>(null);
      const [notice, setNotice] = React.useState<string | null>(null);
      const [attempt, setAttempt] = React.useState(0);
      const validView = (value: EvaluationSettingsView) => value && typeof value.apiBase === 'string' && Object.keys(value).every((key) => ['apiBase', 'configured', 'hasSavedKey', 'usingDefault', 'writable'].includes(key)) && ['configured', 'hasSavedKey', 'usingDefault', 'writable'].every((key) => typeof (value as unknown as Record<string, unknown>)[key] === 'boolean');
      React.useEffect(() => {
        const controller = new AbortController();
        setLoading(true);
        setError(null);
        rpc<EvaluationSettingsView>('sessionResetEvaluationSettings', {}, controller.signal).then((value) => {
          if (!validView(value)) throw new Error('评估模型配置响应无效');
          if (!controller.signal.aborted) { setView(value); setApiBase(value.apiBase); }
        }).catch((reason) => { if (!controller.signal.aborted) setError(errorMessage(reason)); })
          .finally(() => { if (!controller.signal.aborted) setLoading(false); });
        return () => controller.abort();
      }, [attempt]);
      const save = async (event: ReactTypes.FormEvent) => {
        event.preventDefault();
        if (!view?.writable || loading || saving || !apiBase.trim() || (!apiKey.trim() && !view.hasSavedKey)) return;
        setSaving(true);
        setError(null);
        setNotice(null);
        try {
          const value = await rpc<EvaluationSettingsView>('sessionResetSaveEvaluationSettings', { request: { apiBase: apiBase.trim(), ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}) } });
          if (!validView(value)) throw new Error('保存结果无效，请重新读取配置');
          setView(value);
          setApiBase(value.apiBase);
          setApiKey('');
          setNotice('已保存，将用于下一次评估。');
        } catch (reason) { setError(errorMessage(reason)); }
        finally { setSaving(false); }
      };
      const inputStyle: ReactTypes.CSSProperties = { width: '100%', boxSizing: 'border-box', padding: '8px 10px', color: 'inherit', background: 'var(--dsw-alias-bg-layer-1)', border: '1px solid var(--dsw-alias-border-l3)', borderRadius: 6 };
      return h('section', { 'data-evaluation-settings': true, 'aria-busy': loading || saving, style: { maxWidth: 720, marginTop: 20, paddingTop: 20, borderTop: '1px solid var(--dsw-alias-border-l3)' } },
        h('h3', { style: { margin: '0 0 8px' } }, '评估模型'),
        h('p', { style: { fontSize: 13, color: 'var(--dsw-alias-label-secondary)' } }, '用于采样质量评估，使用 typesafe-ai/jev 评估协议。'),
        loading && h('p', { role: 'status' }, '正在读取配置…'),
        error && h('p', { role: 'alert' }, error),
        !loading && !view && h(Button, { variant: 'outline', onClick: () => setAttempt((value) => value + 1) }, '重新读取配置'),
        view && h('form', { onSubmit: save, style: { display: 'flex', flexDirection: 'column', gap: 10 } },
          h('label', { htmlFor: 'evaluation-api-base' }, 'API Base'),
          h('input', { id: 'evaluation-api-base', type: 'url', value: apiBase, maxLength: 2048, disabled: saving || !view.writable, placeholder: 'https://ai-gateway.vercel.sh', autoComplete: 'off', onChange: (event: ReactTypes.ChangeEvent<HTMLInputElement>) => { setApiBase(event.target.value); setNotice(null); }, style: inputStyle }),
          h('small', null, '仅填域名会补全 /v4/ai/evaluation-model；也可填写完整评估接口地址。'),
          h('label', { htmlFor: 'evaluation-api-key' }, 'API Key'),
          h('input', { id: 'evaluation-api-key', type: 'password', value: apiKey, maxLength: 16384, disabled: saving || !view.writable, placeholder: view.hasSavedKey ? '已保存，留空保留现有 Key' : '首次保存请填写 API Key', autoComplete: 'new-password', spellCheck: false, onChange: (event: ReactTypes.ChangeEvent<HTMLInputElement>) => { setApiKey(event.target.value); setNotice(null); }, style: inputStyle }),
          h('small', { 'data-evaluation-key-status': true }, view.hasSavedKey ? 'API Key 已保存，不回显；更换服务域名时请重新填写。' : view.configured ? '当前使用现有默认凭证；保存自定义配置时请填写 Key。' : '尚未配置 API Key。'),
          !view.writable && h('p', { role: 'alert' }, '当前环境没有可写的凭证存储。'),
          notice && h('p', { role: 'status', 'data-evaluation-saved': true }, notice),
          h(Button, { type: 'submit', variant: 'primary', disabled: saving || !view.writable || !apiBase.trim() || (!apiKey.trim() && !view.hasSavedKey) }, saving ? '正在保存…' : '保存评估模型配置'),
        ),
      );
    }

    return {
      inject: ['slots'],
      apply(ctx: ClientContext) {
        let target: OverlayTarget | null = null;
        try {
          const saved = JSON.parse(window.sessionStorage.getItem(completedKey) ?? 'null');
          if (saved?.completed && isSuccess(saved.completed, saved.sessionId)) target = saved;
        } catch { /* An unavailable browser store must not block plugin activation. */ }
        const listeners = new Set<() => void>();
        const publish = (next: OverlayTarget | null) => {
          try { window.sessionStorage.removeItem(completedKey); } catch {}
          target = next;
          for (const listener of listeners) listener();
        };
        const subscribe = (listener: () => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        };
        const snapshot = () => target;

        function ResetMenuItem({ sessionId, displayTitle, useMenuOpenState }: MenuProps) {
          const [, setMenuOpen] = useMenuOpenState();
          return h(MenuItemButton, {
            icon: h('span', { 'aria-hidden': true }, '⟲'),
            onSelect: () => {
              setMenuOpen(false);
              publish({ sessionId, displayTitle });
            },
          }, '原地重置…');
        }

        // 自动模式的动效 keyframes 只注入一次；无 DOM 环境下静默跳过。
        ctx.effect(() => {
          if (typeof document === 'undefined' || document.getElementById('inplace-reset-auto-style')) return undefined;
          const style = document.createElement('style');
          style.id = 'inplace-reset-auto-style';
          style.textContent = '@keyframes inplaceResetSlide{0%{transform:translateX(-110%)}100%{transform:translateX(285%)}}@keyframes inplaceResetPulse{0%,100%{opacity:1}50%{opacity:.5}}';
          document.head.append(style);
          return () => style.remove();
        }, 'session-reset: auto-run motion styles');

        function AutoChipList() {
          const runs = React.useSyncExternalStore(subscribeAuto, autoSnapshot, autoSnapshot);
          return h('div', { 'data-inplace-reset-auto-chips': true, style: { position: 'fixed', right: 16, bottom: 16, zIndex: 1200, display: 'flex', flexDirection: 'column', gap: 8, maxWidth: 320 } },
            runs.map((run) => h('div', { key: run.sessionId, 'data-inplace-reset-auto-chip': `${run.mode}:${run.phase}`, role: 'status', style: { padding: '10px 12px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-l3)', background: 'var(--dsw-alias-bg-base)', boxShadow: '0 4px 16px rgba(0,0,0,0.18)' } },
              h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 } },
                h('b', { style: { fontSize: 12, animation: run.phase === 'evaluating' || run.phase === 'executing' ? 'inplaceResetPulse 1.6s ease-in-out infinite' : undefined } }, `${({ evaluate: '按评估重置', full: '全套全选重置' } as const)[run.mode]} · ${({ evaluating: '评估中', executing: '重置中', done: '已完成', failed: '未完成' } as const)[run.phase]}`),
                (run.phase === 'done' || run.phase === 'failed') && h('button', { type: 'button', 'aria-label': '移除自动重置状态', onClick: () => { autoRuns.delete(run.sessionId); notifyAuto(); }, style: { border: 'none', background: 'transparent', color: 'inherit', cursor: 'pointer', padding: '0 2px', lineHeight: 1 } }, '×'),
              ),
              h('div', { style: { fontSize: 11, opacity: 0.8, overflowWrap: 'anywhere' } }, run.displayTitle || run.sessionId),
              run.phase === 'evaluating' && h('div', { style: { fontSize: 11, marginTop: 4 } }, run.task ? `${previewPhases[run.task.progress.phase]} · ${run.task.progress.completedBatches} / ${run.task.progress.totalBatches} 批` : '正在准备材料…'),
              run.phase === 'executing' && h('div', { style: { height: 5, borderRadius: 3, background: 'var(--dsw-alias-border-l3)', overflow: 'hidden', marginTop: 6, position: 'relative' } }, h('span', { style: { position: 'absolute', top: 0, bottom: 0, left: 0, width: '40%', borderRadius: 3, background: 'var(--dsw-alias-label-primary, currentColor)', animation: 'inplaceResetSlide 1.1s ease-in-out infinite' } })),
              run.phase === 'done' && h('button', { type: 'button', 'data-inplace-reset-auto-receipt': true, onClick: () => publish({ sessionId: run.sessionId, displayTitle: run.displayTitle, completed: run.done! }) }, '查看回执'),
              run.phase === 'failed' && h('button', { type: 'button', 'data-inplace-reset-auto-retry': true, onClick: () => publish({ sessionId: run.sessionId, displayTitle: run.displayTitle }) }, '查看会话'),
            )),
          );
        }

        function ResetOverlay() {
          const request = React.useSyncExternalStore(subscribe, snapshot, snapshot);
          const runs = React.useSyncExternalStore(subscribeAuto, autoSnapshot, autoSnapshot);
          const chips = runs.length ? h(AutoChipList) : null;
          if (!request) return chips;
          if ('kind' in request) {
            const list = h(RecoveryList, { onChoose: (id) => publish({ sessionId: id, displayTitle: `中断重置 · ${id.slice(8, 16)}`, recoveryOnly: true }), onClose: () => publish(null) });
            return chips ? h(React.Fragment, null, list, chips) : list;
          }
          const dialog = h(ResetDialog, { ...request, key: request.recoveryOnly ? `${request.sessionId}/recovery` : request.sessionId, onClose: () => publish(null) });
          return chips ? h(React.Fragment, null, dialog, chips) : dialog;
        }

        ctx.effect(() => ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register({
          name: 'sidebar.workspaces.session.menu.item',
          id: '@local/dsh-session-inplace-reset/menu',
          order: 350,
        }, ResetMenuItem)), 'session-reset-inplace: session menu');
        ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: '@local/dsh-session-inplace-reset/dialog',
        }, ResetOverlay)), 'session-reset-inplace: reset dialog');
        ctx.effect(() => ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
          name: 'sidebar.footer.action', id: '@local/dsh-session-inplace-reset/recoveries', order: 100,
        }, ({ wide }: { wide: boolean }) => h(Button, { type: 'button', variant: 'ghost', title: '恢复中断重置', 'aria-label': '恢复中断重置', 'data-reset-recoveries-entry': true, onClick: () => publish({ kind: 'recoveries' }) }, wide ? '恢复重置' : '↶'))), 'session-reset: global recovery entry');
        ctx.effect(() => ctx.slots.inject('settings.models.footer', () => ctx.slots.register({
          name: 'settings.models.footer',
          id: '@local/dsh-session-inplace-reset/evaluation-settings',
          order: 100,
        }, EvaluationSettings)), 'session-reset: evaluation settings');
        ctx.effect(() => () => { target = null; listeners.clear(); }, 'session-reset-inplace: dialog state');
      },
    };
  },
});
