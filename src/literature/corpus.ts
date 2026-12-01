import { createHash } from 'node:crypto';
import type { ExperimentStore } from '../distillation/store.ts';
import { readPaperFile, resolvePaperFile } from '../distillation/documents.ts';
import { recordRef } from '../research/adapters/preparation-reader.ts';
import { indexLocalLiterature, type LocalIndexOptions } from './local-index.ts';

interface CorpusOptions extends LocalIndexOptions {
  after?: string; limit?: number; source?: 'body' | 'si'; verifiedOnly?: boolean; plan?: boolean;
}

/** Scan in paper-ID order. Indexed files are reusable after an interrupted run. */
export async function syncLiteratureCorpus(root: string, store: ExperimentStore, options: CorpusOptions = {}) {
  const limit = options.limit ?? 20;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('--limit 必须是正整数');
  const { records, warnings } = store.readPublishedVersions(!options.verifiedOnly);
  const preferred = new Map<string, typeof records[number]>();
  for (const item of records) {
    const id = item.record.paper.paper_id;
    if (!preferred.has(id) || item.version === 'verified') preferred.set(id, item);
  }
  const ids = [...preferred.keys()].filter(id => !options.after || id > options.after).sort();
  const selected = ids.slice(0, limit);
  const entries = [];
  const counts = { papers: selected.length, papers_without_sources: 0, ready: 0, indexed: 0, reused: 0, unavailable: 0, failed: 0 };
  for (const id of selected) {
    const {record, version} = preferred.get(id)!;
    const sources = record.sources.filter(item => !options.source || item.kind === options.source);
    if (!sources.length) counts.papers_without_sources++;
    const ref = recordRef(record, version);
    const outcomes = [];
    for (const src of sources) {
      options.signal?.throwIfAborted();
      const source = { path: src.path, kind: src.kind };
      try {
        if (options.plan) {
          const { buffer } = await readPaperFile(root, src.path, options.signal);
          if (src.sha256 && createHash('sha256').update(buffer).digest('hex') !== src.sha256) {
            counts.failed++;
            outcomes.push({ ...source, status: 'failed', reason: `原件与制备记录绑定的 SHA-256 不一致：${src.path}` });
          } else {
            counts.ready++;
            outcomes.push({ ...source, status: 'ready', revision_digest: src.sha256 ? 'matched' : 'previously_unpinned' });
          }
          continue;
        }
        await resolvePaperFile(root, src.path);
      } catch (error) {
        options.signal?.throwIfAborted();
        counts.unavailable++;
        outcomes.push({ ...source, status: 'unavailable', reason: error instanceof Error ? error.message : String(error) });
        continue;
      }
      try {
        const expectedDigests = src.sha256 ? new Map([[src.path, src.sha256]]) : undefined;
        const [result] = await indexLocalLiterature(root, { ...record.paper, sources: [source] }, { ...options, expectedDigests });
        const status = result.reused ? 'reused' : 'indexed';
        counts[status]++;
        outcomes.push({ ...source, status, pages: result.pages, sha256: result.sha256, revision_digest: src.sha256 ? 'matched' : 'previously_unpinned' });
      } catch (error) {
        options.signal?.throwIfAborted();
        counts.failed++;
        outcomes.push({ ...source, status: 'failed', reason: error instanceof Error ? error.message : String(error) });
      }
    }
    entries.push({ record_ref: ref, sources: outcomes, ...(sources.length ? {} : { note: '本版记录中没有所选类型的来源' }) });
  }
  return { mode: options.plan ? 'plan' : 'sync', backend: 'local', counts,
    batch_coverage_complete: !counts.unavailable && !counts.failed && !counts.papers_without_sources && !warnings.length,
    remaining_papers: ids.length - selected.length,
    next_after: ids.length > selected.length ? selected.at(-1) : null, warnings, entries };
}
