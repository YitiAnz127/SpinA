import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { searchLiterature } from './weknora.ts';
import { BackendQuerySchema, selectLiteratureBackend } from './backend.ts';
import { searchLocalLiterature } from './local-index.ts';

export function registerLiteratureTools(pi: ExtensionAPI): void {
  pi.registerTool({
    name: 'search_literature', label: '检索论文正文与 SI',
    description: '在已有索引中检索正文与 SI，返回原文片段、文件 SHA-256 与 PDF 页序。可指定 paper_id 和 source_kind。默认使用已配置的 WeKnora，本地检索可指定 backend=local。',
    parameters: BackendQuerySchema,
    annotations: { readOnlyHint: true, openWorldHint: true },
    execute: async (_callId, params, signal, _onUpdate, ctx) => {
      const { backend, ...query } = params;
      const selected = selectLiteratureBackend(backend);
      const details = selected.name === 'local' ? await searchLocalLiterature(ctx.cwd, query, { signal })
        : await searchLiterature(ctx.cwd, query, selected.config, signal);
      return { content: [{ type: 'text', text: JSON.stringify(details, null, 2) }], details };
    },
  });
}
