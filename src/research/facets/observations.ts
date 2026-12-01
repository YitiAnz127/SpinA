import type { PublishedRecord, RecordReference } from '../../distillation/store.ts';
import type { Evidence, SourceDocument } from '../../distillation/schema.ts';
import type { Observation, ObservationUncertainty } from '../store.ts';
import { newId, nowIso } from '../contracts.ts';
import { sampleFingerprint, type SampleFingerprint } from '../specimen-identity.ts';
import { electrochemicalProtocol, overpotentialColumn, protocolColumn, reactionGroupedHeader, reactionScope, requestedOverpotential } from '../electrochemistry.ts';

/**
 * Observation facet: read one metric from a paper's tables and bind it to record samples.
 *
 * This is deliberately deterministic and table-first: the number, unit and sample label come
 * from a real table row, not from a model's memory. Context (light source, sacrificial agent,
 * method) is read from the page text; when it is absent it stays absent and the comparison
 * reports that the measurement context is unknown.
 */

export const METRIC_GROUPS: Record<string, string[]> = {
  h2_evolution_rate: ['h2 evolution rate', 'hydrogen evolution rate', 'h2 production rate', 'hydrogen production rate', 'h2 generation rate', '产氢速率', '析氢速率', '光催化产氢速率'],
  oer_overpotential: ['overpotential', '过电位', 'η10', 'eta10'],
  her_overpotential: ['overpotential', '过电位', 'η10', 'eta10'],
  specific_capacitance: ['specific capacitance', '比电容'],
  degradation_rate_constant: ['degradation rate constant', 'rate constant', 'kapp', '降解速率常数'],
  conversion: ['conversion', '转化率'],
};

const normalize = (value: unknown) => String(value ?? '').normalize('NFKC').toLowerCase()
  .replace(/[−–—]/g, '-').replace(/[µμ]/g, 'u').replace(/\s+/g, ' ').trim();
const normalizeLabel = (value: unknown) => normalize(value).replace(/[^a-z0-9\u4e00-\u9fff]/g, '');
const truncate = (value: string, max: number) => value.length <= max ? value : `${value.slice(0, max - 1)}…`;

export function resolveMetric(metric: string): { key: string; aliases: string[]; label: string } {
  const key = metric.trim();
  const aliases = METRIC_GROUPS[key] ?? [key];
  return { key, aliases, label: key };
}

function unitFromHeader(header: string): string | null {
  const groups = [...String(header).matchAll(/[\(\[（【]([^\)\]）】]+)[\)\]）】]/g)]
    .flatMap(match => match[1].split(/[,;；，]/)).map(group => group.trim())
    .filter(group => group && !/±|\+\/-|\bn\s*=|\b(?:sd|sem|ci|standard|confidence|mean|replicates?)\b|标准差|标准误|置信区间/i.test(group));
  const unit = groups.find(group => /[\/]|g-?1|h-?1|%|m2|mv|ma/.test(normalize(group))) ?? groups.at(-1);
  if (!unit) return null;
  const normalized = normalize(unit).replace(/·/g, ' ').replace(/\s*\/\s*/g, '/').replace(/\s+/g, ' ').trim()
    .replace(/\bmv\b/g, 'mV').replace(/\bma\b/g, 'mA');
  return normalized || null;
}

function leadingNumber(text: string) {
  const match = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)(?:\s*[×x]\s*10\s*\^?\s*([+-]?\d+))?/i.exec(text.trim());
  if (!match) return null;
  const value = Number(match[1]) * 10 ** Number(match[2] ?? 0);
  return Number.isFinite(value) ? { value, tail: text.trim().slice(match[0].length).trim() } : null;
}

function uncertaintyMetadata(raw: string, notes: string[]) {
  const text = [raw, ...notes].join(' ; ').normalize('NFKC').replace(/\+\s*\/\s*-/g, '±')
    .replace(/\b(?:S\.D\.|S\.E\.M\.|C\.I\.)/gi, label => label.replace(/\./g, '')).toLowerCase();
  const definitions = [
    ['sd', /\bstandard deviations?\b|标准差/],
    ['sem', /\bstandard errors?\b|标准误/],
    ['ci', /\bconfidence intervals?\b|\d\s*%\s*ci\b|置信区间/],
  ] as const;
  // SEM can be the microscopy method: only count abbreviations used as error labels.
  const labels = new Set([...text.matchAll(/(?:±\s*|(?:errors?|error bars|uncertainty)\s*(?:=|:|is|are|represent)\s*)(sd|sem|ci)\b/g)]
    .map(match => match[1]));
  for (const match of text.matchAll(/±\s*\d+(?:\.\d+)?(?:e[+-]?\d+)?\s+(sd|sem|ci)\b/g)) labels.add(match[1]);
  for (const match of raw.toLowerCase().matchAll(/[(,;]\s*(sd|sem|ci)\b/g)) labels.add(match[1]);
  for (const match of text.matchAll(/\(\s*(sd|sem|ci)\s*[,;]\s*n\s*=/g)) labels.add(match[1]);
  const kinds = definitions.filter(([kind, pattern]) => pattern.test(text) || labels.has(kind)).map(([kind]) => kind);
  const counts = [...text.matchAll(/\bn\s*=\s*(\d+)\b(?!\s*(?:[.]\d|[-–~]\s*\d|(?:to|or)\s+\d))|\b(\d+)\s+(?:independent\s+)?replicates?\b/g)]
    .map(match => Number(match[1] ?? match[2]));
  const unique = new Set(counts);
  return {
    kind: kinds.length === 1 ? kinds[0] : null,
    replicates: unique.size === 1 && Number.isSafeInteger(counts[0]) && counts[0] > 0 ? counts[0] : null,
  };
}

function errorUnit(tail: string, measuredUnit: string | null) {
  if (tail.startsWith('%')) return '%';
  const suffix = tail.split(/[([,;]/, 1)[0].trim();
  if (!suffix || /^(?:sd|sem|ci)\b/i.test(suffix)) return measuredUnit;
  if (normalize(suffix) === normalize(measuredUnit)) return measuredUnit;
  return /^(?:[fpnumkMGµμ]?(?:V|A|W|J|s|h|g|mol|L|m|F|Hz|eV)|°C|K|Ω)(?=$|\s|[·/^−-])/.test(suffix) ? suffix : null;
}

export function parseObservationCell(raw: string, unit: string | null, statisticalNotes: string[]) {
  const text = raw.replace(/10([⁺⁻⁰¹²³⁴⁵⁶⁷⁸⁹]+)/g, (_, exponent: string) => '10^' + exponent.normalize('NFKC'))
    .normalize('NFKC').replace(/−/g, '-').replace(/(?<=\d),(?=\d{3}\b)/g, '')
    .replace(/\+\s*\/\s*-/g, '±').replace(/^(?:~|≈|约|about|ca\.)\s*/i, '').trim();
  const scaled = /^\(([^()]+±[^()]+)\)\s*[×x]\s*10\s*\^?\s*([+-]?\d+)\b/i.exec(text);
  const scale = scaled ? 10 ** Number(scaled[2]) : 1;
  const [central, ...errors] = (scaled?.[1] ?? text).split('±');
  const main = leadingNumber(central);
  if (!main || !Number.isFinite(main.value * scale)) return null;
  const value = main.value * scale;
  const note = /[×x]\s*10/i.test(text) ? 'scientific_notation' : '';
  if (!errors.length) return { value, note, uncertainty: null };

  const error = errors.length === 1 ? leadingNumber(errors[0]) : null;
  const magnitude = error && error.value >= 0 && !/^(?:[-–~±/]\s*\d|to\s+\d)/i.test(error.tail) ? error.value * scale : NaN;
  const uncertainty: ObservationUncertainty = {
    value: Number.isFinite(magnitude) ? magnitude : null,
    unit: error ? errorUnit(error.tail, unit) : unit, raw,
    ...uncertaintyMetadata(raw, statisticalNotes),
  };
  return { value, note: uncertainty.value === null ? 'uncertainty_requires_review' : note, uncertainty };
}

interface SampleMatch {
  sampleId?: string;
  confidence: 'high' | 'medium' | 'low';
  reason: string;
  candidates: string[];
}

function matchSample(label: string, record: PublishedRecord, sampleMap: Record<string, string>): SampleMatch {
  const samples = record.draft.samples;
  const mapped = sampleMap[label] ?? sampleMap[normalizeLabel(label)];
  if (mapped) {
    return samples.some(sample => sample.local_id === mapped)
      ? { sampleId: mapped, confidence: 'high', reason: '手动映射', candidates: [] }
      : { confidence: 'low', reason: `手动映射指向不存在的样品 ${mapped}`, candidates: samples.map(sample => sample.local_id) };
  }
  const key = normalizeLabel(label);
  if (!key) return { confidence: 'low', reason: '空标签', candidates: [] };
  const exact = samples.filter(sample => [sample.local_id, sample.name, ...(sample.aliases ?? [])].some(value => normalizeLabel(value) === key));
  if (exact.length === 1) return { sampleId: exact[0].local_id, confidence: 'high', reason: '标签完全匹配', candidates: [] };
  if (exact.length > 1) return { confidence: 'low', reason: '多个样品标签相同', candidates: exact.map(sample => sample.local_id) };
  const contains = samples.filter(sample => [sample.local_id, sample.name].some(value => {
    const candidate = normalizeLabel(value);
    if (!candidate || Math.min(candidate.length, key.length) < 2) return false;
    return candidate.includes(key) || key.includes(candidate);
  }));
  if (contains.length === 1) return { sampleId: contains[0].local_id, confidence: 'medium', reason: '标签包含匹配，需复核', candidates: [] };
  return { confidence: 'low', reason: '没有匹配到记录样品', candidates: samples.map(sample => sample.local_id).slice(0, 8) };
}

function contextFromText(text: string): Record<string, string> {
  const context: Record<string, string> = {};
  const clean = (value: string) => value.replace(/\s+/g, ' ').trim();
  const light = /(\d{2,4})\s*w\s*(?:xe|xenon|hg|halogen)\s*lamp/i.exec(text)
    ?? /(am\s*1\.5g)/i.exec(text) ?? /(λ\s*[>≥]\s*\d{3}\s*nm)/i.exec(text);
  if (light) context.light_source = light[0].trim();
  const sacrificial = /(teoa|triethanolamine|methanol|ethanol|na2s|na2so3|lactic acid|乳酸|三乙醇胺|甲醇|乙醇)/i.exec(text);
  if (sacrificial) context.sacrificial_agent = sacrificial[0].trim();
  const electrolyte = /(\d+(?:\.\d+)?\s*m\s*(?:naoh|koh|h2so4|hcl|na2so4|nahco3)|(?:naoh|koh)\s*solution)/i.exec(text);
  if (electrolyte) context.electrolyte = clean(electrolyte[0]);
  const cocatalyst = /((?:pt|au|ag|nio|coox|cop|mos2)\s*(?:loading|deposited|photodeposited|cocatalyst)|\d+(?:\.\d+)?\s*wt%\s*(?:pt|au|ag))/i.exec(text);
  if (cocatalyst) context.cocatalyst = clean(cocatalyst[0]);
  const method = /(photocatalytic|photocatalysis|electrocatalytic|electrocatalysis|光催化|电催化)/i.exec(text);
  if (method) context.method = clean(method[0]);
  return context;
}

function extractContext(document: SourceDocument, pageNumber: number, aliases: string[]) {
  const page = document.pages.find(item => item.number === pageNumber) ?? document.pages[0];
  if (!page) return { context: {}, evidence: [] as Evidence[] };
  const sentences = page.text.split(/(?<=[.!?。！？])\s+|\n+/).map(item => item.trim()).filter(Boolean);
  const relevant = sentences.filter(sentence => aliases.some(alias => normalize(sentence).includes(normalize(alias)))
    || /photocatal|光催化|electrocatal|电催化/i.test(sentence));
  const context: Record<string, string> = {};
  for (const sentence of relevant) Object.assign(context, contextFromText(sentence));
  const evidence: Evidence[] = relevant.slice(0, 2).map(sentence => ({
    source_id: document.id, page: page.number, quote: truncate(sentence, 300), basis: 'page_text',
  }));
  return { context, evidence };
}

export interface ObservationCandidate {
  observation_id: string;
  paper_id: string;
  sample_id: string;
  metric: string;
  metric_label: string;
  value: number;
  uncertainty: ObservationUncertainty | null;
  unit: string | null;
  method: string | null;
  context: Record<string, string>;
  context_status: 'complete' | 'partial' | 'unknown';
  evidence: Evidence[];
  table: { source_id: string; page: number; index: number; row: number; header: string[] };
  matched_label: string;
  confidence: 'high' | 'medium' | 'low';
  warnings: string[];
  record_ref: RecordReference;
  /** Chemistry of the matched sample at extraction time, for later continuity checks. */
  sample_fingerprint: SampleFingerprint;
}

export interface ObservationExtraction {
  paper_id: string;
  metric: string;
  metric_label: string | null;
  tables_scanned: number;
  candidates: ObservationCandidate[];
  unmatched_labels: { label: string; reason: string; candidates: string[] }[];
  skipped: { label: string; value: string; reason: string }[];
  unresolved: string[];
  provenance: 'deterministic_analysis';
}

export interface ObservationFacetOptions {
  metric: string;
  samples?: string[];
  table_index?: number;
  sample_map?: Record<string, string>;
  /** Version the record was read from; defaults to the record's stored status. */
  version?: 'verified' | 'uncertain';
}

/**
 * Read one metric from all tables of the supplied sources. Rows that cannot be paired or
 * parsed are listed, never dropped silently.
 */
export function extractTableObservations(record: PublishedRecord, documents: SourceDocument[], options: ObservationFacetOptions): ObservationExtraction {
  const metric = resolveMetric(options.metric);
  const potential = requestedOverpotential(options.metric);
  const candidates: ObservationCandidate[] = [];
  const unmatched: ObservationExtraction['unmatched_labels'] = [];
  const skipped: ObservationExtraction['skipped'] = [];
  const unresolved: string[] = [];
  let tablesScanned = 0, tableIndex = 0, metricLabel: string | null = null;
  let ambiguousColumn = false;
  // Fingerprints are computed once per sample; a paper can list dozens of rows.
  const fingerprints = new Map<string, SampleFingerprint>();
  const fingerprintOf = (sampleId: string) => {
    const cached = fingerprints.get(sampleId);
    if (cached) return cached;
    const sample = record.draft.samples.find(item => item.local_id === sampleId);
    if (!sample) throw new Error(`样品不存在：${sampleId}`);
    const value = sampleFingerprint(sample);
    fingerprints.set(sampleId, value);
    return value;
  };

  for (const input of documents) {
    const original = record.sources.find(source => source.path === input.path && source.kind === input.kind);
    if (record.sources.length && !original) throw new Error('表格所在文件不属于当前记录的来源');
    if (original?.sha256 && input.sha256 !== original.sha256) throw new Error(`记录对应的来源已改变：${input.path}`);
    const document = original ? { ...input, id: original.id } : input;
    for (const page of document.pages) {
      const lines = (page.native_text ?? page.text).split(/\r?\n/u);
      const captions = lines.map((line, i) => /^\s*(?:Table|表)\s*[A-Z]?\d+[.:：]/iu.test(line) ? i : -1).filter(i => i >= 0);
      const cap = captions.length === 1 && page.tables?.length === 1 ? captions[0] : -1;
      const nextHeader = cap < 0 ? -1 : lines.findIndex((line, i) => i > cap && /^\s*(?:sample|catalyst|material|electrode|样品)/iu.test(line));
      const caption = cap < 0 ? '' : lines.slice(cap, nextHeader < 0 ? cap + 1 : Math.min(nextHeader, cap + 5)).join('\n');
      for (const table of page.tables ?? []) {
        const index = tableIndex++;
        if (options.table_index !== undefined && options.table_index !== index) continue;
        tablesScanned++;
        const rows = table.rows.map(row => row.map(cell => String(cell ?? '').trim()));
        let headerRow = -1, metricColumn = -1;
        let selected: ReturnType<typeof overpotentialColumn> = null;
        let inheritedHeader: string[] | null = null;
        for (let row = 0; row < rows.length && headerRow < 0; row++) {
          if (potential) {
            const grouped = reactionGroupedHeader(rows[row], rows[row + 1]);
            const headings = grouped ?? rows[row];
            if (headings.length < 2 || !headings.some(cell => /overpotential|过电位|η|eta\s*\d/iu.test(cell))) continue;
            const scope = reactionScope(caption + ' ' + headings.join(' '));
            const allowUnassigned = !scope && (!potential.reaction || options.metric === 'oer_overpotential');
            const matching = headings.map((cell, column) => ({ column, value: overpotentialColumn(cell, caption, potential, allowUnassigned) }))
              .filter(item => item.value);
            if (matching.length > 1) {
              ambiguousColumn = true;
              unresolved.push(`${document.id} p.${page.number} 表 ${index + 1} 有多个匹配过电位列（${matching.map(item => headings[item.column]).join('、')}），请明确反应、电流密度或端点。`);
              break;
            }
            if (matching.length === 1) {
              headerRow = row + Number(Boolean(grouped)); metricColumn = matching[0].column; selected = matching[0].value; inheritedHeader = grouped;
            } else if (grouped) row++;
          } else {
            const column = rows[row].findIndex(cell => metric.aliases.some(alias => normalize(cell).includes(normalize(alias))));
            if (column >= 0) { headerRow = row; metricColumn = column; }
          }
        }
        if (headerRow < 0) continue;
        const header = (inheritedHeader ?? rows[headerRow]).map(cell => cell.replace(/\s+/g, ' ').trim());
        metricLabel ??= header[metricColumn];
        const sampleColumn = header.findIndex(cell => /sample|catalyst|material|photocatalyst|electrode|样品|催化剂|材料|电极/i.test(cell));
        const nextCell = rows[headerRow + 1]?.[metricColumn];
        const unit = (potential ? selected?.unit : unitFromHeader(header[metricColumn]))
          ?? (nextCell && /^[\(\[（【].*[\)\]）】]$/.test(nextCell.trim()) ? unitFromHeader(nextCell) : null);
        const contextInfo = potential ? { context: {} as Record<string, string>, evidence: [] as Evidence[] }
          : extractContext(document, page.number, metric.aliases);
        if (inheritedHeader) contextInfo.evidence.push({ source_id: document.id, page: page.number, location: `table ${index + 1} grouped headers`,
          quote: rows.slice(headerRow - 1, headerRow + 1).map(cells => cells.join(' | ')).join('\n'), basis: 'page_text' });
        const tableScope = reactionScope(caption + ' ' + header.join(' '));
        if (selected && caption && (tableScope !== 'mixed' || reactionScope(caption))) {
          const parts = reactionScope(caption) === 'mixed' ? caption.split(/(?<=\.)\s+|[;；。]/u)
            .filter(part => !!selected!.reaction && reactionScope(part) === selected!.reaction) : [caption];
          for (const part of parts) {
            Object.assign(contextInfo.context, contextFromText(part));
            for (const field of electrochemicalProtocol(part)) contextInfo.context[field.key] = field.value;
            contextInfo.evidence.push({ source_id: document.id, page: page.number, location: `table ${index + 1} caption`, quote: truncate(part.trim(), 400), basis: 'page_text' });
          }
        }
        const replicateColumn = header.findIndex(cell => /^(?:n|replicates?|number of replicates|重复次数)$/i.test(cell));
        const tableNotes: Evidence[] = [];
        for (let row = headerRow + 1; row < rows.length; row++) {
          const populated = rows[row].filter(Boolean);
          const note = populated[0];
          if (populated.length !== 1 || !/^(?:(?:all )?(?:values|data|results) (?:are|were|represent)\b|(?:表中|所有)?数据(?:均|以))/i.test(note)
            || !/±|\+\/-|\bn\s*=|replicates?|standard|confidence|标准差|标准误|置信区间/i.test(note)
            || /\b(?:except|only|column|row|for)\b|仅|除外/i.test(note)) continue;
          tableNotes.push({ source_id: document.id, page: page.number, location: `table ${index + 1} row ${row + 1}`, quote: note, basis: 'page_text' });
        }

        for (let row = headerRow + 1; row < rows.length; row++) {
          const cells = rows[row];
          const sampleLabel = cells[sampleColumn >= 0 ? sampleColumn : 0] ?? '';
          if (!sampleLabel) continue;
          const sourceNotes = [...tableNotes];
          const count = cells[replicateColumn];
          if (replicateColumn >= 0 && /^\d+$/.test(count ?? '')) {
            sourceNotes.push({ source_id: document.id, page: page.number, location: `table ${index + 1} row ${row + 1} column ${replicateColumn + 1}`,
              quote: [header[replicateColumn], count].join(' | '), basis: 'page_text' });
          }
          const rawValue = cells[metricColumn] ?? '';
          const multiple = potential && /\d\s*(?:[–—~\/]|-(?!\s*$)|\bto\b)\s*[+-]?\d/iu.test(rawValue.replace(/[eE][+-]\d+/gu, ''));
          const parsed = multiple ? null : parseObservationCell(rawValue, unit, [
            header[metricColumn], ...tableNotes.map(note => note.quote), ...(count && /^\d+$/.test(count) ? ['n = ' + count] : []),
          ]);
          if (!parsed) {
            if (cells[metricColumn]) skipped.push({ label: sampleLabel, value: cells[metricColumn], reason: '数值缺失或不可解析' });
            continue;
          }
          const match = matchSample(sampleLabel, record, options.sample_map ?? {});
          if (!match.sampleId) {
            unmatched.push({ label: sampleLabel, reason: match.reason, candidates: match.candidates });
            continue;
          }
          if (options.samples?.length && !options.samples.includes(match.sampleId)) continue;
          // A "conditions" column is measurement context even when the caption says nothing.
          const conditionText = cells.filter((_, column) => column !== (sampleColumn >= 0 ? sampleColumn : 0) && column !== metricColumn).join(' ');
          const context: Record<string, string> = { ...contextInfo.context };
          if (!potential) Object.assign(context, contextFromText(`${sampleLabel} ${conditionText}`));
          else {
            if (tableScope !== 'mixed') Object.assign(context, contextFromText(sampleLabel));
            for (const [i, fieldHeader] of header.entries()) {
              if (i === sampleColumn || i === metricColumn || /overpotential|过电位|η|eta\s*\d/iu.test(fieldHeader)) continue;
              const scope = reactionScope(fieldHeader);
              if (scope ? scope !== selected?.reaction : tableScope === 'mixed') continue;
              const field = protocolColumn(fieldHeader, cells[i] ?? '');
              if (field) {
                context[field.key] = field.value;
                sourceNotes.push({ source_id: document.id, page: page.number, location: `table ${index + 1} row ${row + 1} column ${i + 1}`,
                  quote: [fieldHeader, cells[i]].join(' | '), basis: 'page_text' });
              }
            }
            if (selected?.current) context.current_density = selected.current + ' mA cm^-2';
            if (selected?.reaction) for (const field of electrochemicalProtocol(selected.label, true)) context[field.key] = field.value;
          }
          const contextStatus: ObservationCandidate['context_status'] = Object.keys(context).length >= 2 ? 'complete'
            : Object.keys(context).length === 1 ? 'partial' : 'unknown';
          if (selected?.reaction) context.reaction = selected.reaction;
          if (selected?.density) context.endpoint = selected.endpoint;
          const evidence: Evidence[] = [{
            source_id: document.id, page: page.number,
            quote: truncate([sampleLabel, header[metricColumn], cells[metricColumn]].filter(Boolean).join(' | '), 400),
            location: `table ${index + 1} row ${row + 1} column ${metricColumn + 1}`,
            basis: 'page_text',
          }, ...(parsed.uncertainty || potential ? sourceNotes : []), ...contextInfo.evidence];
          candidates.push({
            observation_id: newId('obs'), paper_id: record.paper.paper_id, sample_id: match.sampleId,
            metric: selected && !selected.reaction ? 'overpotential' : metric.key, metric_label: header[metricColumn], value: parsed.value, unit, uncertainty: parsed.uncertainty,
            method: context.method ?? null, context, context_status: contextStatus,
            evidence, table: { source_id: document.id, page: page.number, index, row: row + 1, header },
            matched_label: sampleLabel, confidence: match.confidence,
            warnings: [
              ...(parsed.note ? [parsed.note] : []),
              ...(selected && !selected.reaction ? ['原表未指明反应，该观察只登记为过电位'] : []),
              ...(unit ? [] : ['未解析出单位']),
              ...(match.confidence === 'high' ? [] : [match.reason]),
            ],
            record_ref: {
              paper_id: record.paper.paper_id,
              version: options.version ?? (record.verification_status === 'uncertain' ? 'uncertain' : 'verified'),
              revision: record.revision, verified_at: record.verified_at,
            },
            sample_fingerprint: fingerprintOf(match.sampleId),
          });
        }
      }
    }
  }

  if (!tablesScanned) unresolved.push('提供的来源中没有可读取的表格；需要 Python/pdfplumber 表格提取或原件不可用');
  else if (!metricLabel && !ambiguousColumn) unresolved.push(`未在任何表格中找到指标列「${options.metric}」`);
  if (metricLabel && !candidates.length) unresolved.push('找到指标列，但没有可配对的数据行；检查样品标签或表格结构');
  if (candidates.some(candidate => candidate.context_status === 'unknown')) unresolved.push('部分观察未从页面文字中取得测量条件；差值只能作为数值参考');

  return {
    paper_id: record.paper.paper_id, metric: metric.key, metric_label: metricLabel,
    tables_scanned: tablesScanned, candidates, unmatched_labels: unmatched, skipped,
    unresolved: [...new Set(unresolved)], provenance: 'deterministic_analysis',
  };
}

/** Convert a candidate into the stored observation shape, keeping the version binding. */
export function toObservation(candidate: ObservationCandidate): Observation {
  return {
    observation_id: candidate.observation_id, paper_id: candidate.paper_id, sample_id: candidate.sample_id,
    metric: candidate.metric, value: candidate.value, unit: candidate.unit, uncertainty: candidate.uncertainty, method: candidate.method,
    context: candidate.context, evidence: candidate.evidence, provenance: 'source_reported',
    record_ref: candidate.record_ref, sample_fingerprint: candidate.sample_fingerprint, created_at: nowIso(),
  };
}
