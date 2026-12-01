import { resolve } from 'node:path';
import { Type } from 'typebox';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { commitReplayChoice, getResearchReplayStatus, revealReplayChoice } from './research/replay.ts';

const tools = ['get_research_replay', 'step_research_replay'];
const result = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }], details: value });

function operatorError(error: unknown, variable: string): string {
  // Node filesystem errors can include an evaluator-only filename. The planner never needs the path.
  if (!(error instanceof Error) || 'code' in error) return '请操作者检查 ' + variable + ' 的文件格式与读取权限。';
  return error.message;
}

function manualRun(cwd: string) {
  const setting = process.env.SPINA_REPLAY_RUN?.trim();
  if (!setting) throw new Error('请操作者用 replay start 建立手动运行，并设置 SPINA_REPLAY_RUN。');
  const path = resolve(cwd, setting);
  let view;
  try { view = getResearchReplayStatus(path); }
  catch (error) { throw new Error(operatorError(error, 'SPINA_REPLAY_RUN')); }
  if (view.policy !== 'manual') throw new Error('模型回放工具仅接受使用 replay start 建立的 manual 运行。');
  return { path, view };
}

export function registerReplayTools(pi: ExtensionAPI): void {
  let previousTools: string[] | undefined;
  pi.on('before_agent_start', event => {
    if (event.messageType !== 'custom' || event.message.customType !== 'spina-replay') return;
    previousTools = pi.getActiveTools();
    const mode = (event.message.details as { mode?: string } | undefined)?.mode;
    event.systemPromptOptions.selectedTools = mode === 'status' ? [tools[0]] : [...tools];
  });
  pi.on('agent_settled', () => {
    if (!previousTools) return;
    pi.setActiveTools(previousTools);
    previousTools = undefined;
  });
  pi.registerTool({
    name: tools[0], label: '查看历史实验回放',
    description: '查看操作者已建立的回放。返回五个可见条件、当前轮次、剩余预算及已揭示历史。选择下一步只使用这些信息。',
    parameters: Type.Object({}, { additionalProperties: false }),
    annotations: { readOnlyHint: true, openWorldHint: false },
    execute: async (_id, _params, _signal, _update, ctx) => {
      const { view } = manualRun(ctx.cwd);
      return result({ ...view, csv_configured: Boolean(process.env.SPINA_REPLAY_CSV?.trim()) });
    },
  });

  pi.registerTool({
    name: tools[1], label: '选择实验条件并揭示一条测量',
    description: '新轮提交 round、candidate_id、probability（单相概率）及 reason。提交后冻结预测，执行器只揭示该轮的一条历史测量。恢复已冻结的轮次时只传 round。',
    parameters: Type.Object({
      round: Type.Integer({ minimum: 1 }), candidate_id: Type.Optional(Type.String({ pattern: '^c_[0-9a-f]{20}$' })),
      probability: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })), reason: Type.Optional(Type.String({ minLength: 1 })),
    }, { additionalProperties: false }),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    executionMode: 'sequential',
    execute: async (_id, params, _signal, _update, ctx) => {
      const { path, view } = manualRun(ctx.cwd);
      let record = view.history.find(r => r.round === params.round);
      const { candidate_id, probability, reason } = params;
      const supplied = [candidate_id, probability, reason].filter(x => x !== undefined).length;
      if (supplied) {
        if (candidate_id === undefined || probability === undefined || reason === undefined)
          throw new Error('新选择须同时提供 candidate_id、probability 和 reason。恢复已提交轮次只需 round。');
        try {
          const frozen = commitReplayChoice(path, { round: params.round, candidateId: candidate_id, probability, reason });
          // Keep the outcome of an already revealed round on an identical retry.
          record ??= frozen;
        } catch (error) { throw new Error(operatorError(error, 'SPINA_REPLAY_RUN')); }
      }
      if (!record) throw new Error('此轮尚未提交。请先查看候选并提交预测及选择依据。');
      if (record.outcome) return result({ status: 'revealed', record });
      const csv = process.env.SPINA_REPLAY_CSV?.trim();
      if (!csv) return result({ status: 'awaiting_reveal', record, operator_action: '预测已冻结。请操作者配置 SPINA_REPLAY_CSV，然后仅传相同 round 恢复。' });
      try {
        return result({ status: 'revealed', record: revealReplayChoice(path, { round: params.round, csvPath: resolve(ctx.cwd, csv) }) });
      } catch (error) {
        return result({ status: 'awaiting_reveal', record,
          operator_action: operatorError(error, 'SPINA_REPLAY_CSV') + ' 预测已冻结，修正后仅传相同 round 恢复。' });
      }
    },
  });

  pi.registerCommand('replay', {
    description: '按给定预算完成历史实验回放；/replay status 查看候选与已揭示结果。',
    handler: async (args, ctx) => {
      const mode = args.trim();
      if (mode && mode !== 'status') { ctx.ui.notify('用法：/replay 或 /replay status', 'warning'); return; }
      try { manualRun(ctx.cwd); }
      catch (error) { ctx.ui.notify(operatorError(error, 'SPINA_REPLAY_RUN'), 'warning'); return; }
      if (!ctx.isIdle()) { ctx.ui.notify('请在当前回答结束后启动回放。', 'warning'); return; }
      const prompt = mode === 'status'
        ? '仅调用 get_research_replay 汇报当前预算、候选条件和已揭示历史。'
        : '仅使用 get_research_replay 与 step_research_replay 进行历史实验回放。先查看公开状态。若缺少实测数据配置，说明当前候选后停止。'
          + '逐轮依据可见条件和已揭示历史选择一个新条件，先明确单相概率和可检验的选择依据。待揭示的已提交轮次只传 round 恢复。'
          + '遇到 operator_action 时展示给操作者并停止。预算耗尽后汇报命中数和 Brier 分数。区分历史回放与新实验，模型可能接触过公开研究。';
      // Pi dispatches extension messages asynchronously. Limit the actual run, not the slash-command callback.
      pi.sendMessage({ customType: 'spina-replay', content: prompt, details: { mode }, display: false }, { triggerTurn: true });
    },
  });
}
