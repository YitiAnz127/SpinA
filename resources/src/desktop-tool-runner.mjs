import { parentPort, workerData } from 'node:worker_threads';
import { Check } from 'typebox/value';
import { registerDistillationTools } from '../../src/distillation/tools.ts';
import { registerResearchTools } from '../../src/research-tools.ts';
import { registerKnowledgeTools } from '../../src/knowledge-tools.ts';

const tools = new Map();
const registry = {
  registerTool(tool) {
    if (tool.annotations?.readOnlyHint && tool.annotations?.openWorldHint === false) tools.set(tool.name, tool);
  },
  registerCommand() {},
};
const pages = process.env.SPINA_KNOWLEDGE_PAGES?.trim();
registerKnowledgeTools(registry, 'data/distillation/spina.sqlite',
  pages || 'data/literature/working-knowledge-pages.jsonl', { automaticPages: !pages });
registerDistillationTools(registry);
registerResearchTools(registry);

const controllers = new Map();
async function run({id, name, args, sessionId}, signal) {
  const tool = tools.get(name);
  if (!tool || !Check(tool.parameters, args)) throw new Error('请检查输入项、数值范围及必填字段。');
  if (name === 'inspect_paper_sources' || name === 'read_paper_pages') {
    if (!args.paper_id || args.path || args.sources) throw new Error('请使用工作库的论文编号读取 PDF。');
    if (name === 'read_paper_pages') args.include_images = false;
  }
  const ctx = { cwd: workerData.projectRoot, signal, sessionManager: {getSessionId: () => sessionId} };
  const result = await tool.execute(id, args, signal, undefined, ctx);
  signal.throwIfAborted();
  return result.details;
}
parentPort.on('message', async request => {
  if (request.cancel) { controllers.get(request.cancel)?.abort(); return; }
  const {id} = request;
  const controller = new AbortController();
  controllers.set(id, controller);
  try { parentPort.postMessage({id, value: await run(request, controller.signal)}); }
  catch (err) { parentPort.postMessage({id, error:err.message || String(err)}); }
  finally { controllers.delete(id); }
});
