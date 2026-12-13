import { createHash } from 'node:crypto';
import { sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { readPaperFile } from '../../src/distillation/documents.ts';

// A search is local to one selected attachment and ends with its desktop host.
process.once('disconnect', () => process.exit(130));
process.channel?.unref();
function assetDirectory(name) {
  return fileURLToPath(new URL('../../' + name + '/', import.meta.resolve('pdfjs-dist/legacy/build/pdf.mjs'))).split(sep).join('/');
}

async function search({ id, query, page: selectedPage }) {
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('无效的附件编号');
  const path = `data/paper/desktop/${id}.pdf`;
  const { buffer } = await readPaperFile(process.cwd(), path);
  if (createHash('sha256').update(buffer).digest('hex') !== id) throw new Error('附件副本已发生变化，请重新选择原件。');
  const document = getDocument({ data: new Uint8Array(buffer), enableXfa: false, useSystemFonts: false,
    cMapUrl: assetDirectory('cmaps'), cMapPacked: true, standardFontDataUrl: assetDirectory('standard_fonts') });
  try {
    const pdf = await document.promise;
    if (selectedPage !== undefined && (!Number.isInteger(selectedPage) || selectedPage < 1 || selectedPage > pdf.numPages))
      throw new Error(`此 PDF 共 ${pdf.numPages} 页，请选择有效页码。`);
    const needle = query?.normalize('NFKC').replace(/\s+/gu, ' ').toLowerCase();
    const matches = [];
    let matchedPages = 0, textPages = 0;
    for (let number = selectedPage ?? 1; number <= (selectedPage ?? pdf.numPages); number++) {
      const page = await pdf.getPage(number);
      try {
        const content = await page.getTextContent();
        const text = content.items.map(item => item.str || '').join(' ').normalize('NFKC').replace(/\s+/gu, ' ').trim();
        if (!text) continue;
        textPages++;
        if (selectedPage !== undefined) {
          matches.push({ page: number, text: text.slice(0, 4000), ...(text.length > 4000 && { truncated: true }) });
          matchedPages++;
        } else {
          const at = text.toLowerCase().indexOf(needle);
          if (at < 0) continue;
          matchedPages++;
          if (matches.length < 12) {
            const start = Math.max(0, at - 80), end = at + needle.length + 120;
            matches.push({ page: number, text: text.slice(start, end), ...((start > 0 || end < text.length) && { truncated: true }) });
          }
        }
      } finally { page.cleanup(); }
    }
    if (!textPages) throw new Error(selectedPage ? `第 ${selectedPage} 页没有可读取的文字层。` : '这份 PDF 缺少可搜索的文字层。请使用带文字层的 PDF。');
    return { total: pdf.numPages, matches, matchedPages, textPages };
  } finally { await document.destroy(); }
}

try {
  const result = await search(JSON.parse(process.argv[2]));
  await new Promise((resolve, reject) => process.send(result, error => error ? reject(error) : resolve()));
}
catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
