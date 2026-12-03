import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { Check } from 'typebox/value';
import { loadBoundKnowledgePages } from './knowledge-pages.ts';
import { checkKnowledgeQuote, QuoteCheckSchema } from './knowledge-quote.ts';
import { auditKnowledgeAnswer } from './knowledge-answer.ts';
import { ExperimentStore } from './distillation/store.ts';
import { selectLiteratureBackend } from './literature/backend.ts';
import { syncLiteratureCorpus } from './literature/corpus.ts';
import { indexLocalLiterature, localLiteratureStatus, searchLocalLiterature, verifyLocalLiterature } from './literature/local-index.ts';
import { indexLiterature, literatureStatus, searchLiterature } from './literature/weknora.ts';
import { loadKnowledgeCorpus, presentKnowledgeHits, searchKnowledge } from './knowledge-discovery.ts';
import { planKnowledgeQuestion, presentPlanEvidence, searchKnowledgePlan } from './knowledge-plan.ts';

const usage = `SpinA 全文索引

  npm run literature -- audit-answer --packet <检索结果.json> --answer <答文.txt> [--question <原问题>]

  npm run literature -- check-quote --pages <页快照.jsonl> --database <知识库.sqlite> --paper <论文号> --source-id <来源号> --page <物理页> --quote <原文> [--value <数值和单位> ...] [--pair "样品=数值 单位" ...]

  npm run literature -- discover <知识问题> [--database <知识库.sqlite>] [--pages <原页快照.jsonl>]
       [--mode lexical|focused|diverse|scoped|flat] [--limit 6] [--paper <已找到的论文>] [--source body|si] [--verified-only]
       [--target <材料/路线> ... --need <要核查的事实> ...]

  npm run literature -- index <来源清单.json|.jsonl> [--backend local|weknora]
  npm run literature -- index --paper <paper_id> [--database <知识库.sqlite>] [--source body|si]
  npm run literature -- search <查询> [--paper <paper_id>] [--source body|si] [--limit 8]
  npm run literature -- status [文档 ID] [--paper <paper_id>] [--verify]
  npm run literature -- sync [--database <库.sqlite>] [--limit 20] [--after 上批末尾ID] [--plan] [--verified-only]

status --verify 逐个核对本地原件的 SHA-256，列出已变化和不可读的副本。无匹配文档或有文档失去全部有效副本时退出码为 1。
本地索引可用 --index-path 指定，默认 data/literature/local-pages.sqlite。`;
const root = fileURLToPath(new URL('../', import.meta.url));

async function paperManifest(id, file, kind) {
  const db = file ? await ExperimentStore.openReadOnly(resolve(root, file)) : await ExperimentStore.openExisting(root);
  if (!db) throw new Error('工作库不存在，可用 --database data/demo/spina.sqlite 选择只读演示库。');
  try {
    const record = db.getPaper(id);
    if (!record) throw new Error(`知识库中没有论文：${id}`);
    const sources = record.sources.filter(s => !kind || s.kind === kind).map(({ path, kind }) => ({ path, kind }));
    if (!sources.length) throw new Error('所选论文与来源类型没有已记录的原件。');
    return { input: { ...record.paper, sources }, digests: new Map(record.sources.filter(s => s.sha256).map(s => [s.path,s.sha256])) };
  } finally { db.close(); }
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === '--help' || args.includes('--help')) { console.log(usage); return; }
  if (command === 'audit-answer') {
    const {values}=parseArgs({args,options:{packet:{type:'string'},answer:{type:'string'},question:{type:'string'}}});
    if (!values.packet || !values.answer) throw Error('请提供 --packet 与 --answer 文件');
    const [source,text]=await Promise.all([readFile(resolve(root,values.packet),'utf8'),readFile(resolve(root,values.answer),'utf8')]);
    const data=JSON.parse(source.replace(/^\uFEFF/,''));
    const hits=Array.isArray(data) ? data : data.hits;
    if (!Array.isArray(hits)) throw Error('片段文件应为数组或包含 hits 数组的检索输出');
    console.log(JSON.stringify(auditKnowledgeAnswer(values.question ?? data.query ?? '',text,hits),null,2));
    return;
  }
  if (command === 'check-quote') {
    const {values} = parseArgs({args,options:{pages:{type:'string'},database:{type:'string'},paper:{type:'string'},
      'source-id':{type:'string'},page:{type:'string'},quote:{type:'string'},value:{type:'string',multiple:true},pair:{type:'string',multiple:true}}});
    const file = values.pages || process.env.SPINA_KNOWLEDGE_PAGES;
    const assignments = (values.pair ?? []).map(p=>{
      const split=p.lastIndexOf('=');
      if (split<1 || !p.slice(split+1).trim()) throw Error('--pair 格式为 样品=数值 单位');
      return {label:p.slice(0,split).trim(),quantity:p.slice(split+1).trim()};
    });
    const input = {paper_id:values.paper,source_id:values['source-id'],page:Number(values.page),quote:values.quote,quantities:values.value ?? [],assignments};
    if (!file || !Check(QuoteCheckSchema,input)) throw Error('请指定原页快照、论文编号、来源编号、正整数页码及至少8字符的连续原文');
    const snapshot = await loadBoundKnowledgePages(resolve(root,file),resolve(root,values.database ?? 'data/distillation/spina.sqlite'));
    const result = checkKnowledgeQuote(snapshot,input);
    console.log(JSON.stringify(result,null,2));
    if (result.status !== 'quote_located' || result.quantities.some(q => q.status !== 'number_and_unit_present') ||
      result.assignments.some(a => a.status !== 'explicit_local_pair')) process.exitCode=1;
    return;
  }
  if (command === 'discover') {
    const { values, positionals } = parseArgs({args,allowPositionals:true,options:{
      database:{type:'string'},pages:{type:'string'},mode:{type:'string'},limit:{type:'string'},
      paper:{type:'string'},source:{type:'string'},'verified-only':{type:'boolean'},
      target:{type:'string',multiple:true},need:{type:'string',multiple:true},
    }});
    if (values.source && !['si','body'].includes(values.source)) throw new Error('--source 只接受 body 或 si');
    const pages = values.pages ?? process.env.SPINA_KNOWLEDGE_PAGES;
    const corpus = await loadKnowledgeCorpus(resolve(root,values.database ?? 'data/distillation/spina.sqlite'),
      {includeUncertain:!values['verified-only'],pagesPath:pages ? resolve(root,pages) : undefined});
    const query = positionals.join(' ');
    const limit = values.limit === undefined ? undefined : Number(values.limit);
    if (values.target || values.need || values.mode === 'scoped' || values.mode === 'flat') {
      if (values.mode && !['scoped','flat'].includes(values.mode)) throw new Error('--target 适用于 scoped 或 flat 模式');
      const needs = values.need ?? [], subjects = values.target ?? [];
      if (needs.length && (!subjects.length || (needs.length !== 1 && needs.length !== subjects.length))) {
        throw new Error('--need 应为多个 --target 共用一项，或与各 --target 一一对应');
      }
      const plan = subjects.length ? {query,targets:subjects.map((subject,i)=>({subject,evidence:needs[i] ?? needs[0] ?? query}))} : planKnowledgeQuestion(query);
      const result = searchKnowledgePlan(corpus,plan,{strategy:values.mode,limit,paper_id:values.paper,source_kind:values.source});
      console.log(JSON.stringify({...result,hits:presentPlanEvidence(result.hits)},null,2));
      return;
    }
    const result = searchKnowledge(corpus,query,{mode:values.mode,limit,paper_id:values.paper,source_kind:values.source});
    console.log(JSON.stringify({...result,hits:presentKnowledgeHits(result.hits)}, null, 2));
    return;
  }
  if (!['index', 'status', 'search', 'sync'].includes(command)) throw new Error(usage);
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    backend: { type: 'string' }, paper: { type: 'string' }, database: { type: 'string' }, source: { type: 'string' },
    limit: { type: 'string' }, 'index-path': { type: 'string' },
    after: { type: 'string' }, plan: { type: 'boolean' }, 'verified-only': { type: 'boolean' }, verify: { type: 'boolean' },
  } });
  if (values.verify && command !== 'status') throw new Error('--verify 只适用于本地 status 命令');
  const requireLocal = command === 'sync' || values.verify;
  if (requireLocal && values.backend && values.backend !== 'local') throw new Error('sync 和 status --verify 使用本地页索引');
  if (command !== 'sync' && (values.after !== undefined || values.plan || values['verified-only'])) throw new Error('该选项仅供 sync 使用');
  const selected = selectLiteratureBackend(requireLocal ? 'local' : values.backend, command === 'index' ? 'index' : 'search');
  const local = selected.name === 'local';
  const options = { indexPath: values['index-path'] };
  if (!local && options.indexPath) throw new Error('--index-path 只适用于本地索引。');
  if (values.source && !['body', 'si'].includes(values.source)) throw new Error('--source 只接受 body 或 si。');
  if (values.database && command !== 'sync' && !(command === 'index' && values.paper)) throw new Error('--database 用于 sync 或 index --paper');
  if (values.limit !== undefined && !['search','sync'].includes(command)) throw new Error('--limit 用于 search 或 sync');
  let result;
  if (command === 'sync') {
    if (positionals.length || values.paper) throw new Error(usage);
    const store = values.database ? await ExperimentStore.openReadOnly(resolve(root,values.database)) : await ExperimentStore.openExisting(root);
    if (!store) throw new Error('工作库不存在，可用 --database data/demo/spina.sqlite');
    try {
      result = await syncLiteratureCorpus(root, store, { ...options, after: values.after, plan: values.plan, source: values.source,
        verifiedOnly: values['verified-only'], limit: values.limit === undefined ? undefined : Number(values.limit) });
      if (result.warnings.length || (!values.plan && !result.batch_coverage_complete)) process.exitCode = 1;
    } finally { store.close(); }
  } else if (command === 'search') {
    const query = { query: positionals.join(' '), ...(values.paper && { paper_id: values.paper }),
      ...(values.source && { source_kind: values.source }), ...(values.limit !== undefined && { limit: Number(values.limit) }) };
    result = local ? await searchLocalLiterature(root, query, options) : await searchLiterature(root, query, selected.config);
  } else if (command === 'status') {
    if (positionals.length > 1 || values.source || (!local && (positionals.length !== 1 || values.paper))) throw new Error(usage);
    const filter = { paper_id: values.paper, knowledge_id: positionals[0] };
    if (values.verify) {
      result = await verifyLocalLiterature(root, filter, options);
      if (!result.sources || result.verification.unavailable_sources) process.exitCode = 1;
    } else result = local ? await localLiteratureStatus(root, filter, options) : await literatureStatus(positionals[0], selected.config);
  } else {
    const index = (input, digests) => local ? indexLocalLiterature(root, input, { ...options, expectedDigests: digests })
      : indexLiterature(root, input, selected.config, undefined, digests);
    if (values.paper) {
      if (positionals.length) throw new Error('index 使用来源清单或 --paper 中的一种。');
      const { input, digests } = await paperManifest(values.paper, values.database, values.source);
      result = await index(input, digests);
    } else {
      if (positionals.length !== 1 || values.source) throw new Error(usage);
      const manifest = (await readFile(positionals[0], 'utf8')).replace(/^\uFEFF/, '');
      if (positionals[0].toLowerCase().endsWith('.jsonl')) {
        result = [];
        for (const [i, line] of manifest.split(/\r?\n/).entries()) {
          if (!line.trim()) continue;
          try {
            const input = JSON.parse(line);
            result.push({ line: i + 1, paper_id: input?.paper_id, documents: await index(input) });
          } catch (e) {
            result.push({ line: i + 1, error: e instanceof SyntaxError ? '来源清单 JSON 无效' : String(e.message ?? e) });
            process.exitCode = 1;
          }
        }
      } else result = await index(JSON.parse(manifest));
    }
  }
  console.log(JSON.stringify(result, null, 2));
}

main().catch(e => { console.error(e instanceof Error ? e.message : String(e)); process.exitCode = 1; });
