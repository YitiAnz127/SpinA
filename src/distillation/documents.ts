import { readFile, readdir, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createReadStream, realpathSync as realpath } from 'node:fs';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import type { PaperIdentity, SourceDocument } from './schema.ts';
import { renderSourcePages } from './images.ts';
import { extractPdf } from './pdf-extraction.ts';
import { readCatalog, readNewCatalog, readNewAcquisitions, type AcquisitionEntry } from './catalog.ts';
import { assertSourceDigest, paperSourceDirectories as sourceDirectories } from './source-version.ts';

const maxPdfBytes = 50 * 1024 * 1024;

export interface SourceInput { path: string; kind?: 'body' | 'si' }
export interface DistillInput {
  paper_id: string;
  doi?: string;
  title?: string;
  sources?: SourceInput[];
}

export interface PaperCatalogContext {
  papers: ReadonlyMap<string, PaperIdentity>;
  acquisitions: ReadonlyMap<string, AcquisitionEntry>;
}

function isInside(directory: string, path: string): boolean {
  const rel = relative(directory, path);
  return !!rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`);
}

async function archivedPdf(root: string, folder: string, ledgerPath: unknown, doiStem: string) {
  if (typeof ledgerPath !== 'string') return undefined;
  const name = ledgerPath.split(/[\\/]/).at(-1)!;
  const lower = name.toLowerCase();
  if (!lower.endsWith('.pdf') || (lower !== `${doiStem}.pdf` && !lower.startsWith(`${doiStem}_`))) return undefined;
  const path = resolve(root, folder, name);
  return resolvePaperFile(root, path).then(file => file.path, () => undefined);
}

export async function resolvePaper(root: string, input: DistillInput, context?: PaperCatalogContext): Promise<{ paper: PaperIdentity; sources: SourceInput[] }> {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(input.paper_id)) throw new Error('paper_id 只能包含字母、数字、下划线和连字符');
  const isNew = input.paper_id.startsWith('NEW-');
  let entry = context ? context.papers.get(input.paper_id) : (await readCatalog(root, true)).find(paper => paper.paper_id === input.paper_id);
  if (!entry && !context && isNew) entry = (await readNewCatalog(root, true)).find(paper => paper.paper_id === input.paper_id);
  if (entry && (typeof entry.doi !== 'string' || !/^10\.\d{4,9}\/\S+$/i.test(entry.doi.trim()) || typeof entry.title !== 'string' || !entry.title.trim())) throw new Error(`题录 ${input.paper_id} 缺少有效 DOI 或题名，请修正论文清单`);
  const doi = input.doi?.trim().toLowerCase() ?? entry?.doi.trim().toLowerCase();
  const title = input.title?.trim() ?? entry?.title;
  if (!doi || !/^10\.\d{4,9}\/\S+$/i.test(doi) || !title) throw new Error('新论文必须提供真实 DOI、题名及 sources；已收录论文可以只提供 paper_id');
  if (entry && (doi !== entry.doi.trim().toLowerCase() || title !== entry.title)) throw new Error('题录与现有 paper_id 不一致，请使用正确 ID');
  const paper = { paper_id: input.paper_id, doi, title };
  if (input.sources?.length) return { paper, sources: input.sources };
  if (!entry) throw new Error('新论文需要明确指定正文和 SI 文件');

  const acquired = isNew ? (context ? context.acquisitions.get(input.paper_id) :
    (await readNewAcquisitions(root)).find(row => row.paper_id === input.paper_id)) : undefined;
  if (acquired && (typeof acquired.doi !== 'string' || acquired.doi.trim().toLowerCase() !== doi)) throw new Error('采集台账与论文清单的 DOI 不一致');
  if (acquired?.fulltext_status === '待核验') throw new Error('采集台账标记正文待核验，请补充核实过的正文');

  // The index is a hint, not proof of document identity. Agents still check the sources.
  let index: Record<string, { file: string }> = {};
  try { index = JSON.parse(await readFile(resolve(root, 'data/paper/.doi_index.json'), 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const directory = resolve(root, sourceDirectories[0]);
  const encoded = doi.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
  const names = await readdir(directory).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return [] as string[];
  });
  const files = names.filter(name => {
    const lower = name.toLowerCase();
    return lower.endsWith('.pdf') && (lower === `${encoded}.pdf` || lower.startsWith(`${encoded}_`));
  });
  const hint = index[doi]?.file;
  const indexed = typeof hint === 'string' ? await resolvePaperFile(root, hint).then(file => file.path, () => undefined) : undefined;
  const candidates = [...new Set([indexed, ...files.sort().map(name => resolve(directory, name))].filter((path): path is string => !!path))];
  const sources = candidates.map((path): SourceInput => {
    const name = basename(path).toLowerCase();
    const isNamedSI = name.startsWith(encoded) && /^_(?:si|supplement)(?:[._-]|$)/.test(name.slice(encoded.length));
    return isNamedSI ? { path, kind: 'si' } : { path };
  });

  if (typeof acquired?.fulltext_status === 'string' && /^(?:已有|此次下载(?:\([^)]*\))?)$/.test(acquired.fulltext_status) && !sources.some(source => source.kind !== 'si')) {
    const body = await archivedPdf(root, sourceDirectories[1], acquired.fulltext_local_path, encoded);
    if (body) sources.unshift({ path: body, kind: 'body' });
  }
  if (acquired?.si_status === '此次下载') {
    const supplement = await archivedPdf(root, sourceDirectories[2], acquired.si_local_path, encoded);
    if (supplement && !sources.some(source => basename(source.path).toLowerCase() === basename(supplement).toLowerCase())) {
      sources.push({ path: supplement, kind: 'si' });
    }
  }
  if (!sources.length) throw new Error('该论文尚无下载文件，请先加入正文和 SI');
  return { paper, sources };
}

export async function resolvePaperFile(root: string, input: string) {
  const projectRoot = realpath(root);
  const path = realpath(resolve(root, input));
  const allowed = sourceDirectories.some(directory => {
    try {
      const resolved = realpath(resolve(root, directory));
      return isInside(projectRoot, resolved) && isInside(resolved, path);
    } catch { return false; }
  });
  if (!allowed) throw new Error('只能读取 data/paper 或新增 500 篇清单归档中的论文文件');
  const info = await stat(path);
  if (!info.isFile() || info.size > maxPdfBytes) throw new Error('论文必须是大小不超过 50 MiB 的 PDF 文件');
  return { path, relativePath: relative(projectRoot, path).split(sep).join('/') };
}

export async function readPaperFile(root: string, input: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const file = await resolvePaperFile(root, input);
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of createReadStream(file.path, { end: maxPdfBytes, signal })) {
    chunks.push(chunk);
    length += chunk.length;
  }
  if (length > maxPdfBytes) throw new Error('PDF 读取期间超出 50 MiB 上限');
  const buffer = Buffer.concat(chunks, length);
  if (!buffer.subarray(0, 1024).includes(Buffer.from('%PDF-'))) throw new Error(`文件不是 PDF：${file.relativePath}`);
  return { ...file, buffer };
}

export async function readSources(root: string, inputs: SourceInput[], signal?: AbortSignal, options: {
  renderImages?: boolean; allowSI?: boolean; expectedSha256?: string; localOnly?: boolean;
} = {}): Promise<SourceDocument[]> {
  if (!inputs.length || inputs.length > 8) throw new Error('一次论文任务需要 1–8 个正文／SI 文件');
  const documents: SourceDocument[] = [];
  const seen = new Set<string>();
  const seenBytes = new Set<string>();
  for (const input of inputs) {
    const { path, buffer, relativePath: rel } = await readPaperFile(root, input.path, signal);
    const sha256 = createHash('sha256').update(buffer).digest('hex');
    if (options.expectedSha256 && sha256 !== options.expectedSha256) {
      throw new Error('原 PDF 已变化，请重新索引后再引用该命中');
    }
    const pathKey = process.platform === 'win32' ? path.toLowerCase() : path;
    if (seen.has(pathKey)) continue;
    seen.add(pathKey);
    let pages = await extractPdf(root, path, signal, options.localOnly);
    if (!pages) {
      const task = getDocument({
        data: new Uint8Array(buffer), enableXfa: false, useSystemFonts: false,
        standardFontDataUrl: fileURLToPath(new URL('../../standard_fonts/', import.meta.resolve('pdfjs-dist/legacy/build/pdf.mjs'))).split(sep).join('/'),
        cMapUrl: fileURLToPath(new URL('../../cmaps/', import.meta.resolve('pdfjs-dist/legacy/build/pdf.mjs'))).split(sep).join('/'),
        cMapPacked: true,
      });
      const abort = () => { void task.destroy().catch(() => {}); };
      signal?.addEventListener('abort', abort, { once: true });
      try {
        const pdf = await task.promise;
        pages = [];
        for (let number = 1; number <= pdf.numPages; number++) {
          signal?.throwIfAborted();
          const page = await pdf.getPage(number);
          const content = await page.getTextContent();
          const text = content.items.map(item => 'str' in item ? `${item.str}${item.hasEOL ? '\n' : ' '}` : '').join('').trim();
          pages.push({ number, text, extraction_method: 'pdfjs', warnings: ['未配置 Python 提取后端，仅使用 PDF.js 文字层；未进行结构化表格提取或 OCR。'] });
          page.cleanup();
        }
      } finally {
        signal?.removeEventListener('abort', abort);
        await task.destroy();
      }
    }
    await assertSourceDigest(root, rel, sha256, signal);
    if (!pages.some(page => page.text.length >= 30)) throw new Error(`PDF 没有可读文本层，需先 OCR：${rel}；请检查 PDF 提取配置或页面质量`);
    // Submitted manuscripts and SI may carry line numbers before their heading.
    const heading = pages[0].text.replace(/^\s*\d+\s*/gm, '').trim();
    const isSI = /^(?:supporting information|supplementary (?:information|material|data)|electronic supplementary)/i.test(heading);
    if (input.kind === 'body' && isSI) throw new Error(`文件以 SI 标题开头，不能指定为正文：${rel}`);
    const kind = input.kind ?? (isSI ? 'si' : 'body');
    const bytesKey = `${kind}:${sha256}`;
    if (seenBytes.has(bytesKey)) continue;
    seenBytes.add(bytesKey);
    documents.push({ id: `src_${documents.length + 1}`, path: rel, kind, sha256, pages });
  }
  if (!options.allowSI && !documents.some(document => document.kind === 'body')) throw new Error('只有 SI，尚缺正文；不能开始整篇论文蒸馏');
  if (options.renderImages) for (const source of documents) await renderSourcePages(root, source, signal);
  return documents;
}
