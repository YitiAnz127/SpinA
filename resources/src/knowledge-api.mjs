import { samplePreparation } from '../../src/distillation/preparation.ts';
import { preparationEvidence } from '../../src/distillation/evidence.ts';

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function required(params, key) {
  const value = params.get(key)?.trim();
  if (!value) throw new HttpError(400, `缺少参数 ${key}`);
  return value;
}

export function integer(value, label, min, max) {
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < min || number > max) {
    throw new HttpError(400, `${label} 的数值无效`);
  }
  return number;
}

function describe(record, version) {
  return {
    id: record.paper.paper_id, title: record.paper.title, doi: record.paper.doi,
    version, revision: record.revision, verifiedAt: record.verified_at, samples: record.draft.samples.length,
  };
}

function readCatalog(store) {
  const catalog = new Map();
  const { records, warnings } = store.readPublishedVersions(true);
  for (const { record, version } of records) {
    const id = record.paper.paper_id;
    if (!catalog.has(id) || version === 'verified') catalog.set(id, describe(record, version));
  }
  const papers = [...catalog.values()].sort((a, b) => a.id.localeCompare(b.id));
  const summary = { papers: papers.length, samples: papers.reduce((sum, paper) => sum + paper.samples, 0) };
  return { papers, warnings, summary };
}

export function buildApi(store) {
  let catalog, generation;
  return (path, params) => {
    if (path === '/api/summary' || path === '/api/library') {
      const current = store.dataVersion();
      if (!catalog || generation !== current) {
        catalog = readCatalog(store);
        generation = current;
      }
    }
    if (path === '/api/summary') return catalog.summary;
    if (path === '/api/library' || path === '/api/search') {
      const limit = integer(params.get('limit') ?? '20', 'limit', 1, 100);
      const offset = integer(params.get('offset') ?? '0', 'offset', 0, Number.MAX_SAFE_INTEGER);
      if (path === '/api/library') {
        const { papers, warnings } = catalog;
        const query = (params.get('q') ?? '').trim().toLowerCase();
        const found = query ? papers.filter(p => [p.id, p.title, p.doi].some(s => s?.toLowerCase().includes(query))) : papers;
        return { total: found.length, offset, limit, papers: found.slice(offset, offset + limit), warnings };
      }
      const formula = params.get('formula')?.trim() || undefined;
      const metals = (params.get('metals') ?? '').split(',').map(m => m.trim()).filter(Boolean);
      let matches;
      try {
        matches = store.searchByElements(metals, { formula, limit, offset, match: params.get('match') ?? 'exact',
          includeUncertain: !['1', 'true'].includes(params.get('verifiedOnly')) });
      } catch (error) {
        throw new HttpError(400, error.message);
      }
      return { total: matches.total, offset, limit, warnings: matches.warnings ?? [], results: matches.results.map(row => ({
        paperId: row.paper.paper_id, title: row.paper.title, doi: row.paper.doi, sampleId: row.sample_id, sample: row.sample,
        formula: row.target_phase?.formula ?? null, phaseId: row.phase_id, metals: row.metal_elements, possible: row.possible,
        version: row.record_ref.version, revision: row.record_ref.revision, verifiedAt: row.record_ref.verified_at,
      })) };
    }
    if (!['/api/paper', '/api/sample', '/api/evidence'].includes(path)) throw new HttpError(404, '接口不存在');
    const id = required(params, path === '/api/paper' ? 'id' : 'paper');
    if ((params.has('revision') || params.has('verifiedAt')) &&
        !(params.has('version') && params.has('revision') && params.has('verifiedAt'))) {
      throw new HttpError(400, '锁定记录需要同时提供 version、revision 和 verifiedAt');
    }
    let version = params.get('version') ?? 'verified';
    if (!['verified', 'uncertain'].includes(version)) throw new HttpError(400, '论文版本无效');
    let record = store.getPaper(id, version);
    if (!record && !params.has('version')) {
      version = 'uncertain';
      record = store.getPaper(id, version);
    }
    if (!record) throw new HttpError(404, '所选版本不存在');
    if ((params.has('revision') && required(params, 'revision') !== String(record.revision)) ||
        (params.has('verifiedAt') && required(params, 'verifiedAt') !== record.verified_at)) {
      throw new HttpError(409, '所选记录已更新，请重新检索');
    }
    if (path === '/api/paper') {
      return { ...describe(record, version), samples: record.draft.samples.map(s => ({ id: s.local_id, name: s.name })) };
    }
    const sample = required(params, 'sample');
    if (!record.draft.samples.some(s => s.local_id === sample)) throw new HttpError(404, '所选版本中没有该样品');
    const ref = { paper_id: id, version, revision: record.revision, verified_at: record.verified_at };
    if (path === '/api/sample') return samplePreparation(store, ref, sample);
    const field = required(params, 'field');
    try { return preparationEvidence(store, ref, sample, field); }
    catch (error) { throw new HttpError(400, error.message); }
  };
}
