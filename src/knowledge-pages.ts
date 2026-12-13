import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { Type } from 'typebox';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { checkKnowledgeQuote, QuoteCheckSchema } from './knowledge-quote.ts';

export interface KnowledgePage {
  paper_id: string; source_id: string; page: number; source_kind: 'body' | 'si';
  path: string; sha256: string; title: string; doi: string; text: string;
}
export interface KnowledgePages {
  database_sha256: string; pages: KnowledgePage[];
  bySource: Map<string, Map<number, KnowledgePage>>;
}
const sourceKey = (paper: string, source: string) => JSON.stringify([paper,source]);

export async function loadKnowledgePages(file: string): Promise<KnowledgePages> {
  const [header, ...lines] = (await readFile(file, 'utf8')).trimEnd().split('\n');
  const meta = JSON.parse(header);
  if (meta.format !== 'spina-knowledge-pages-v1' || !/^[a-f0-9]{64}$/.test(meta.database_sha256)) {
    throw new Error('原页快照头无效，请用 knowledge-source-pages.py 从当前知识库生成。');
  }
  const pages: KnowledgePage[] = [];
  const bySource: KnowledgePages['bySource'] = new Map();
  for (const line of lines) {
    const row: KnowledgePage = JSON.parse(line);
    if (!row.paper_id || !row.source_id || !Number.isSafeInteger(row.page) || row.page < 1 ||
        typeof row.text !== 'string' || !row.text.trim() || !['si','body'].includes(row.source_kind) ||
        !/^[a-f0-9]{64}$/.test(row.sha256)) throw new Error('原页快照含无效页记录');
    const key = sourceKey(row.paper_id, row.source_id);
    let source = bySource.get(key);
    if (!source) { source = new Map(); bySource.set(key, source); }
    if (source.has(row.page)) throw new Error(`页记录重复：${row.paper_id} ${row.source_id} p${row.page}`);
    source.set(row.page, row);
    pages.push(row);
  }
  return { database_sha256: meta.database_sha256, pages, bySource };
}

type PageRequest = { paper_id: string; source_id: string; page: number; query?: string; offset?: number };

function passageStart(text: string, query: string, width: number) {
  const words = (value: string) => [...value.matchAll(/[\p{L}\p{N}]+/gu)]
    .map(match => ({term: match[0].normalize('NFKC').toLowerCase(),offset:match.index,end:match.index+match[0].length}));
  const requested = words(query);
  const tokens = words(text);
  const phrase = (entries: typeof tokens, index: number, size: number) =>
    entries.slice(index,index+size).map(entry=>entry.term).join(' ');
  const targets = new Map<string, number>();
  for (let size=1; size<=3; size++) {
    for (let i=0; i+size<=requested.length; i++) {
      const key = phrase(requested,i,size);
      if (size>1 || key.length>1) targets.set(key,size);
    }
  }
  const occurrences = new Map<string, number>();
  const matches: {key:string;offset:number;end:number}[] = [];
  for (let i=0; i<tokens.length; i++) {
    for (let size=1; size<=3 && i+size<=tokens.length; size++) {
      const key=phrase(tokens,i,size);
      if (!targets.has(key)) continue;
      occurrences.set(key,(occurrences.get(key) ?? 0)+1);
      matches.push({key,offset:tokens[i].offset,end:tokens[i+size-1].end});
    }
  }
  const weights = new Map([...occurrences].map(([key,count])=>[key,targets.get(key)! ** 2 / Math.sqrt(count)]));
  const end = text.length-width;
  const starts = new Set([0,end, ...matches.map(match=>Math.min(end,Math.max(0,match.offset-Math.floor(width/2))))]);
  let bestStart=0, bestScore=-1;
  for (const start of starts) {
    const covered = new Set(matches.filter(m=>m.offset>=start && m.end<=start+width).map(m=>m.key));
    const score = [...covered].reduce((sum,key)=>sum+weights.get(key)!,0);
    if (score>bestScore) { bestScore=score; bestStart=start; }
  }
  return bestStart;
}

export function readKnowledgePage(snapshot: KnowledgePages, request: PageRequest) {
  const { paper_id, source_id, page } = request;
  const row = snapshot.bySource.get(sourceKey(paper_id, source_id))?.get(page);
  if (!row) throw new Error('该文件的这一页没有进入原页文字快照，请核实文件编号、物理页码或文字层。');
  const width = 1400, text = row.text;
  let start = request.offset ?? 0;
  if (!Number.isSafeInteger(start) || start < 0 || start >= text.length) throw new Error('offset 超出该页的文字范围');
  if (request.offset === undefined && request.query && text.length > width) start=passageStart(text,request.query,width);
  const end = Math.min(text.length, start + width);
  return { paper_id, source_id, page, source_kind: row.source_kind, path: row.path, sha256: row.sha256,
    text: text.slice(start, end), text_offset: start, next_offset: end < text.length ? end : null,
    scope: 'PDF 物理页文字层，表格阅读顺序可能不同于版面；页内内容的样品归属需按原句判断。' };
}

export async function loadBoundKnowledgePages(file: string, database: string) {
  const [snapshot,bytes] = await Promise.all([loadKnowledgePages(file),readFile(database)]);
  if (createHash('sha256').update(bytes).digest('hex') !== snapshot.database_sha256) throw new Error('原页快照与当前知识库版本不符');
  return snapshot;
}

export function registerKnowledgePageTool(pi: Pick<ExtensionAPI,'registerTool'>, file: string, database: string) {
  let cached: { stamp: string; snapshot: Promise<KnowledgePages> } | undefined;
  async function snapshot(cwd: string) {
    const path = resolve(cwd,file), db = resolve(cwd,database);
    const [a,b] = await Promise.all([stat(path),stat(db)]);
    const stamp = JSON.stringify([path,a.size,a.mtimeMs,db,b.size,b.mtimeMs]);
    if (cached?.stamp !== stamp) cached = { stamp, snapshot:loadBoundKnowledgePages(path,db) };
    const current = cached;
    try { return await current.snapshot; }
    catch (err) { if (cached === current) cached = undefined; throw err; }
  }
  pi.registerTool({
    name: 'read_knowledge_page', label: '回查候选论文原页',
    description: '用检索所得的 paper_id、source_id 和物理页码读取 PDF 文字层。可查同一来源的邻页，用原文关键词定位或按 next_offset 续读。',
    annotations: { readOnlyHint: true, openWorldHint: false },
    parameters: Type.Object({ paper_id: Type.String({ minLength: 1 }), source_id: Type.String({ minLength: 1 }),
      page: Type.Integer({ minimum: 1 }), query: Type.Optional(Type.String({ maxLength: 500 })),
      offset: Type.Optional(Type.Integer({ minimum: 0 })) }, { additionalProperties: false }),
    execute: async (_id, input, signal, _update, ctx) => {
      signal?.throwIfAborted();
      const result = readKnowledgePage(await snapshot(ctx.cwd), input);
      return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result };
    },
  });
  pi.registerTool({
    name:'check_knowledge_quote',label:'定位引文并核对数值单位',
    annotations:{readOnlyHint:true, openWorldHint:false},
    description:'在指定论文、来源和物理页内定位连续原文。quantities 核对简单数值及单位；assignments 核对紧邻的样品标签与数值。显式配对同量纲时报告数值升序。范围、速率、样品身份与实验可比性需核实。',
    parameters:QuoteCheckSchema,
    execute:async (_id,input,signal,_update,ctx) => {
      signal?.throwIfAborted();
      const result = checkKnowledgeQuote(await snapshot(ctx.cwd),input);
      return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result };
    },
  });
}
