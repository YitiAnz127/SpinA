import { createHash } from 'node:crypto';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { access, mkdir, realpath } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { Check } from 'typebox/value';
import type { Static } from 'typebox';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { readPaperFile, readSources, resolvePaper, resolvePaperFile } from '../distillation/documents.ts';
import { elementSymbols, type SourceDocument } from '../distillation/schema.ts';
import { sourceVersion } from '../distillation/source-version.ts';
import { materialSynonyms, stepSynonyms } from '../distillation/synonyms.ts';
import { assertDatabaseWritePath, assertLocalPath } from '../local-path.ts';
import { LiteratureIndexSchema, LiteratureQuerySchema } from './weknora.ts';

type IndexInput = Static<typeof LiteratureIndexSchema>;
type Query = Static<typeof LiteratureQuerySchema>;
type Kind = IndexInput['sources'][number]['kind'];
export interface LocalIndexOptions { indexPath?: string; signal?: AbortSignal; paperIds?: readonly string[]; expectedDigests?: ReadonlyMap<string,string> }
interface Source { paper_id: string; doi: string; title: string; kind: Kind; path: string; sha256: string }
interface LocalHit { source: Source; pages: number[]; passage: string; chunk_id: string; score: number }
interface Doc { id: number; paper_id: string; doi: string; title: string; kind: Kind; sha256: string; pages: number }
export interface LocalSearchResult {
  backend: 'local'; evidence_scope: 'retrieved_passages'; index_available: boolean;
  scope?: { paper_id?: string; source_kind?: Kind; indexed_sources: number; available_sources: number };
  hits: LocalHit[]; unbound_hits: number;
}

const applicationId = 0x53504c49; // SPLI, to distinguish this database from knowledge and research stores.
const schemaVersion = 1;
const schema = `
  CREATE TABLE local_documents (
    id INTEGER PRIMARY KEY, paper_id TEXT NOT NULL, doi TEXT NOT NULL, title TEXT NOT NULL,
    kind TEXT NOT NULL, sha256 TEXT NOT NULL, pages INTEGER NOT NULL,
    UNIQUE(paper_id,kind,sha256)
  );
  CREATE TABLE local_paths (
    paper_id TEXT NOT NULL, kind TEXT NOT NULL, path TEXT NOT NULL,
    document_id INTEGER NOT NULL REFERENCES local_documents(id), PRIMARY KEY(paper_id,kind,path)
  );
  CREATE INDEX local_paths_document ON local_paths(document_id);
  CREATE TABLE local_pages (
    id INTEGER PRIMARY KEY, document_id INTEGER NOT NULL REFERENCES local_documents(id),
    page INTEGER NOT NULL, original TEXT NOT NULL, UNIQUE(document_id,page)
  );
  CREATE VIRTUAL TABLE local_fts USING fts5(words, tokenize='unicode61', content='', contentless_delete=1);
  PRAGMA application_id=${applicationId};
  PRAGMA user_version=${schemaVersion};`;

function checkFormat(db: DatabaseSync) {
  if (db.prepare('PRAGMA application_id').get()?.application_id !== applicationId ||
      db.prepare('PRAGMA user_version').get()?.user_version !== schemaVersion)
    throw new Error('指定的文件不是兼容的 SpinA 本地页索引，请选择独立的索引文件。');
}

async function openIndex(root: string, options: LocalIndexOptions, write: boolean) {
  root = await realpath(root);
  const path = resolve(root, options.indexPath ?? process.env.SPINA_LOCAL_INDEX ?? 'data/literature/local-pages.sqlite');
  if (write) await assertDatabaseWritePath(root, path);
  else await assertLocalPath(root, path, '全文页索引');
  const exists = await access(path).then(() => true, (e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return false;
    throw e;
  });
  if (!exists && !write) return null;
  if (write) await mkdir(dirname(path), { recursive: true });
  const db = new DatabaseSync(path, { readOnly: !write });
  try {
    db.exec('PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON');
    if (write) {
      // Two first-time indexers may race. Inspect the owner and schema while holding the same lock.
      db.exec('BEGIN IMMEDIATE');
      try {
        if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get()) db.exec(schema);
        checkFormat(db); db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
    } else checkFormat(db);
    return db;
  } catch (e) { db.close(); throw e; }
}

const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const stop = new Set(('的 了 在 为 和 与 或 中 有 是 及 哪些 哪个 什么 是否 对 请 论文 哪 查 关于 中的 how what which of in for on and as the is a an are to at with does or near not and').split(' '));
// These are retrieval equivalents. They are never appended to a passage returned as evidence.
const concepts = [
  ['overpotential', 'overpotentials', '过电位', '过电势'],
  ['oer', 'oxygen evolution', '析氧反应', '析氧', '氧析出'],
  ['her', 'hydrogen evolution', '析氢反应', '析氢'],
  ['atmosphere', 'atmospheres', '气氛', '保护气'],
  ['temperature', 'temperatures', '温度'],
  ['electrolyte', 'electrolytes', '电解液', '电解质'],
  ['current density', 'current densities', '电流密度'],
  ['spinel', 'spinels', '尖晶石'],
  ['precursor', 'precursors', '前驱体'],
  ['inert', '惰性', '惰性气氛'], ['argon', '氩气'], ['nitrogen', '氮气'], ['air', '空气'],
  ['tafel', '塔菲尔'], ['electrocatalytic', 'electrocatalysis', '电催化'],
  ...['annealing', 'calcination', 'sintering', 'drying', 'freeze drying', 'spray drying', 'stirring', 'aging',
    'washing', 'filtration', 'centrifugation', 'hydrothermal', 'sol-gel', 'co-precipitation', 'ball milling',
    'combustion', 'pressing', 'coating', 'electrospinning', 'etching', 'ultrasonication'].map(stepSynonyms),
  ...['urea', 'sodium hydroxide', 'citric acid', 'ethylene glycol', 'ethanol', 'methanol', 'ammonia',
    'nitric acid', 'hydrochloric acid', 'sulfuric acid', 'graphene oxide'].map(materialSynonyms),
];
const symbol = '(?:' + [...elementSymbols].sort((a, b) => b.length - a.length).join('|') + ')';
const chemical = new RegExp(`(?<![a-zA-Z0-9])(?:${symbol}(?:[ \\t]*\\d+(?:\\.\\d+)?)?[ \\t]*){2,15}(?![a-zA-Z0-9])`, 'g');
const chineseTerms = concepts.flatMap(group => group.filter(term => /\p{Script=Han}/u.test(term)));

// The structured-evidence retriever uses the same chemical tokenization and terminology as full-text search.
export { indexedWords as literatureWords, concepts as literatureConcepts };

function indexedWords(source: string) {
  const normalized = source.normalize('NFKC').replace(/[−–]/g, '-');
  const chemicalTerms: string[] = [];
  for (const match of normalized.matchAll(chemical)) {
    const value = match[0].replace(/\s+/g, '');
    if (/\d/.test(value)) chemicalTerms.push(value.toLowerCase());
  }
  for (const m of normalized.matchAll(/(?:η|\beta)\s*[_-]?\s*(\d+(?:\.\d+)?)/giu)) {
    // Relative Δη10 and the absolute endpoint η10 remain distinguishable lexical terms.
    const delta = /(?:[∆Δ]|delta)\s*$/iu.test(normalized.slice(Math.max(0, m.index! - 8), m.index));
    chemicalTerms.push(`${delta ? 'deltaeta' : 'eta'}${m[1]}`);
  }
  const segmented = normalized.toLowerCase().replace(/\p{Script=Han}+/gu, han =>
    ' ' + [...segmenter.segment(han)].map(part => part.segment).join(' ') + ' ');
  const domainWords = /\p{Script=Han}/u.test(normalized) ? chineseTerms.filter(term => normalized.includes(term)) : [];
  return [...segmented.match(/[\p{L}\p{N}]+/gu) ?? [], ...chemicalTerms, ...domainWords];
}

function queryTerms(query: string) {
  const lower = query.normalize('NFKC').toLowerCase();
  const terms = new Set(indexedWords(query).filter(term => !stop.has(term)));
  for (const group of concepts) {
    if (!group.some(t => /\p{Script=Han}/u.test(t) ? lower.includes(t) : (' ' + lower.replace(/[^\p{L}\p{N}]+/gu, ' ') + ' ').includes(' ' + t + ' '))) continue;
    for (const term of group) terms.add(term);
  }
  for (const term of [...terms]) {
    for (const alias of [...stepSynonyms(term), ...materialSynonyms(term)]) terms.add(alias);
  }
  // Every operand is a quoted literal. No user-supplied MATCH syntax is interpolated.
  const safe = [...terms].filter(t => t && !stop.has(t)).slice(0, 90);
  return { terms: safe, match: safe.map(term => '"' + term.replaceAll('"', '""') + '"').join(' OR ') };
}

function pageWords(text: string) { return indexedWords(text).join(' '); }

/** Overlapping PDF text layers sometimes merge full words or move subscripts onto separate
 * lines. Fall back to the embedded text stream from the same checked bytes on affected pages. */
async function indexPages(root: string, doc: SourceDocument, signal?: AbortSignal) {
  const pages = doc.pages.map(p => ({ page: p.number, text: (p.native_text || p.text || p.layout_text || '').trim() }));
  const affected = doc.pages.filter(p => p.extraction_method === 'pdfplumber' && !p.native_text &&
    (/[A-Za-z]{30,}/.test(p.text) || /(?:^|\n)\s*\d+(?: +\d+)+\s*\n/.test(p.text)));
  if (!affected.length) return pages;
  const { buffer } = await readPaperFile(root, doc.path, signal);
  if (createHash('sha256').update(buffer).digest('hex') !== doc.sha256) throw new Error('原件在提取期间已变化，请重新索引。');
  const task = getDocument({ data: new Uint8Array(buffer), useSystemFonts: false });
  const abort = () => { void task.destroy().catch(() => {}); };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const pdf = await task.promise;
    for (const page of affected) {
      signal?.throwIfAborted();
      const parsed = await pdf.getPage(page.number);
      const content = await parsed.getTextContent();
      const clean = content.items.map(item => 'str' in item ? item.str + (item.hasEOL ? '\n' : ' ') : '').join('').trim();
      if (clean.length >= 30) pages[page.number - 1].text = clean;
      parsed.cleanup();
    }
  } finally { signal?.removeEventListener('abort', abort); await task.destroy(); }
  return pages;
}

function passage(text: string, terms: string[]) {
  if (text.length <= 840) return text;
  // Select a contiguous portion of the stored original, including native subscript typography.
  // FTS5 canonical tokens & chemistry aliases must not leak into a quoted source.
  let best = '', bestScore = -1;
  for (let start = 0; start < text.length; start += 500) {
    const beginning = start && /\S/u.test(text[start - 1]) ? text.slice(start, start + 80).search(/\s/u) : 0;
    const left = start + Math.max(0, beginning);
    let right = Math.min(left + 840, text.length);
    if (right < text.length) {
      const cut = text.slice(Math.max(left, right - 80), right).search(/\s\S*$/u);
      if (cut >= 0) right = right - 80 + cut;
    }
    const slice = text.slice(left, right).trim();
    const words = ' ' + pageWords(slice) + ' ';
    const score = terms.reduce((s, term) => s + Number(words.includes(' ' + term + ' ')), 0);
    if (score > bestScore) { best = slice; bestScore = score; }
  }
  return best.trim();
}

function pathsFor(db: DatabaseSync, id: number): string[] {
  return db.prepare('SELECT path FROM local_paths WHERE document_id=? ORDER BY path').all(id).map(r => String(r.path));
}
async function currentFile(root: string, path: string, signal?: AbortSignal) {
  const resolved = await resolvePaperFile(root, path);
  return sourceVersion(root, resolved.path, signal);
}

interface PendingSource { path: string; kind: Kind; sha256: string; pages: { page: number; text: string }[] | null }
export async function indexLocalLiterature(root: string, input: IndexInput, options: LocalIndexOptions = {}) {
  if (!Check(LiteratureIndexSchema, input)) throw new Error('索引输入需要 paper_id 及标记 body 或 si 的来源清单。');
  const { paper } = await resolvePaper(root, input);
  const db = (await openIndex(root, options, true))!;
  try {
    const staged: PendingSource[] = [];
    const parsed = new Map<string, NonNullable<PendingSource['pages']>>();
    for (const source of input.sources) {
      options.signal?.throwIfAborted();
      const version = await currentFile(root, source.path, options.signal);
      const expected = options.expectedDigests?.get(source.path);
      if (expected && expected !== version.sha256) throw new Error(`原件与制备记录绑定的 SHA-256 不一致：${source.path}`);
      if (staged.some(s => s.path === version.path && s.kind === source.kind)) continue;
      const key = `${source.kind}:${version.sha256}`;
      const exists = db.prepare('SELECT 1 FROM local_documents WHERE paper_id=? AND kind=? AND sha256=?').get(paper.paper_id, source.kind, version.sha256);
      let pages = parsed.get(key) ?? null;
      if (!exists && !pages) {
        const [doc] = await readSources(root, [source], options.signal, { allowSI: true, expectedSha256: version.sha256, localOnly: true });
        pages = await indexPages(root, doc, options.signal);
        parsed.set(key, pages);
      }
      staged.push({ path: version.path, kind: source.kind, sha256: version.sha256, pages });
    }
    const documents = [];
    db.exec('BEGIN IMMEDIATE');
    try {
      if (db.prepare('SELECT 1 FROM local_documents WHERE paper_id=? AND doi<>? LIMIT 1').get(paper.paper_id, paper.doi))
        throw new Error('同一个 paper_id 已绑定其他 DOI，请核对来源清单。');
      for (const item of staged) {
        options.signal?.throwIfAborted();
        let doc = db.prepare('SELECT * FROM local_documents WHERE paper_id=? AND kind=? AND sha256=?').get(paper.paper_id, item.kind, item.sha256) as unknown as Doc | undefined;
        const reused = !!doc;
        if (doc && (doc.doi !== paper.doi || doc.title !== paper.title)) throw new Error('相同论文来源的题录信息与索引不一致。');
        if (!doc) {
          if (!item.pages) throw new Error('并发索引更新改变了来源状态，请重试此来源清单。');
          const inserted = db.prepare('INSERT INTO local_documents(paper_id,doi,title,kind,sha256,pages) VALUES(?,?,?,?,?,?)').run(
            paper.paper_id, paper.doi, paper.title, item.kind, item.sha256, item.pages.length);
          doc = { ...paper, id: Number(inserted.lastInsertRowid), kind: item.kind, sha256: item.sha256, pages: item.pages.length };
          const save = db.prepare('INSERT INTO local_pages(document_id,page,original) VALUES(?,?,?)');
          const index = db.prepare('INSERT INTO local_fts(rowid,words) VALUES(?,?)');
          for (const page of item.pages) {
            const { lastInsertRowid } = save.run(doc.id, page.page, page.text);
            index.run(lastInsertRowid, pageWords(page.text));
          }
        }
        db.prepare(`INSERT INTO local_paths(paper_id,kind,path,document_id) VALUES(?,?,?,?)
          ON CONFLICT(paper_id,kind,path) DO UPDATE SET document_id=excluded.document_id`).run(paper.paper_id, item.kind, item.path, doc.id);
        documents.push({ knowledge_id: String(doc.id), path: item.path, kind: item.kind, sha256: item.sha256, pages: doc.pages, parse_status: 'completed', reused });
      }
      const orphaned = db.prepare('SELECT id FROM local_documents WHERE paper_id=? AND NOT EXISTS(SELECT 1 FROM local_paths WHERE document_id=local_documents.id)').all(paper.paper_id);
      for (const { id } of orphaned) {
        db.prepare('DELETE FROM local_fts WHERE rowid IN (SELECT id FROM local_pages WHERE document_id=?)').run(id);
        db.prepare('DELETE FROM local_pages WHERE document_id=?').run(id);
        db.prepare('DELETE FROM local_documents WHERE id=?').run(id);
      }
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    return documents;
  } finally { db.close(); }
}

function scopeFilter(input: Pick<Query, 'paper_id' | 'source_kind'>, options: LocalIndexOptions) {
  const where: string[] = [], values: SQLInputValue[] = [];
  if (input.paper_id) { where.push('d.paper_id=?'); values.push(input.paper_id); }
  if (input.source_kind) { where.push('d.kind=?'); values.push(input.source_kind); }
  if (options.paperIds) {
    if (options.paperIds.some(id => !/^[A-Za-z0-9_-]{1,80}$/.test(id))) throw new Error('候选论文范围含无效 ID。');
    where.push('d.paper_id IN (SELECT value FROM json_each(?))'); values.push(JSON.stringify([...new Set(options.paperIds)]));
  }
  return { sql: where.length ? ' AND ' + where.join(' AND ') : '', values };
}

export async function searchLocalLiterature(root: string, input: Query, options: LocalIndexOptions = {}): Promise<LocalSearchResult> {
  options.signal?.throwIfAborted();
  if (!Check(LiteratureQuerySchema, input) || !input.query.trim()) throw new Error('请提供有效的全文检索问题。');
  // For a large programmatic shortlist, bind only matching files as hits are consumed.
  // An explicit single-paper or kind scope additionally reports its full source availability.
  const scoped = !!(input.paper_id || input.source_kind);
  const scope = scoped ? { ...(input.paper_id ? { paper_id: input.paper_id } : {}), ...(input.source_kind ? { source_kind: input.source_kind } : {}),
    indexed_sources: 0, available_sources: 0 } : undefined;
  const result: LocalSearchResult = { backend: 'local', evidence_scope: 'retrieved_passages', index_available: false,
    ...(scope ? { scope } : {}), hits: [], unbound_hits: 0 };
  const filter = scopeFilter(input, options);
  const db = await openIndex(root, options, false);
  if (!db) return result;
  try {
    result.index_available = true;
    const cache = new Map<number, Source | null>();
    const bind = async (doc: Doc) => {
      if (!cache.has(doc.id)) {
        cache.set(doc.id, null);
        for (const path of pathsFor(db, doc.id)) {
          const file = await currentFile(root, path, options.signal).catch(() => null);
          options.signal?.throwIfAborted();
          if (file?.sha256 !== doc.sha256) continue;
          cache.set(doc.id, { paper_id: doc.paper_id, doi: doc.doi, title: doc.title, kind: doc.kind, path: file.path, sha256: doc.sha256 });
          break;
        }
      }
      return cache.get(doc.id);
    };
    // Scope is evaluated before ranking. A changed or removed paper must not displace a live hit.
    if (scope) {
      const docs = db.prepare('SELECT d.* FROM local_documents d WHERE 1=1' + filter.sql).all(...filter.values) as unknown as Doc[];
      scope.indexed_sources = docs.length;
      for (const doc of docs) if (await bind(doc)) scope.available_sources++;
      if (!scope.available_sources) return result;
    }
    const query = queryTerms(input.query);
    if (!query.match) return result;
    const ranked = db.prepare(`SELECT d.*,p.id AS page_id,p.page,bm25(local_fts) AS rank FROM local_fts
      JOIN local_pages p ON p.id=local_fts.rowid JOIN local_documents d ON d.id=p.document_id
      WHERE local_fts MATCH ?${filter.sql} ORDER BY rank ASC,d.paper_id,d.kind,p.page,p.id`);
    // Materialize metadata only; obtain original text for the few rows actually returned.
    const rows = ranked.all(query.match, ...filter.values) as unknown as (Doc & { page_id: number; page: number; rank: number })[];
    const original = db.prepare(`SELECT p.original FROM local_pages p JOIN local_documents d ON d.id=p.document_id
      WHERE p.id=? AND p.document_id=? AND p.page=? AND d.sha256=? AND d.paper_id=? AND d.kind=?`);
    for (const row of rows) {
      options.signal?.throwIfAborted();
      const source = await bind(row);
      if (!source) { result.unbound_hits++; continue; }
      const stored = original.get(row.page_id, row.id, row.page, row.sha256, row.paper_id, row.kind);
      if (!stored) { result.unbound_hits++; continue; }
      result.hits.push({ source, pages: [row.page], passage: passage(String(stored.original), query.terms),
        chunk_id: `${row.paper_id}:${row.kind}:${row.sha256}:p${row.page}`, score: -row.rank });
      if (result.hits.length >= (input.limit ?? 8)) break;
    }
    return result;
  } finally { db.close(); }
}

/** Fast path for the TUI and doctor, which only display counts. */
export async function localIndexCoverage(root: string, options: LocalIndexOptions = {}) {
  const db = await openIndex(root, options, false);
  if (!db) return { index_available: false, sources: 0, pages: 0 };
  try {
    const row = db.prepare('SELECT COUNT(*) AS sources, COALESCE(SUM(pages),0) AS pages FROM local_documents').get()!;
    return { index_available: true, sources: Number(row.sources), pages: Number(row.pages) };
  } finally { db.close(); }
}

export async function localLiteratureStatus(root: string, input: { paper_id?: string; knowledge_id?: string } = {}, options: LocalIndexOptions = {}) {
  const db = await openIndex(root, options, false);
  if (!db) return { backend: 'local', index_available: false, sources: 0, pages: 0, documents: [] };
  try {
    const filter = scopeFilter(input, options);
    const docs = db.prepare(`SELECT d.* FROM local_documents d WHERE 1=1${filter.sql}${input.knowledge_id ? ' AND d.id=?' : ''} ORDER BY d.paper_id,d.kind,d.id`)
      .all(...filter.values, ...(input.knowledge_id ? [input.knowledge_id] : [])) as unknown as Doc[];
    return { backend: 'local', index_available: true, sources: docs.length, pages: docs.reduce((n, d) => n + d.pages, 0),
      documents: docs.map(d => ({ knowledge_id: String(d.id), paper_id: d.paper_id, kind: d.kind, paths: pathsFor(db, d.id), sha256: d.sha256, pages: d.pages })) };
  } finally { db.close(); }
}

/** Check every recorded copy, retaining a document if any copy still matches its indexed bytes. */
export async function verifyLocalLiterature(root: string, input: { paper_id?: string; knowledge_id?: string } = {}, options: LocalIndexOptions = {}) {
  options.signal?.throwIfAborted();
  const status = await localLiteratureStatus(root, input, options);
  const documents = [];
  let availableSources = 0;
  for (const doc of status.documents) {
    const pathChecks = [];
    for (const path of doc.paths) {
      try {
        const current = await currentFile(root, path, options.signal);
        pathChecks.push({ path, status: current.sha256 === doc.sha256 ? 'matched' : 'changed', sha256: current.sha256 });
      } catch (error) {
        options.signal?.throwIfAborted();
        pathChecks.push({ path, status: 'unavailable', reason: error instanceof Error ? error.message : String(error) });
      }
    }
    const available = pathChecks.some(check => check.status === 'matched');
    if (available) availableSources++;
    documents.push({ ...doc, available, path_checks: pathChecks });
  }
  return { ...status, documents, verification: { available_sources: availableSources, unavailable_sources: documents.length - availableSources } };
}
