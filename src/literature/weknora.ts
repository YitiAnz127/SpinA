import { createHash } from 'node:crypto';
import { Type, type Static } from 'typebox';
import { Check } from 'typebox/value';
import { readPaperFile, resolvePaper, resolvePaperFile } from '../distillation/documents.ts';
import { sourceVersion } from '../distillation/source-version.ts';

const id = Type.String({ pattern: '^[A-Za-z0-9_-]{1,100}$' });
const paperId = Type.String({ pattern: '^[A-Za-z0-9_-]{1,80}$' });
const text = Type.String({ minLength: 1 });
const kind = Type.Union([Type.Literal('body'), Type.Literal('si')]);
const doi = Type.String({ pattern: '^10\\.\\d{4,9}/\\S+$' });
const fingerprint = Type.String({ pattern: '^[a-f0-9]{64}$' });
export const LiteratureIndexSchema = Type.Object({
  paper_id: paperId, doi: Type.Optional(doi), title: Type.Optional(text),
  sources: Type.Array(Type.Object({ path: text, kind }, { additionalProperties: false }), { minItems: 1, maxItems: 8 }),
}, { additionalProperties: false });
export const LiteratureQuerySchema = Type.Object({
  query: Type.String({ minLength: 1, maxLength: 1500 }), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
  paper_id: Type.Optional(paperId), source_kind: Type.Optional(kind),
}, { additionalProperties: false });

const metadataSchema = Type.Object({
  spina_paper_id: id, spina_doi: doi, spina_title: text, spina_kind: kind, spina_path: text, spina_sha256: fingerprint,
});
const knowledgeSchema = Type.Object({
  id, knowledge_base_id: id, parse_status: text, metadata: Type.Optional(Type.Unknown()),
});
const hitSchema = Type.Object({
  id: text, knowledge_id: id, content: Type.String(), score: Type.Optional(Type.Number()),
  source_locators: Type.Optional(Type.Union([Type.Array(Type.Unknown()), Type.Null()])),
});
const pdfLocatorSchema = Type.Object({ type: Type.Literal('pdf'), page: Type.Integer({ minimum: 1 }) });
interface WeKnoraConfig { baseUrl: string; kbId: string; apiKey: string }

export function weknoraConfig(mode: 'search' | 'index' = 'search'): WeKnoraConfig | undefined {
  const baseUrl = process.env.SPINA_WEKNORA_URL?.trim().replace(/\/+$/, '');
  const kbId = process.env.SPINA_WEKNORA_KB_ID?.trim();
  const apiKey = (mode === 'index' ? process.env.SPINA_WEKNORA_INGEST_KEY ?? process.env.SPINA_WEKNORA_API_KEY
    : process.env.SPINA_WEKNORA_API_KEY)?.trim();
  if (!baseUrl && !kbId && !apiKey) return undefined;
  if (!baseUrl || !kbId || !Check(id, kbId) || !apiKey) throw new Error('请配置 WeKnora 地址、知识库 ID 和对应的 API Key');
  const parsed = URL.parse(baseUrl);
  if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('SPINA_WEKNORA_URL 必须为 HTTP(S) 服务地址');
  }
  return { baseUrl, kbId, apiKey };
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

async function request(config: WeKnoraConfig, path: string,
  options: { body?: string | FormData; signal?: AbortSignal; acceptConflict?: boolean } = {}) {
  const { body, signal, acceptConflict } = options;
  signal?.throwIfAborted();
  let response: Response;
  try {
    response = await fetch(`${config.baseUrl}/api/v1${path}`, {
      method: body === undefined ? 'GET' : 'POST', body, redirect: 'error',
      headers: { 'X-API-Key': config.apiKey, ...(typeof body === 'string' ? { 'Content-Type': 'application/json' } : {}) },
      signal: AbortSignal.any([AbortSignal.timeout(60000), ...(signal ? [signal] : [])]),
    });
  } catch {
    signal?.throwIfAborted();
    throw new Error('无法连接 WeKnora 或请求超时');
  }
  const reused = response.status === 409 && acceptConflict === true;
  if (!response.ok && !reused) {
    await response.body?.cancel();
    throw new Error(`WeKnora 请求失败（HTTP ${response.status}）`);
  }
  const result: unknown = await response.json().catch(() => {
    signal?.throwIfAborted();
    throw new Error('WeKnora 未返回有效 JSON');
  });
  if (!result || typeof result !== 'object' || !('data' in result) || (!reused && (!('success' in result) || result.success !== true))) {
    throw new Error('WeKnora 返回结果结构无效');
  }
  const total = 'total' in result && typeof result.total === 'number' ? result.total : undefined;
  return { data: result.data, reused, total };
}

export async function indexLiterature(root: string, input: Static<typeof LiteratureIndexSchema>, config: WeKnoraConfig, signal?: AbortSignal, expectedDigests?: ReadonlyMap<string,string>) {
  if (!Check(LiteratureIndexSchema, input)) throw new Error('索引输入需要 paper_id 以及明确标记 body 或 si 的 sources');
  const { paper } = await resolvePaper(root, input);
  const imported = [];
  for (const source of input.sources) {
    const { relativePath, buffer } = await readPaperFile(root, source.path, signal);
    const metadata = { spina_paper_id: paper.paper_id, spina_doi: paper.doi, spina_title: paper.title,
      spina_kind: source.kind, spina_path: relativePath, spina_sha256: sha256(buffer) };
    const expected = expectedDigests?.get(source.path);
    if (expected && metadata.spina_sha256 !== expected) throw new Error(`原件与制备记录绑定的 SHA-256 不一致：${source.path}`);
    const name = `${source.kind}-${metadata.spina_sha256}.pdf`;
    const body = new FormData();
    body.set('file', new Blob([new Uint8Array(buffer)], { type: 'application/pdf' }), name);
    body.set('fileName', `${paper.paper_id}/${name}`);
    body.set('metadata', JSON.stringify(metadata));
    body.set('process_config', JSON.stringify({ parser_engine_rules: [{ file_types: ['pdf'], engine: 'mineru' }],
      summary_enabled: false, graph_enabled: false }));
    const { data, reused } = await request(config, `/knowledge-bases/${config.kbId}/knowledge/file`, { body, signal, acceptConflict: true });
    if (!Check(knowledgeSchema, data) || data.knowledge_base_id !== config.kbId) throw new Error('WeKnora 返回的文档或知识库无效');
    const saved = data.metadata;
    if (!Check(metadataSchema, saved) || (Object.keys(metadata) as (keyof typeof metadata)[]).some(key => saved[key] !== metadata[key])) {
      throw new Error(`WeKnora 索引来源不一致：${relativePath}`);
    }
    imported.push({ knowledge_id: data.id, path: relativePath, kind: source.kind, parse_status: data.parse_status, reused });
  }
  return imported;
}

export async function literatureStatus(knowledgeId: string, config: WeKnoraConfig, signal?: AbortSignal) {
  if (!Check(id, knowledgeId)) throw new Error('WeKnora 文档 ID 无效');
  const { data } = await request(config, `/knowledge/${knowledgeId}`, { signal });
  if (!Check(knowledgeSchema, data) || data.id !== knowledgeId || data.knowledge_base_id !== config.kbId) {
    throw new Error('WeKnora 返回的文档或知识库无效');
  }
  return { knowledge_id: data.id, parse_status: data.parse_status };
}

async function indexedPaperSources(config: WeKnoraConfig, paperId: string, sourceKind?: Static<typeof kind>, signal?: AbortSignal) {
  const documents = new Map<string, Static<typeof knowledgeSchema>>();
  const pageSize = 50;
  for (let page = 1; ; page++) {
    const params = new URLSearchParams({ folder_path: paperId, parse_status: 'completed', page: String(page), page_size: String(pageSize) });
    const { data, total } = await request(config, `/knowledge-bases/${config.kbId}/knowledge?${params}`, { signal });
    if (!Array.isArray(data) || total === undefined || !Number.isSafeInteger(total) || total < 0) throw new Error('WeKnora 返回的论文文件列表结构无效');
    for (const entry of data) {
      if (Check(knowledgeSchema, entry) && entry.knowledge_base_id === config.kbId && entry.parse_status === 'completed' &&
          Check(metadataSchema, entry.metadata) && entry.metadata.spina_paper_id === paperId &&
          (!sourceKind || entry.metadata.spina_kind === sourceKind)) documents.set(entry.id, entry);
    }
    if (!data.length || page * pageSize >= total) break;
  }
  return [...documents.values()];
}

async function bindSearchSources(root: string, documents: Static<typeof knowledgeSchema>[], signal?: AbortSignal) {
  return new Map(await Promise.all(documents.map(async entry => {
    if (!Check(metadataSchema, entry.metadata)) return [entry.id, undefined] as const;
    const metadata = entry.metadata;
    const file = await resolvePaperFile(root, metadata.spina_path).then(file => sourceVersion(root, file.path, signal)).catch(() => undefined);
    signal?.throwIfAborted();
    if (!file || file.path !== metadata.spina_path || file.sha256 !== metadata.spina_sha256) return [entry.id, undefined] as const;
    return [entry.id, { paper_id: metadata.spina_paper_id, doi: metadata.spina_doi, title: metadata.spina_title,
      kind: metadata.spina_kind, path: file.path, sha256: metadata.spina_sha256 }] as const;
  })));
}

export async function searchLiterature(root: string, input: Static<typeof LiteratureQuerySchema>, config: WeKnoraConfig, signal?: AbortSignal) {
  if (!Check(LiteratureQuerySchema, input) || !input.query.trim()) throw new Error('请提供有效的全文检索问题');
  if (input.source_kind && !input.paper_id) throw new Error('限定正文或 SI 时请同时指定 paper_id');
  const limit = input.limit ?? 8;
  const queryText = input.query.trim();
  let sources: Awaited<ReturnType<typeof bindSearchSources>> | undefined;
  let scope;
  let search = { path: '/knowledge-search', body: JSON.stringify({ query: queryText, knowledge_base_ids: [config.kbId], match_count: limit }) };
  if (input.paper_id) {
    const indexed = await indexedPaperSources(config, input.paper_id, input.source_kind, signal);
    sources = await bindSearchSources(root, indexed, signal);
    const knowledgeIds = [...sources].filter(([, source]) => source !== undefined).map(([id]) => id);
    scope = { paper_id: input.paper_id, ...(input.source_kind ? { source_kind: input.source_kind } : {}),
      indexed_sources: indexed.length, available_sources: knowledgeIds.length };
    if (!knowledgeIds.length) return { evidence_scope: 'retrieved_passages' as const, scope, hits: [], unbound_hits: 0 };
    // The KB route authorizes document filters for a KB-restricted API key.
    search = { path: `/knowledge-bases/${config.kbId}/hybrid-search`,
      body: JSON.stringify({ query_text: queryText, knowledge_ids: knowledgeIds, match_count: limit }) };
  }
  const { data } = await request(config, search.path, { body: search.body, signal });
  if (!Check(Type.Array(hitSchema), data)) throw new Error('WeKnora 返回的命中结构无效');
  const candidates = data.slice(0, limit);
  if (!candidates.length) return { evidence_scope: 'retrieved_passages' as const, ...(scope ? { scope } : {}), hits: [], unbound_hits: 0 };
  if (!sources) {
    const ids = new Set(candidates.map(hit => hit.knowledge_id));
    const query = new URLSearchParams([...ids].map(id => ['ids', id]));
    const { data: entries } = await request(config, `/knowledge/batch?${query}`, { signal });
    if (!Array.isArray(entries)) throw new Error('WeKnora 返回的来源列表结构无效');
    const documents = entries.filter(entry => Check(knowledgeSchema, entry) && entry.knowledge_base_id === config.kbId && ids.has(entry.id));
    sources = await bindSearchSources(root, documents, signal);
  }
  const hits = candidates.flatMap(hit => {
    const source = sources.get(hit.knowledge_id);
    if (!source) return [];
    const pages = [...new Set((hit.source_locators ?? []).filter(locator => Check(pdfLocatorSchema, locator)).map(locator => locator.page))].sort((a, b) => a - b);
    return [{ source, pages, passage: hit.content.slice(0, 6000), chunk_id: hit.id, score: hit.score }];
  });
  return { evidence_scope: 'retrieved_passages' as const, ...(scope ? { scope } : {}), hits, unbound_hits: candidates.length - hits.length };
}
