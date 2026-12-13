import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerDistillationTools } from './distillation/tools.ts';
import { registerResearchTools } from './research-tools.ts';
import { registerInvestigationTools } from './investigation-tools.ts';
import { registerInvestigationHypothesisTools } from './investigation-hypothesis-tools.ts';
import { registerReplayTools } from './replay-tools.ts';
import { deepSeekConfig } from './distillation/deepseek.ts';
import { SOL_LABEL } from './model-policy.ts';
import { assistantMarkdownCompatibility } from './markdown.ts';
import { registerLiteratureTools } from './literature/tools.ts';
import { weknoraConfig } from './literature/weknora.ts';
import { localIndexCoverage } from './literature/local-index.ts';
import { registerKnowledgeTools } from './knowledge-tools.ts';
import { registerKnowledgeTurns } from './knowledge-turn.ts';

export default function spina(pi: ExtensionAPI) {
  pi.registerMarkdownTransformer(assistantMarkdownCompatibility);
  const explicitPages = process.env.SPINA_KNOWLEDGE_PAGES?.trim();
  const knowledge = registerKnowledgeTools(pi, 'data/distillation/spina.sqlite',
    explicitPages || 'data/literature/working-knowledge-pages.jsonl', {automaticPages:!explicitPages});
  registerKnowledgeTurns(pi, knowledge.discover);
  registerDistillationTools(pi);
  registerResearchTools(pi);
  registerInvestigationTools(pi);
  registerInvestigationHypothesisTools(pi);
  registerReplayTools(pi);
  registerLiteratureTools(pi);
  const showStatus = (ctx: ExtensionContext, state: string) => {
    if (ctx.hasUI) ctx.ui.setStatus("spina", `SpinA · ${state}`);
  };

  pi.on("session_start", async (_event, ctx) => {
    showStatus(ctx, "就绪");
    if (ctx.hasUI) {
      ctx.ui.setWidget("spina", [
        "SpinA · 尖晶石制备与自主科研",
        "输入化学式或研究问题。/research 建立或继续课题，/replay 回放实验选点，/distill 处理论文。",
      ]);
    }
  });
  pi.on("agent_start", async (_event, ctx) => showStatus(ctx, "处理中"));
  pi.on("agent_settled", async (_event, ctx) => showStatus(ctx, "就绪"));

  pi.registerCommand("spina", {
    description: "查看 SpinA harness 状态",
    handler: async (_args, ctx) => {
      let deepSeekReady = false;
      try { deepSeekReady = Boolean(deepSeekConfig().apiKey); } catch { /* Show configuration state without exposing credentials. */ }
      let literatureStatus = '未配置';
      try { if (weknoraConfig()) literatureStatus = '已配置'; } catch { literatureStatus = '配置不完整'; }
      let localStatus;
      try {
        const index = await localIndexCoverage(ctx.cwd);
        localStatus = index.index_available ? `${index.sources} 份原件，${index.pages} 页` : '尚未建立，可用 literature index --backend local 导入';
      } catch (error) { localStatus = error instanceof Error ? error.message : String(error); }
      ctx.ui.notify([
        "SpinA",
        `蒸馏模型：DeepSeek 官方 API / ${process.env.SPINA_DISTILL_MODEL ?? 'deepseek-flash'} (${process.env.SPINA_DISTILL_EFFORT ?? 'high'})`,
        `DeepSeek 密钥：${deepSeekReady ? '已配置' : '未配置'}`,
        `核验模型：${SOL_LABEL}`,
        `PDF 提取：${process.env.SPINA_MINERU_PYTHON?.trim() ? 'MinerU' : '原有解析器'}`,
        `WeKnora 全文检索：${literatureStatus}`,
        `本地全文索引：${localStatus}`,
        `问答模型：${ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "未选择"} (${ctx.thinkingLevel ?? pi.getThinkingLevel()})`,
        `研究产物：${process.env.SPINA_RESEARCH_DB?.trim() || 'data/research/research.sqlite'}（课题、证据、假设与实测）`,
        `项目目录：${ctx.cwd}`,
      ].join("\n"), "info");
    },
  });
}
