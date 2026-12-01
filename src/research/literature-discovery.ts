/** A Crossref match identifies a work to read. Only its bibliographic metadata is retained. */
export interface LiteratureCandidate {
  doi: string;
  title: string;
  year: number | null;
  journal: string | null;
  url: string;
}

export interface LiteratureDiscovery {
  query: string;
  source: 'crossref';
  candidates: LiteratureCandidate[];
}

interface DiscoveryOptions { signal?: AbortSignal; limit?: number; fetch?: typeof fetch }

const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export function normalizeDoi(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  let doi = value.trim().replace(/^doi:\s*/i, '');
  if (/^https?:\/\//i.test(doi)) {
    try {
      const link = new URL(doi);
      if (link.hostname !== 'doi.org' && link.hostname !== 'dx.doi.org') return null;
      doi = decodeURIComponent(link.pathname.slice(1));
    } catch { return null; }
  }
  return /^10\.\d{4,9}\/[^\s\\\u0000-\u001f\u007f]+$/u.test(doi) ? doi.toLowerCase() : null;
}

const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', apos: "'", quot: '"', nbsp: ' ', ndash: '–', mdash: '—', times: '×', plusmn: '±' };

function firstText(values: unknown): string | null {
  if (!Array.isArray(values)) return null;
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const text = value.replace(/<\/?(?:[a-z][\w.-]*:)?[a-z][\w.-]*(?:\s[^<>]*)?\/?>/gi, '')
      .replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (whole: string, token: string) => {
        if (!token.startsWith('#')) return Object.hasOwn(entities, token) ? entities[token] : whole;
        const code = /^#x/i.test(token) ? parseInt(token.slice(2), 16) : Number(token.slice(1));
        return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : whole;
      }).replace(/\s+/gu, ' ').trim();
    if (text) return text;
  }
  return null;
}

function publicationYear(date: unknown): number | null {
  const parts = record(date) ? date['date-parts'] : null;
  const year: unknown = Array.isArray(parts) && Array.isArray(parts[0]) ? parts[0][0] : null;
  return typeof year === 'number' && Number.isInteger(year) && year >= 1000 && year <= 9999 ? year : null;
}

/** One bounded, anonymous request to the public works endpoint. Exclusions stay on this machine. */
export async function discoverResearchLiterature(query: string, excludedDois: string[], options: DiscoveryOptions = {}): Promise<LiteratureDiscovery> {
  const search = typeof query === 'string' ? query.replace(/\s+/gu, ' ').trim() : '';
  if (!search || search.length > 500) throw new Error('Crossref 公开检索词长度应为 1 至 500 个字符');
  const limit = options.limit ?? 5;
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error('Crossref limit 应为 1 至 20 的整数');
  const seen = new Set(excludedDois.map(normalizeDoi).filter((doi): doi is string => doi !== null));
  const url = new URL('https://api.crossref.org/works');
  url.searchParams.set('query.bibliographic', search);
  // Supplementary files can share their article's exact title and have a separate DOI.
  url.searchParams.set('filter', 'type:journal-article,type:proceedings-article,type:posted-content');
  url.searchParams.set('rows', String(Math.min(40, limit + seen.size)));
  url.searchParams.set('select', 'DOI,title,container-title,published,issued');
  const timeout = AbortSignal.timeout(15000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  signal.throwIfAborted();
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(url, {
      method: 'GET', redirect: 'error', credentials: 'omit', signal,
      headers: { Accept: 'application/json', 'User-Agent': 'SpinA/0.1 (research literature discovery)' },
    });
  } catch (error) {
    signal.throwIfAborted();
    throw new Error('无法连接 Crossref 题录检索服务', { cause: error });
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    if (response.status === 429) {
      const after = response.headers.get('Retry-After');
      const seconds = after && /^\d{1,7}$/.test(after) ? Number(after) : Math.ceil((Date.parse(after ?? '') - Date.now()) / 1000);
      throw new Error('Crossref 请求受限（HTTP 429），' + (Number.isFinite(seconds) ? '请在 ' + Math.max(0, seconds) + ' 秒后重试' : '请稍后重试'));
    }
    throw new Error('Crossref 题录请求失败（HTTP ' + response.status + '）');
  }
  const data: unknown = await response.json().catch((error: unknown) => {
    signal.throwIfAborted();
    throw new Error('Crossref 未返回有效 JSON', { cause: error });
  });
  signal.throwIfAborted();
  if (!record(data) || data.status !== 'ok' || !record(data.message) || !Array.isArray(data.message.items)) {
    throw new Error('Crossref 题录响应结构无效');
  }
  const candidates: LiteratureCandidate[] = [];
  for (const item of data.message.items) {
    if (!record(item)) continue;
    const doi = normalizeDoi(item.DOI), title = firstText(item.title);
    if (!doi || !title || seen.has(doi)) continue;
    seen.add(doi);
    candidates.push({
      doi, title, year: publicationYear(item.published) ?? publicationYear(item.issued), journal: firstText(item['container-title']),
      url: 'https://doi.org/' + doi.split('/').map(encodeURIComponent).join('/'),
    });
    if (candidates.length === limit) break;
  }
  return { query: search, source: 'crossref', candidates };
}
