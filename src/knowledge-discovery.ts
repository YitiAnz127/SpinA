import { ExperimentStore, type PublishedRecord, type RecordReference } from './distillation/store.ts';
import type { Fact } from './distillation/schema.ts';
import { preparationFields } from './distillation/evidence.ts';
import { literatureWords, literatureConcepts } from './literature/local-index.ts';
import { materialSynonyms } from './distillation/synonyms.ts';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { loadKnowledgePages } from './knowledge-pages.ts';

type Mode = 'lexical' | 'focused' | 'diverse';
type Field = { field_path: string; value: Fact['value']; raw: Fact['raw']; unit: Fact['unit']; status: Fact['status']; note: string; quote_index: number };
type Hit = {
  paper_id: string; doi: string; title: string; version: RecordReference['version']; record_ref: RecordReference;
  sample_id: string; sample: string; source_id: string; source_kind: 'body' | 'si'; source_path: string; page: number;
  part: string; locations: string[]; quote: string; quotes: string[]; fields: Field[]; score: number;
  page_text_offset?: number;
};
type Document = { hit: Hit; words: Map<string, number>; length: number; study: string; contextual: Set<string>; local: Set<string>; sampleIdentity?: Set<string>; bibliography?: boolean };
export { terms as knowledgeTerms, concepts as knowledgeConcepts };
export type { Hit as KnowledgeHit };
export type KnowledgeCorpus = {
  documents: Document[]; df: Map<string, number>; meanLength: number; papers: number; indexedSamples: number; pdfPassages: number; warnings: string[];
};

export const knowledgeStudyKey = (paper: {doi?: string | null; paper_id: string}) =>
  (paper.doi ?? '').trim().toLowerCase().replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/u,'') || paper.paper_id.toLowerCase();

const extraConcepts = [
  ['duration', 'time', 'hours', '时长', '多久', '保温时间', '持续时间', '几小时'],
  ['temperature','温度','几度','多少度'], ['atmosphere','气氛','气体','气流'],
  ['concentration', 'molarity', '浓度'], ['ratio','proportion','比例','配比'],
  ['proteic sol-gel','protein-assisted sol-gel','gelatin-assisted sol-gel','蛋白溶胶凝胶','蛋白凝胶','明胶辅助溶胶凝胶'],
  ['heating rate','ramp rate','升温速率','升温速度'], ['flow rate','流量','流速'],
  ['solvothermal','溶剂热'], ['thermal decomposition','pyrolysis','热分解','热解'],
  ['spray pyrolysis','喷雾热解'], ['electrodeposition','electrodeposited','电沉积','电化学沉积'],
  ['solid state','solid-state','固相','固相法'], ['sol-gel','溶胶凝胶','溶胶-凝胶'],
  ['autoclave','reaction vessel','高压釜','反应釜'], ['water bath','水浴'],
  ['carbonization','carbonisation','carbonized','碳化','炭化'], ['oxidation','氧化处理'],
  ['reduction','reduced under','还原处理','还原气氛'], ['nitrate','nitrates','硝酸盐'],
  ['acetate','醋酸盐','乙酸盐'], ['chloride','氯化物'], ['sulfate','sulphate','硫酸盐'],
  ['hydroxide','氢氧化物'], ['carbonate','碳酸盐'], ['ammonium fluoride','nh4f','氟化铵'],
  ['fuel','燃料'], ['glycine','甘氨酸'], ['solvent','溶剂'], ['template','模板'],
  ['nickel foam','ni foam','泡沫镍','镍泡沫'], ['carbon cloth','碳布'], ['carbon paper','碳纸'],
  ['substrate','基底','基材'], ['binder free','binder-free','自支撑','无粘结剂','无黏结剂'],
  ['nanowire','nanowires','纳米线'], ['nanorod','nanorods','纳米棒'], ['nanosheet','nanosheets','纳米片'],
  ['nanoparticle','nanoparticles','纳米颗粒','纳米粒子'], ['nanofiber','nanofibers','纳米纤维'],
  ['mesoporous','介孔'], ['porous','多孔'], ['hollow','空心','中空'], ['powder','粉体','粉末'],
  ['ferrite','ferrites','铁氧体'], ['cobaltite','cobaltates','钴酸盐'], ['manganite','锰酸盐'],
  ['nickel','ni','镍'], ['cobalt','co','钴'], ['zinc','zn','锌'], ['iron','fe','铁'],
  ['manganese','mn','锰'], ['copper','cu','铜'], ['chromium','cr','铬'], ['magnesium','mg','镁'],
  ['lithium','li','锂'], ['aluminium','aluminum','al','铝'], ['titanium','ti','钛'],
  ['hydrogen','氢气','h2'], ['oxygen','氧气','o2'], ['nitrogen','氮气','n2'], ['argon','氩气','ar'],
  ['argon','氩气','氩氛围'], ['vacuum','真空'], ['ph','酸碱度'], ['overnight','过夜'],
  ['xrd','x ray diffraction','x-ray diffraction','x射线衍射','物相'], ['xps','光电子能谱'],
  ['faradaic efficiency','法拉第效率'], ['water splitting','电解水','水分解'],
  ['oxygen vacancies','oxygen vacancy','氧空位'], ['cation distribution','cation inversion','阳离子分布','反位'],
  ['tetrahedral','四面体'], ['octahedral','八面体'], ['lattice oxygen','晶格氧'], ['valence','oxidation state','价态'],
  ['particle size','grain size','粒径','晶粒尺寸'], ['surface area','比表面积'], ['porosity','孔隙率'],
  ['mass transport','mass transfer','传质'], ['charge transfer','电荷转移'], ['resistance','电阻'],
  ['conductivity','导电性','电导率'], ['activation energy','活化能'], ['magnetization','磁化强度'],
  ['photoelectrochemical','光电化学'], ['photocurrent','光电流'], ['band gap','bandgap','bandgaps','带隙'],
  ['electrospinning','静电纺丝','电纺'], ['ultrasonication','超声波'], ['carbon nanotubes','碳纳米管'],
  ['dopant','doped','doping','掺杂'], ['substitution','substituted','取代'], ['nanoflowers','纳米花'],
  ['photocatalytic','photocatalysis','光催化'], ['stability','durability','稳定性','耐久性'],
  ['photocathode','photocathodes','光阴极'], ['photoanode','photoanodes','光阳极'],
  ['thin film','thin films','film','films','薄膜'], ['underlayer','underlayers','底层','底部缓冲层'],
  ['carbon nanofiber','carbon nanofibers','carbon nanofibre','carbon nanofibres','CNF','碳纳米纤维','碳纤维'],
  ['stabilization','stabilisation','stabilized','稳定化'], ['electrospinning','electrospun','电纺丝'],
  ['silica','silicon dioxide','SiO2','二氧化硅'], ['hard template','hard templating','硬模板'],
  ...['glucose','sucrose','polyvinylpyrrolidone','acetylene black','sodium dodecyl sulfate','nafion'].map(materialSynonyms),
];
// A group contributes only once regardless of how many near-synonyms a passage contains.
const escaped = (text: string) => text.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&').replace(/[- ]+/g, '[\\s_-]+');
const patternFor = (alias: string) => /\p{Script=Han}/u.test(alias) ? escaped(alias) : '(?<![a-z0-9])' + escaped(alias) + '(?![a-z0-9])';
const groups = new Map<string, Set<string>>();
for (const [label, ...aliases] of [...literatureConcepts, ...extraConcepts]) {
  const words = groups.get(label) ?? new Set<string>();
  for (const alias of [label, ...aliases]) words.add(alias);
  groups.set(label, words);
}
const patterns = [...groups].map(([label, aliases]) => [label, new RegExp([...aliases].map(patternFor).join('|'), 'iu')] as const);
const stop = new Set('的 了 是 普通 样品 论文 文献 能否 能 相关 哪些 什么 怎么 如何 是否 有 对 在 从 为 以 和 及 中 两种 一种 分别 给出 方法 材料 制备 比较 提供 记录 说明 根据 哪个 哪 有何 查找 找到 研究 证据 中的 这 了 a an in of to and was were for as at is are that with by from the or be how which show two compare paper papers study studies prepared preparation sample samples'.split(' '));
function terms(value: string): string[] {
  return literatureWords(value).filter(word => !stop.has(word));
}
function concepts(value: string) {
  let normalized = value.normalize('NFKC').replaceAll('_',' ');
  // Split compact formulae only for discovery. These symbol tokens never define
  // the stoichiometry or the identity of a target phase.
  const formulae = normalized.match(/(?<![a-zA-Z])(?:[A-Z][a-z]?\d*(?:\.\d+)?){2,12}(?![a-zA-Z])/g) ?? [];
  for (const formula of formulae) if (/\d|[a-z]O$/.test(formula)) normalized += ' ' + (formula.match(/[A-Z][a-z]?/g) ?? []).join(' ');
  const features = new Set(patterns.filter(([, pattern]) => pattern.test(normalized)).map(([label]) => label));
  if (features.has('ferrite')) features.add('iron');
  return features;
}

// Document frequencies for translated concepts must count aliases and chemical
// formulae as well as literal English words. The corpus is immutable after loading.
const conceptCounts = new WeakMap<KnowledgeCorpus, Map<string,number>>();
export function knowledgeConceptCounts(corpus: KnowledgeCorpus) {
  let counts = conceptCounts.get(corpus);
  if (counts) return counts;
  counts = new Map<string,number>();
  for (const doc of corpus.documents) {
    for (const term of doc.contextual) counts.set(term,(counts.get(term) ?? 0)+1);
    for (const term of doc.local) {
      if (!doc.contextual.has(term)) counts.set(term,(counts.get(term) ?? 0)+1);
    }
  }
  conceptCounts.set(corpus,counts);
  return counts;
}
export function knowledgeFieldPart(sampleId: string, field: ReturnType<typeof preparationFields>[number]) {
  const context = field.context;
  if (typeof context?.step_id === 'string') return 'steps.' + context.step_id;
  if (typeof context?.material_id === 'string') return 'materials.' + context.material_id;
  if (typeof context?.phase_id === 'string') return 'phases.' + context.phase_id;
  // Variables and sample IDs may contain periods. Do not reinterpret an ID as a path expression.
  return field.field_path.slice(`samples.${sampleId}.`.length);
}

function indexRecords(rows: {record: PublishedRecord; version: RecordReference['version']}[], warnings: string[]): KnowledgeCorpus {
  const documents: Document[] = [], df = new Map<string, number>(), papers = new Set<string>();
  let totalLength = 0, indexedSamples = 0;
  for (const {record, version} of rows) {
    const {paper_id, title, doi} = record.paper;
    const ref = {paper_id, version, revision: record.revision, verified_at: record.verified_at};
    const sources = new Map(record.sources.map(source => [source.id, source]));
    for (const sample of record.draft.samples) {
      const grouped = new Map<string, Hit>();
      for (const field of preparationFields(sample)) {
        const {field_path, fact} = field;
        for (const e of fact.evidence) {
          const source = sources.get(e.source_id);
          if (!source || !Number.isInteger(e.page) || e.page < 1 || e.page > source.page_count || !e.quote?.trim()) continue;
          const part = knowledgeFieldPart(sample.local_id,field), key = JSON.stringify([part,source.id,e.page]);
          let hit = grouped.get(key);
          if (!hit) {
            hit = {paper_id, title, doi, version, record_ref:ref, sample_id:sample.local_id, sample:sample.name,
              source_id:source.id, source_kind:source.kind, source_path:source.path, page:e.page, part,
              locations:[], quote:e.quote, quotes:[], fields:[], score:0};
            grouped.set(key, hit);
          }
          if (e.location && !hit.locations.includes(e.location)) hit.locations.push(e.location);
          let at = hit.quotes.indexOf(e.quote);
          if (at < 0) { at = hit.quotes.length; hit.quotes.push(e.quote); }
          if (!hit.fields.some(f => f.field_path === field_path && f.quote_index === at)) {
            hit.fields.push({field_path, value:fact.value, raw:fact.raw, unit:fact.unit, status:fact.status, note:fact.note, quote_index:at});
          }
        }
      }
      if (!grouped.size) continue;
      indexedSamples++;
      papers.add(paper_id);
      const formulas = sample.phases.filter(p => p.role === 'target_spinel').map(p => [p.formula.raw, p.metal_elements?.value].flat().join(' ')).join(' ');
      const identity = [sample.name, (sample.aliases ?? []).join(' '), formulas].join(' ');
      const sampleIdentity = new Set([...terms(identity), ...concepts(identity)]);
      const context = [title, identity, sample.method.raw].join(' ');
      const contextual = concepts(context), contextTokens = terms(context);
      for (const hit of grouped.values()) {
        const body = hit.quotes.join(' ') + ' ' + hit.fields.map(f => [f.field_path.slice(`samples.${sample.local_id}.`.length).replaceAll('.',' '), f.raw, f.unit].join(' ')).join(' ');
        const words = new Map<string,number>();
        const tokens = [...contextTokens, ...terms(body)];
        for (const word of tokens) words.set(word,(words.get(word) ?? 0)+1);
        for (const word of words.keys()) df.set(word,(df.get(word) ?? 0)+1);
        totalLength += tokens.length;
        documents.push({hit, words, length:tokens.length, local:concepts(body), contextual,sampleIdentity,
          study:knowledgeStudyKey(hit)});
      }
    }
  }
  return {documents, df, meanLength:totalLength / Math.max(1,documents.length), papers:papers.size, indexedSamples, pdfPassages:0, warnings};
}

function* windows(text: string) {
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + 760, text.length);
    if (end < text.length) {
      const tail = text.slice(start + 440, end);
      const boundaries = [...tail.matchAll(/[.!?。！？]\s+|\r?\n\s*\r?\n/g)];
      const last = boundaries.at(-1);
      const space = tail.search(/\s+\S*$/u);
      if (last) end = start + 440 + last.index! + last[0].length;
      else if (space >= 0) end = start + 440 + space;
    }
    const raw = text.slice(start, end), quote = raw.trim();
    const offset = start + raw.length - raw.trimStart().length;
    if (quote) yield {quote, start:offset, end:offset + quote.length};
    if (end === text.length) break;
    let next = end - 100;
    while (next < end && !/\s/u.test(text[next])) next++;
    start = next;
  }
}

export async function loadKnowledgeCorpus(databasePath: string, options: {paperIds?: readonly string[]; includeUncertain?: boolean; pagesPath?: string} = {}) {
  const store = await ExperimentStore.openReadOnly(databasePath);
  try {
    const {records,warnings} = store.readPublishedVersions(options.includeUncertain ?? true);
    const ids = options.paperIds && new Set(options.paperIds);
    const rows = records.filter(({record}) => !ids || ids.has(record.paper.paper_id));
    const corpus = indexRecords(rows, warnings.filter(w => !ids || ids.has(w.paper_id)).map(w => w.paper_id + ': ' + w.message));
    const pagesPath = options.pagesPath ?? process.env.SPINA_KNOWLEDGE_PAGES;
    if (!pagesPath) return corpus;
    const bundle = await loadKnowledgePages(pagesPath);
    const hash = createHash('sha256');
    for await (const block of createReadStream(databasePath)) hash.update(block);
    if (bundle.database_sha256 !== hash.digest('hex')) throw new Error('原页索引与知识库文件版本不匹配，请按当前库重新建立页索引');
    const sources = new Map<string, typeof rows[number]>();
    for (const row of rows) for (const s of row.record.sources) {
      const key = JSON.stringify([row.record.paper.paper_id, s.id, s.path]);
      if (!sources.has(key)) sources.set(key,row);
    }
    let length = corpus.meanLength * corpus.documents.length;
    const papers = new Set(corpus.documents.map(doc => doc.hit.paper_id));
    for (const p of bundle.pages) {
      const row = sources.get(JSON.stringify([p.paper_id,p.source_id,p.path]));
      if (!row) continue;
      const {record, version} = row, {paper_id,title,doi} = record.paper;
      const source = record.sources.find(s => s.id === p.source_id && s.path === p.path)!;
      if (source.kind !== p.source_kind || !Number.isInteger(p.page) || p.page < 1 || p.page > source.page_count || (source.sha256 && source.sha256 !== p.sha256)) continue;
      const contextual = concepts(title), background = terms(title);
      for (const {quote,start,end} of windows(p.text)) {
        const words = new Map<string,number>(), tokens = [...background,...terms(quote)];
        for (const word of tokens) words.set(word,(words.get(word) ?? 0)+1);
        for (const word of words.keys()) corpus.df.set(word,(corpus.df.get(word) ?? 0)+1);
        const hit: Hit = {paper_id,title,doi,version,record_ref:{paper_id,version,revision:record.revision,verified_at:record.verified_at},
          sample_id:'',sample:'',source_id:source.id,source_kind:source.kind,source_path:source.path,page:p.page,
          part:'pdf_passage',locations:[`PDF 页内提取文本字符 ${start + 1}–${end}`], page_text_offset:start, quote,quotes:[quote],fields:[],score:0};
        // Reference-list windows often contain many relevant titles but do not
        // report those experiments for the paper whose PDF is being read.
        const bibliography = (quote.match(/\b(?:19|20)\d{2}\b/g) ?? []).length >= 3 &&
          /doi\.org|10\.\d{4,9}\/|et al\.|\b[A-Z]\.\s*[A-Z]\.|[A-Z][a-z]+,\s*[A-Z]\./.test(quote);
        corpus.documents.push({hit,words,length:tokens.length,study:knowledgeStudyKey(hit),contextual,local:concepts(quote),bibliography});
        length += tokens.length;
        corpus.pdfPassages++;
        papers.add(paper_id);
      }
    }
    corpus.meanLength = length / Math.max(1,corpus.documents.length);
    corpus.papers = papers.size;
    return corpus;
  } finally { store.close(); }
}

export function searchKnowledge(corpus: KnowledgeCorpus, query: string, options: {mode?:Mode;limit?:number;paper_id?:string;source_kind?:'body'|'si'} = {}) {
  const {mode='diverse',limit=6} = options;
  if (!query.trim() || query.length > 2000) throw new Error('知识检索需要 1–2000 字符的问题');
  if (!['lexical','focused','diverse'].includes(mode) || !Number.isInteger(limit) || limit < 1 || limit > 24) throw new Error('无效检索模式或 limit（1–24）');
  const weights = [...new Set(terms(query))].flatMap(term => {
    const freq = corpus.df.get(term);
    return freq ? [[term, Math.log(1 + (corpus.documents.length - freq + 0.5)/(freq+0.5))] as const] : [];
  });
  const requested = mode === 'lexical' ? [] : [...concepts(query)];
  const counts = requested.length ? knowledgeConceptCounts(corpus) : undefined;
  const importance = new Map(requested.map(term => {
    const frequency = counts?.get(term) ?? 0;
    return [term, Math.min(5, Math.log(1 + corpus.documents.length / (1 + frequency)))];
  }));
  const weightSum = [...importance.values()].reduce((sum,value) => sum+value,0);
  const preparationQuestion = /制备|合成|路线|前驱体|工序|原料|配方|如何制|synthesi|preparat|precursor/iu.test(query);
  const ranked = corpus.documents.flatMap(doc => {
    if ((options.paper_id && doc.hit.paper_id !== options.paper_id) || (options.source_kind && doc.hit.source_kind !== options.source_kind)) return [];
    let bm25 = 0;
    const norm = 1.2 * (0.25 + 0.75 * doc.length / Math.max(1,corpus.meanLength));
    for (const [term,idf] of weights) { const tf = doc.words.get(term); if (tf) bm25 += idf * tf * 2.2 / (tf+norm); }
    const matches = requested.filter(term => doc.local.has(term) || doc.contextual.has(term));
    const coverage = matches.reduce((sum,t) => sum+importance.get(t)!,0);
    const local = matches.reduce((sum,t) => sum + (doc.local.has(t) ? importance.get(t)! : 0),0);
    const lexical = mode === 'lexical' || !weightSum ? bm25 : Math.min(bm25,20);
    let score = lexical + (weightSum ? 2.6*(coverage+local) + 9*(coverage/weightSum)**2 : 0);
    if (mode !== 'lexical') {
      if (preparationQuestion && /^(steps\.|materials\.|method$)/.test(doc.hit.part)) score *= 1.28;
      if (doc.bibliography) score *= 0.28;
    }
    return score > 0 ? [{doc, score, matches}] : [];
  }).sort((a,b) => b.score-a.score || a.doc.hit.paper_id.localeCompare(b.doc.hit.paper_id));
  // Ignore copies of the same anchored passage in both revisions only at display time.
  const unique = new Set<string>();
  const pool = ranked.filter(({doc}) => {
    const h=doc.hit, k=JSON.stringify([h.paper_id,h.sample_id,h.source_path,h.page,h.part,h.quotes]);
    if (unique.has(k)) return false;
    unique.add(k);
    return true;
  });
  const selected: typeof pool = [];
  if (mode === 'diverse') {
    const covered = new Set<string>(), perStudy = new Map<string,number>(), perPart = new Map<string,number>();
    // Large sample series can fill the whole top window. Keep the best candidate
    // for each additional study available for selection without discarding its relevance score.
    const candidates = pool.slice(0,Math.max(100,16*limit));
    const studies = new Set(candidates.map(row => row.doc.study));
    for (const row of pool.slice(candidates.length)) {
      if (studies.has(row.doc.study)) continue;
      studies.add(row.doc.study);
      candidates.push(row);
    }
    while (selected.length < limit && candidates.length) {
      let best = 0, maximum = -Infinity;
      for (const [i,row] of candidates.entries()) {
        const h=row.doc.hit, existing = perStudy.get(row.doc.study) ?? 0;
        const key = JSON.stringify([row.doc.study,h.source_id,h.page,h.part]);
        const novelty = row.matches.filter(t => !covered.has(t)).length;
        const utility = row.score * (1 + 0.22 * novelty/Math.max(1,requested.length)) /
          (1 + 0.56 * existing + 0.8 * (perPart.get(key) ?? 0));
        if (utility > maximum) { maximum=utility; best=i; }
      }
      const [row] = candidates.splice(best,1);
      selected.push(row);
      for (const aspect of row.matches) covered.add(aspect);
      perStudy.set(row.doc.study,(perStudy.get(row.doc.study) ?? 0)+1);
      const h=row.doc.hit,k=JSON.stringify([row.doc.study,h.source_id,h.page,h.part]);
      perPart.set(k,(perPart.get(k) ?? 0)+1);
    }
  } else selected.push(...pool.slice(0,limit));
  return { query, mode, corpus: {papers:corpus.papers, samples:corpus.indexedSamples, passages:corpus.documents.length, pdf_passages:corpus.pdfPassages},
    warnings:corpus.warnings, hits:selected.map(row => ({...row.doc.hit, score:Number(row.score.toFixed(3))})) };
}

/** Use the same page-bound snippets in the CLI, Pi tool and offline comparisons. */
export function presentKnowledgeHits(hits: readonly Hit[]) {
  return hits.map(h => {
    const fields = h.fields.slice(0,10);
    // Never truncate an excerpt and present it as complete; pairs retain the quote's source and page.
    return {paper_id:h.paper_id, doi:h.doi, title:h.title, sample_id:h.sample_id, sample:h.sample, version:h.version,
      record_ref:h.record_ref, source_id:h.source_id, source_kind:h.source_kind, source_path:h.source_path, page:h.page,
      part:h.part, locations:h.locations, quote:h.quote, fields:fields.map(f => ({
        field_path:f.field_path, value:f.raw ?? f.value, unit:f.unit, status:f.status,
        ...(f.note && {record_note:f.note}), ...(f.quote_index && {quote:h.quotes[f.quote_index]}),
      })), more_fields:h.fields.length-fields.length};
  });
}
