import { createHash } from 'node:crypto';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { readPaperFile, readSources } from '../distillation/documents.ts';
import type { Evidence, SourceDocument } from '../distillation/schema.ts';
import type { ExperimentStore, PublishedRecord, RecordReference } from '../distillation/store.ts';
import { recordRef, resolveSample, targetSamples } from './adapters/preparation-reader.ts';
import { parseObservationCell, resolveMetric } from './facets/observations.ts';
import { electrochemicalProtocol, overpotentialColumn, protocolColumn, reactionGroupedHeader, reactionScope, requestedOverpotential } from './electrochemistry.ts';
import type { ObservationUncertainty } from './store.ts';
import { analyzeSampleSeries, type SeriesContrast } from './study-design.ts';

type Page = SourceDocument['pages'][number];
type Version = RecordReference['version'];
type Sample = PublishedRecord['draft']['samples'][number];

export interface InvestigationEvidenceInput {
  paper_id: string;
  metric: string;
  samples?: string[];
  record_ref?: RecordReference;
}

export interface InvestigationObservation {
  sample_id: string;
  metric_label: string;
  endpoint: string;
  raw_value: string;
  value: number;
  unit: string;
  uncertainty: ObservationUncertainty | null;
  context: Record<string, string>;
  evidence: Evidence[];
  conflicts: Evidence[];
  record_ref: RecordReference;
  source_id: string;
  page: number;
  table: string;
}

export interface InvestigationContrast {
  control: string;
  treatment: string;
  metric_label: string;
  unit: string | null;
  varied: SeriesContrast['varied'];
  held_constant: SeriesContrast['held_constant'];
  unreported: SeriesContrast['unreported'];
  not_aligned: SeriesContrast['not_aligned'];
  confounded: boolean;
  comparable: boolean;
  raw_delta: number | null;
  delta: number | null;
  assessment: { status: string; explanation: string };
}

export interface InvestigationEvidence {
  paper_id: string;
  metric: string;
  record_ref: RecordReference;
  sample_ids: string[];
  sources: { id: string; path: string; kind: string; sha256: string | null; pages_read: number; digest_note: string;
    evidence_pages: number[]; record_digest_status: 'matched' | 'legacy_unpinned' | 'unavailable' }[];
  observations: InvestigationObservation[];
  contrasts: InvestigationContrast[];
  gaps: string[];
  counterevidence: string[];
  next_actions: string[];
}

const clean = (s: string) => s.normalize('NFKC').replace(/[−–]/g, '-').replace(/\s+/gu, ' ').trim();
const identity = (s: string) => clean(s).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const number = String.raw`[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?`;
const scalar = `${number}(?:\\s*[×x]\\s*10\\s*\\^?\\s*[+-]?\\d+)?`;
const numericCell = new RegExp(`^(?:${scalar}(?:\\s*±\\s*${scalar}\\s*%?)?|\\(\\s*${number}\\s*±\\s*${number}\\s*\\)\\s*[×x]\\s*10\\s*\\^?\\s*[+-]?\\d+)$`, 'iu');
const methodPattern = /\bLSV\b|linear\s*sweep\s*voltammetry/iu;
const tableIdPattern = /^\s*(?:Table|表)\s*([A-Za-z]?\d+)\s*[.:：]/iu;
const sampleHeader = /^(?:(?:photo|electro)?catalyst|sample|material|electrode|specimen|样品|材料|催化剂|电极)(?:\s*(?:id|name|label|编号))?s?$/iu;
const sentences = (text: string) => clean(text).split(/(?<!\bvs\.)(?<=\.)\s+|(?<=[!?。;；])\s*/iu).filter(Boolean);

function requestedMetric(metric: string) {
  const label = clean(metric);
  if (!label) throw new Error('研究指标不能为空');
  return { label, potential: requestedOverpotential(label, 'OER'), aliases: resolveMetric(label).aliases };
}
type Metric = ReturnType<typeof requestedMetric>;

function measurementColumn(header: string, metric: Metric, scope: string) {
  const label = clean(header);
  if (metric.potential) {
    const column = overpotentialColumn(label, scope, metric.potential);
    return column?.unit ? { ...column, unit: column.unit } : null;
  }
  if (!metric.aliases.some(alias => clean(label).toLowerCase().includes(clean(alias).toLowerCase()))) return null;
  const unit = [...label.matchAll(/[[(]([^()[\]]+)[)\]]/g)].at(-1)?.[1] ?? (label.includes('%') ? '%' : null);
  return unit ? { label, unit: clean(unit), density: undefined, current: undefined, reaction: undefined, endpoint: clean(metric.label) } : null;
}

interface EvidenceTable {
  header: string[];
  rows: { cells: string[]; quote: string }[];
  rawHeader: string;
  caption: string;
  name: string;
}

function lastCaption(lines: string[], end: number) {
  for (let i = end - 1; i >= Math.max(0, end - 14); i--) {
    if (tableIdPattern.test(lines[i])) return lines.slice(i, end).join('\n').trim();
  }
  return '';
}

function tableName(caption: string, index: number) {
  const id = tableIdPattern.exec(caption)?.[1];
  return id ? `Table ${id}` : `table #${index + 1}`;
}

function structuredTables(page: Page): EvidenceTable[] {
  const lines = (page.native_text ?? page.text).split(/\r?\n/);
  const captions = lines.map((line, i) => tableIdPattern.test(line) ? i : -1).filter(i => i >= 0);
  const tables: EvidenceTable[] = [];
  for (const [index, table] of (page.tables ?? []).entries()) {
    const grid = table.rows.map(row => row.map(cell => String(cell ?? '').trim()));
    const start = grid.findIndex(row => row.some(cell => sampleHeader.test(clean(cell))));
    if (start < 0) continue;
    const grouped = reactionGroupedHeader(grid[start], grid[start + 1]);
    const first = grouped ?? grid[start];
    const unitRow = grid[start + (grouped ? 2 : 1)];
    const separateUnits = unitRow && unitRow.some(Boolean) && unitRow.every(cell => !cell || /^[[(].*[)\]]$/.test(cell));
    const header = first.map((cell, i) => [cell, separateUnits ? unitRow[i] : ''].filter(Boolean).join(' '));
    // Associate a caption only when the mapping is unambiguous. Multiple unmatched captions
    // on a page cannot establish the reaction or measurement protocol of this table.
    const c = captions.length === 1 && page.tables?.length === 1 ? captions[0] : -1;
    const end = c < 0 ? -1 : lines.findIndex((line, i) => i > c && (/^\s*(?:sample|catalyst|material|electrode|样品)/iu.test(line) || tableIdPattern.test(line)));
    const caption = c < 0 ? '' : lines.slice(c, end < 0 ? c + 1 : Math.min(end, c + 5)).join('\n').trim();
    const depth = 1 + Number(Boolean(grouped)) + Number(Boolean(separateUnits));
    tables.push({ header, rawHeader: grid.slice(start, start + depth).map(r => r.join(' | ')).join('\n'),
      caption, name: tableName(caption, index), rows: grid.slice(start + depth).map(cells => ({ cells, quote: cells.join(' | ') })) });
  }
  return tables;
}

/** Accept a borderless table only if its header accounts for every numeric column. */
function textTables(page: Page): EvidenceTable[] {
  if (page.extraction_method === 'tesseract') return [];
  const lines = (page.native_text ?? page.layout_text ?? page.text).split(/\r?\n/);
  const tables: EvidenceTable[] = [];
  for (let i = 0; i < lines.length; i++) {
    const head = /^\s*(Sample|Catalyst|Material|Electrode|样品)\s+(.+)$/iu.exec(lines[i]);
    if (!head) continue;
    const caption = lastCaption(lines, i);
    if (!caption) continue;
    const columns = [...head[2].matchAll(/([^()[\]]+?)\s*(?:\[([^\]]+)\]|\(([^)]+)\))/g)];
    if (!columns.length || columns.length > 20 || columns.map(x => x[0]).join('') !== head[2].trimEnd()) continue;
    const header = [head[1], ...columns.map(column => column[0].trim())];
    const cell = `(?:[<>≤≥~≈]?\\s*${number}(?:\\s*±\\s*${number})?|[-–—]|n\\.?r\\.?|n/a)`;
    const linePattern = new RegExp(`^(.+?)${columns.map(() => `\\s+(${cell})`).join('')}$`, 'iu');
    const rows: EvidenceTable['rows'] = [];
    for (let j = i + 1; j < lines.length; j++) {
      if (!lines[j].trim()) continue;
      const m = linePattern.exec(lines[j].trim());
      if (!m) break;
      rows.push({ cells: m.slice(1), quote: lines[j].trim() });
    }
    if (rows.length) tables.push({ header, rawHeader: lines[i].trim(), rows, caption, name: tableName(caption, tables.length) });
  }
  return tables;
}

function nameIndex(samples: Sample[]) {
  const byLabel = new Map<string, Set<string>>();
  for (const sample of samples) {
    for (const label of [sample.local_id, sample.name, ...(sample.aliases ?? [])]) {
      const key = identity(label);
      if (!key) continue;
      const ids = byLabel.get(key) ?? new Set<string>();
      ids.add(sample.local_id); byLabel.set(key, ids);
    }
  }
  return (label: string): string | null => {
    const ids = byLabel.get(identity(label));
    return ids?.size === 1 ? [...ids][0] : null;
  };
}

function sourceQuote(doc: SourceDocument, page: number, location: string, quote: string): Evidence {
  return { source_id: doc.id, page, location, quote: quote.trim().slice(0, 1600), basis: 'page_text' };
}

function protocol(doc: SourceDocument, page: Page, table: EvidenceTable, metric: Metric) {
  const passages: { text: string; page: number; boundReaction?: string }[] = [];
  if (table.caption) passages.push({ text: table.caption, page: page.number });
  for (const row of table.rows) {
    const cells = row.cells.filter(cell => cell.trim());
    if (cells.length !== 1) continue;
    const text = cells[0].replace(/^\s*(?:notes?|注)\s*[:：.]\s*/iu, '');
    if (/^(?:all (?:electrochemical )?(?:measurements|experiments|samples|potentials|currents)|for all (?:measurements|samples)|(?:for (?:the )?)?(?:HER|OER)\s+(?:measurements|tests|experiments)|所有(?:测量|样品|实验))/iu.test(text) &&
        !/\b(?:except|only|excluding)\b|除外|仅/iu.test(text)) passages.push({ text, page:page.number });
  }
  const tableId = tableIdPattern.exec(table.caption)?.[1];
  if (!tableId) return passages;
  const reference = new RegExp(`(?:Table|表)\\s*${tableId}\\b`, 'iu');
  for (const other of doc.pages) {
    if (other.extraction_method === 'tesseract') continue;
    const parts = sentences(other.native_text ?? other.text);
    for (const [index, anchor] of parts.entries()) {
      const reaction = metric.potential?.reaction;
      if (!reaction || !reference.test(anchor) || !/overpotential|过电位|η/iu.test(anchor) ||
          !methodPattern.test(anchor) || reactionScope(anchor) !== reaction) continue;
      const related = [anchor];
      for (let i = index - 1; i >= Math.max(0, index - 13); i--) {
        const part = parts[i], scope = reactionScope(part);
        if (/(?:Table|Figure|Fig\.|表|图)\s*[A-Za-z]?\d|chronopotentiometr|impedance spectroscopy/iu.test(part)) break;
        if (scope && scope !== reaction) {
          // A definition or elementary reaction comparison is not a competing experiment.
          if (/thermodynamic|reverse (?:electrochemical )?reaction|complementary reaction/iu.test(part)) {
            if (scope === 'mixed') continue;
            break;
          }
          while (related.length > 1 && reactionScope(related[0]) !== reaction) related.shift();
          break;
        }
        related.unshift(part);
      }
      for (const text of related) if (!passages.some(p => p.page === other.number && p.text === text))
        passages.push({ text, page: other.number, boundReaction: reaction });
    }
  }
  return passages;
}

function localContext(doc: SourceDocument, page: Page, table: EvidenceTable, endpoint: NonNullable<ReturnType<typeof measurementColumn>>, passages: ReturnType<typeof protocol>) {
  const context: Record<string, string> = {};
  const evidence: Evidence[] = [];
  const measurements = new Map<string, Map<string, Evidence>>();
  const add = (key: string, value: string, raw: string, number: number) => {
    const values = measurements.get(key) ?? new Map<string, Evidence>();
    values.set(value, sourceQuote(doc, number, `${table.name} · ${key}`, raw));
    measurements.set(key, values);
  };
  const scoped = passages.flatMap(p => endpoint.reaction && reactionScope(p.text) === 'mixed'
    ? sentences(p.text).filter(s => reactionScope(s) === endpoint.reaction).map(text => ({ ...p, text })) : [p]);
  const mixed = reactionScope(table.caption + ' ' + table.header.join(' ')) === 'mixed';
  for (const passage of scoped) {
    const p = clean(passage.text);
    const scope = reactionScope(p);
    if (endpoint.reaction && scope && scope !== endpoint.reaction) continue;
    if (endpoint.reaction && mixed && !scope && passage.boundReaction !== endpoint.reaction &&
        !/^(?:for all|all (?:electrochemical )?(?:measurements|experiments|samples|potentials|currents)|所有(?:测量|样品|实验))/iu.test(p)) continue;
    const near = (match: RegExpExecArray) => p.slice(Math.max(0, match.index - 40), Math.min(p.length, match.index + match[0].length + 45));
    if (endpoint.reaction) for (const field of electrochemicalProtocol(p)) add(field.key, field.value, field.quote, passage.page);
    const method = methodPattern.exec(p);
    if (method) add('method', 'LSV', near(method), passage.page);
    const light = /\b\d{2,4}\s*W\s*(?:Xe|xenon|Hg|halogen)\s*lamp\b/iu.exec(p);
    const photocatalysis = /photocatalytic|photocatalysis|光催化/iu.exec(p);
    if (photocatalysis) add('method', 'photocatalytic', near(photocatalysis), passage.page);
    if (light) add('light_source', light[0], near(light), passage.page);
    const sacrificial = /\b(?:TEOA|triethanolamine|methanol|ethanol)\b.{0,30}sacrificial|sacrificial.{0,30}\b(?:TEOA|triethanolamine|methanol|ethanol)\b/iu.exec(p);
    if (sacrificial) add('sacrificial_agent', sacrificial[0], near(sacrificial), passage.page);
    const salts = /\b(?:(\d+(?:\.\d+)?)\s*M\s*(KOH|NaOH|H2SO4|Na2SO4)\b|(KOH|NaOH|H2SO4|Na2SO4)\s*\(\s*(\d+(?:\.\d+)?)\s*M\b)/giu;
    for (const salt of p.matchAll(salts)) add('electrolyte', `${Number(salt[1] ?? salt[4])} M ${(salt[2] ?? salt[3]).toUpperCase()}`, near(salt), passage.page);
    if (endpoint.density) {
      // A paired definition binds each subscript to the corresponding current density.
      const definitions = /(?<![\d.+-])([+-]?\d+(?:\.\d+)?)\s*(?:and|,|、)\s*([+-]?\d+(?:\.\d+)?)\s*mA\s*\/?\s*cm\s*[-^\s]*2\s*[,，]?[^.;]{0,65}?(?:η|eta)\s*(\d+)\s*(?:and|,|、)\s*(?:η|eta)\s*(\d+)\s*,?\s*respectively/giu;
      for (const d of p.matchAll(definitions)) {
        if (Math.abs(Number(d[1])) !== Number(d[3]) || Math.abs(Number(d[2])) !== Number(d[4])) continue;
        const actual = d[3] === endpoint.density ? d[1] : d[4] === endpoint.density ? d[2] : undefined;
        if (actual) add('current_density', `${actual} mA cm^-2`, near(d), passage.page);
      }
    }
  }
  if (endpoint.reaction) context.reaction = endpoint.reaction;
  if (endpoint.reaction) for (const field of electrochemicalProtocol(endpoint.label, true)) add(field.key, field.value, endpoint.label, page.number);
  if (endpoint.current) add('current_density', `${endpoint.current} mA cm^-2`, table.rawHeader, page.number);
  for (const [key, values] of measurements) {
    if (values.size !== 1) continue;
    const [value, ev] = [...values][0]; context[key] = value; evidence.push(ev);
  }
  return { context, evidence };
}

function selectedSamples(record: PublishedRecord, requested?: string[]) {
  const ids = requested?.length ? requested : targetSamples(record).map(sample => sample.local_id);
  if (new Set(ids).size !== ids.length) throw new Error('研究样品不能重复');
  for (const id of ids) if (!record.draft.samples.some(s => s.local_id === id)) throw new Error(`该论文修订中没有样品：${id}`);
  return [...ids];
}

function extractRows(record: PublishedRecord, doc: SourceDocument, page: Page, table: EvidenceTable, metric: Metric, result: InvestigationEvidence) {
  const resolveName = nameIndex(record.draft.samples);
  const sampleColumns = table.header.map((label, index) => sampleHeader.test(clean(label)) ? index : -1).filter(i => i >= 0);
  if (!sampleColumns.length || sampleColumns.length > 2) return;
  // Publication comparison tables can reuse the same formula across independent papers.
  if (table.header.some(h => /^(?:ref\.?|refs\.?|reference|references|文献)$/i.test(clean(h))) ||
      /literature|previously reported|prior studies|文献对比/i.test(table.caption)) return;
  const passages = protocol(doc, page, table, metric);
  const replicateIndex = table.header.findIndex(header => /^(?:n|replicates?|number of replicates|重复次数)$/iu.test(header.trim()));
  const generalStatistics = table.caption.split(/[。;]|\.\s+/u).filter(note =>
    /^(?:all (?:values|results|data)|所有数据)/iu.test(note.trim()) && !/except|only|column|row|仅|除外/iu.test(note));
  const scope = table.caption;
  const columns = table.header.map((header, index) => ({ index, endpoint: measurementColumn(header, metric, scope) }))
    .filter(item => !!item.endpoint).map(({ index, endpoint }) => ({ index, endpoint: endpoint!, ...localContext(doc, page, table, endpoint!, passages) }));
  if (!columns.length) return;
  const tableScope = reactionScope(table.caption + ' ' + table.header.join(' '));
  const contextualColumns = table.header.map((header, index) => ({ header, index })).filter(({ header, index }) =>
    !sampleColumns.includes(index) && !columns.some(c => c.index === index) &&
    !/overpotential|过电位|η|eta\s*\d/iu.test(header) &&
    (protocolColumn(header, 'x') || /condition|atmosphere|temperature|light source|条件/iu.test(header)));
  let group = '', groupQuote = '';
  for (const row of table.rows) {
    const [a, b] = sampleColumns;
    const primary = row.cells[a]?.trim() ?? '';
    const suffix = b === undefined ? '' : row.cells[b]?.trim() ?? '';
    let id: string | null;
    if (b !== undefined) {
      if (primary) { group = primary; groupQuote = row.quote; }
      id = suffix && group ? resolveName(group + suffix) : resolveName(primary || suffix);
      if (!id && primary && suffix && resolveName(suffix) && identity(suffix).startsWith(identity(primary))) id = resolveName(suffix);
    } else {
      const pieces = primary.split(/\s+/u);
      id = resolveName(primary);
      if (pieces.length > 1) {
        // The first row of a merged label contains a material stem and a compact sample code.
        // Only propagate the stem when their exact combination resolves to a record identity.
        const stem = pieces.slice(0, -1).join(' ');
        group = id ? stem : '';
        groupQuote = id ? row.quote : '';
      } else if (!id && group) id = resolveName(group + primary);
      else if (id) { group = ''; groupQuote = ''; }
    }
    if (!id) {
      group = ''; groupQuote = '';
      if (/[;&]|\b(?:and|or)\b|\//iu.test(primary + suffix))
        result.gaps.push(`${doc.id} p.${page.number} ${table.name} 的样品栏“${primary} ${suffix}”无法唯一绑定到一个样品。`);
      continue;
    }
    if (!result.sample_ids.includes(id)) continue;
    for (const col of columns) {
      const raw = row.cells[col.index]?.trim() ?? '';
      const replicates = row.cells[replicateIndex]?.trim();
      const notes = [col.endpoint.label, ...generalStatistics];
      if (replicates && /^\d+$/.test(replicates)) notes.push(`n=${replicates}`);
      const parsed = numericCell.test(clean(raw).replace(/\+\s*\/\s*-/gu, '±')) ? parseObservationCell(raw, col.endpoint.unit, notes) : null;
      if (row.cells.length !== table.header.length || !parsed || (parsed.uncertainty && parsed.uncertainty.value === null)) {
        result.gaps.push(`${doc.id} p.${page.number} ${id} 的 ${col.endpoint.label} 单元格“${raw}”无法确认为定值及其不确定度。`);
        continue;
      }
      const loc = `${table.name} · ${col.endpoint.label} · ${id}`;
      const evidence = [sourceQuote(doc, page.number, loc, row.quote), sourceQuote(doc, page.number, `${table.name} 表头`, table.rawHeader)];
      if (groupQuote && groupQuote !== row.quote) evidence.push(sourceQuote(doc, page.number, `${table.name} 合并样品栏起始行`, groupQuote));
      if (table.caption) evidence.push(sourceQuote(doc, page.number, `${table.name} 表注`, table.caption));
      const context = { ...col.context };
      const rowFields = new Map<string, Set<string>>();
      for (const { header, index } of contextualColumns) {
        const scope = reactionScope(header);
        if (col.endpoint.reaction && (scope ? scope !== col.endpoint.reaction : tableScope === 'mixed')) continue;
        const value = clean(row.cells[index] ?? '');
        const field = protocolColumn(header, value);
        const key = field?.key ?? `row:${clean(header)}`;
        const values = rowFields.get(key) ?? new Set<string>();
        values.add(field?.value ?? value);
        rowFields.set(key, values);
        if (field) evidence.push(sourceQuote(doc, page.number, `${table.name} · ${field.key} · ${id}`, [header, row.cells[index]].join(' | ')));
      }
      for (const [key, values] of rowFields) {
        if (values.size === 1) context[key] = [...values][0];
        else { delete context[key]; result.gaps.push(`${doc.id} p.${page.number} ${id} 的 ${key} 含互不一致的同组条件。`); }
      }
      result.observations.push({ sample_id: id, metric_label: col.endpoint.label, endpoint: col.endpoint.endpoint,
        value: parsed.value, raw_value: raw, uncertainty: parsed.uncertainty,
        unit: col.endpoint.unit, context, evidence: [...evidence, ...col.evidence], conflicts: [],
        source_id: doc.id, page: page.number, table: table.name, record_ref: result.record_ref });
    }
  }
}

/** Shift the reported decimal exponent to the table unit before converting it to a JS number. */
function potentialInUnit(raw: string, from: string, to: string): number {
  const [mantissa, exponent = '0'] = raw.toLowerCase().split('e');
  const shift = from === to ? 0 : from === 'V' ? 3 : -3;
  return Number(mantissa + 'e' + (Number(exponent) + shift));
}

/** Compare only a named sample and the same reaction and η subscript, within the source document. */
function checkProse(record: PublishedRecord, doc: SourceDocument, result: InvestigationEvidence) {
  const subjectPatterns = record.draft.samples.map(s => ({
    id: s.local_id,
    patterns: [s.local_id, s.name, ...(s.aliases ?? [])].map(identity).filter(Boolean).map(key =>
      new RegExp(`(?:^|[^\\p{L}\\p{N}])${[...key].join('[\\s_-]*')}[\\s(,：:]*(?:(?:with|has|showed|exhibited)(?:\\s+an?)?\\s*)?$`, 'iu')),
  }));
  for (const page of doc.pages) {
    if (page.extraction_method === 'tesseract') continue;
    const text = clean(page.native_text ?? page.text);
    const expression = new RegExp(`(?<![Δ∆])(?:η|eta)\\s*[_-]?\\s*(\\d+)(?:\\s*(?:=|of|was|:)\\s*|\\s+)(${number})\\s*(mV|V)\\b`, 'giu');
    for (const m of text.matchAll(expression)) {
      const prefix = text.slice(Math.max(0, m.index! - 95), m.index);
      if (/[Δ∆]\s*$/u.test(prefix) || !['V', 'mV'].includes(m[3]) || !Number.isFinite(Number(m[2]))) continue;
      const previous = sentences(text.slice(0, m.index)), following = sentences(text.slice(m.index! + m[0].length))[0] ?? '';
      const current = (previous.pop() ?? '') + ' ' + m[0] + ' ' + following;
      const reaction = reactionScope(current) ?? previous.slice(-3).reverse().map(reactionScope).find(Boolean);
      if (reaction !== 'OER' && reaction !== 'HER') continue;
      const matches = subjectPatterns.filter(s => s.patterns.some(p => p.test(prefix)));
      if (matches.length !== 1) continue;
      const sample = matches[0].id;
      for (const row of result.observations.filter(row => row.context.reaction === reaction && row.source_id === doc.id &&
          row.sample_id === sample && row.endpoint === `η${m[1]}` && ['V', 'mV'].includes(row.unit) &&
          row.value !== potentialInUnit(m[2], m[3], row.unit))) {
        const e = sourceQuote(doc, page.number, `${sample} · ${row.endpoint} 正文`, prefix + m[0]);
        if (!row.conflicts.some(other => other.page === page.number && other.quote === e.quote)) row.conflicts.push(e);
        result.counterevidence.push(`${sample} 的 ${row.endpoint} 在 ${doc.id} p.${row.page} ${row.table} 为 ${row.raw_value} ${row.unit}，p.${page.number} 正文报告 ${m[2]} ${m[3]}。保留两处报告并复核。`);
      }
    }
  }
}

function compareEndpoint(control: string, contrast: SeriesContrast, metric: Metric, endpoint: string, result: InvestigationEvidence) {
  const pair = [control, contrast.sample_id].map(sample => result.observations.filter(row => row.sample_id === sample && row.endpoint === endpoint));
  const [a, b] = pair.map(rows => rows.length === 1 ? rows[0] : null);
  const rawDelta = a && b && a.unit === b.unit ? Number((b.value - a.value).toPrecision(12)) : null;
  let reason = '';
  if (!a || !b) reason = pair.some(rows => rows.length > 1) ? '同一样品和端点有多个表格数值，需要明确配对。' : '没有配齐两个样品的同端点原文数值。';
  else if (rawDelta === null) reason = '两行的报告单位不一致。';
  else if (a.conflicts.length || b.conflicts.length) reason = '正文与表格冲突，需要复核。';
  else if (a.source_id !== b.source_id || a.page !== b.page || a.table !== b.table) reason = '两行来自不同表格，尚未核实同一测量协议。';
  else {
    const fields = new Set([...Object.keys(a.context), ...Object.keys(b.context)]);
    if ([...fields].some(key => !a.context[key] || a.context[key] !== b.context[key])) reason = '两行的测量条件不一致或含空项。';
    else if (metric.potential && (!a.context.reaction || !a.context.method || !a.context.electrolyte || !a.context.current_density))
      reason = '未同时绑定反应、测量方法、电解液和电流密度。';
    else if (!metric.potential && (!a.context.method || !Object.keys(a.context).some(key => key !== 'method')))
      reason = '测量方法和条件尚未在原文中配齐。';
  }
  const comparable = !reason;
  let assessment = { ...contrast.assessment };
  if (!contrast.confounded && !contrast.unreported.length && !contrast.not_aligned.length && contrast.varied.length) {
    assessment = comparable
      ? { status: 'single_variable_contrast', explanation: '已报告制备字段中只有一个发生变化，性能数值可按同一表格协议描述性比较。' }
      : { status: 'measurement_not_comparable', explanation: reason };
  }
  if (reason && !assessment.explanation.includes(reason)) assessment.explanation += ` ${reason}`;
  if (a?.uncertainty != null || b?.uncertainty != null) assessment.explanation += ' 差值使用报告中心值，单元格误差保留在各自观测中。';
  result.contrasts.push({ control, treatment: contrast.sample_id, metric_label: endpoint, unit: a?.unit ?? b?.unit ?? null,
    varied: contrast.varied, held_constant: contrast.held_constant, unreported: contrast.unreported, not_aligned: contrast.not_aligned,
    confounded: contrast.confounded, comparable, raw_delta: rawDelta, delta: comparable ? rawDelta : null, assessment });
}

function buildContrasts(record: PublishedRecord, version: Version, metric: Metric, result: InvestigationEvidence) {
  if (result.sample_ids.length < 2) return;
  const n = result.sample_ids.length, totalPairs = n * (n - 1) / 2, pairBudget = 120;
  let remaining = pairBudget;
  if (totalPairs > pairBudget) result.gaps.push(`本次按输入样品顺序比较前 ${pairBudget}/${totalPairs} 对；指定两个样品可单独分析其对照。`);
  const endpoints = new Set(result.observations.map(row => row.endpoint));
  if (!endpoints.size) endpoints.add(metric.label);
  for (let i = 0; i < n - 1 && remaining > 0; i++) {
    const group = result.sample_ids.slice(i, i + 1 + remaining);
    const design = analyzeSampleSeries(record, version, null, { control: group[0], samples: group });
    remaining -= design.contrasts.length;
    if (design.series.basis !== 'shared_preparation') result.gaps.push(design.unresolved[0]);
    for (const contrast of design.contrasts) {
      if (contrast.confounded) result.counterevidence.push(`${design.control} 与 ${contrast.sample_id} 同时改变了 ${contrast.varied.map(v => v.label).join('、')}，性能差不能单独归因。`);
      for (const endpoint of endpoints) compareEndpoint(design.control, contrast, metric, endpoint, result);
    }
  }
}

export function analyzeInvestigationDocuments(record: PublishedRecord, version: Version, documents: SourceDocument[],
  input: Pick<InvestigationEvidenceInput, 'metric' | 'samples'>): InvestigationEvidence {
  const metric = requestedMetric(input.metric);
  const result: InvestigationEvidence = { paper_id: record.paper.paper_id, metric: metric.label,
    record_ref: recordRef(record, version), sample_ids: selectedSamples(record, input.samples), sources: [],
    observations: [], contrasts: [], gaps: [], counterevidence: [], next_actions: [] };
  for (const source of record.sources) {
    const inputDoc = documents.find(d => d.path === source.path && d.kind === source.kind);
    if (source.sha256 && inputDoc && source.sha256 !== inputDoc.sha256) throw new Error(`记录对应的来源已改变：${source.path}`);
    const entry: InvestigationEvidence['sources'][number] = { id: source.id, kind: source.kind, path: source.path,
      sha256: inputDoc?.sha256 ?? null, pages_read: inputDoc?.pages.length ?? 0, evidence_pages: [],
      digest_note: !inputDoc ? '本次未能读取此原件。' : source.sha256 ? '当前原件摘要与该修订所存摘要一致。' : '本次读取的摘要已记录；历史修订未保存 PDF 摘要，无法核对历史字节版本。',
      record_digest_status: !inputDoc ? 'unavailable' : source.sha256 ? 'matched' : 'legacy_unpinned' };
    result.sources.push(entry);
    if (!inputDoc) { result.gaps.push(`无法读取来源 ${source.id}：${source.path}`); continue; }
    const doc = { ...inputDoc, id: source.id };
    for (const page of doc.pages) {
      if (page.extraction_method === 'tesseract') {
        if (/η|overpotential|Tafel|样品|sample/i.test(page.text)) result.gaps.push(`${doc.id} p.${page.number} 为 OCR，表头上下标与数据行需对照原件页图。`);
        continue;
      }
      const structured = structuredTables(page);
      const before = result.observations.length;
      for (const table of structured) extractRows(record, doc, page, table, metric, result);
      if (metric.potential) for (const table of textTables(page)) {
        // A second parser may report the same physical table. It must never double its rows.
        if (result.observations.slice(before).some(row => row.page === page.number && row.table === table.name)) continue;
        extractRows(record, doc, page, table, metric, result);
      }
    }
    if (metric.potential) checkProse(record, doc, result);
    const quotes = result.observations.filter(row => row.source_id === doc.id).flatMap(row => [...row.evidence, ...row.conflicts]);
    entry.evidence_pages = [...new Set(quotes.map(quote => quote.page))].sort((a, b) => a - b);
  }
  const missing = result.sample_ids.filter(id => !result.observations.some(row => row.sample_id === id));
  if (missing.length) result.gaps.push(`尚无“${input.metric}”的原文表头、单位与样品行绑定：${missing.join('、')}。`);
  if (!result.sample_ids.length) result.gaps.push('论文记录中没有默认目标相样品。');
  if (!record.sources.length) result.gaps.push('记录没有来源文件。');
  buildContrasts(record, version, metric, result);
  result.gaps = [...new Set(result.gaps)];
  result.counterevidence = [...new Set(result.counterevidence)];
  if (missing.length || result.contrasts.some(c => !c.comparable)) result.next_actions.push('核对未配对的原始数据行、表注和测量协议，定值与区间分别记录。');
  if (result.observations.some(row => row.conflicts.length)) result.next_actions.push('对照冲突的正文和表格，并检查勘误或补充信息。');
  if (result.contrasts.some(c => c.confounded || c.unreported.length || c.not_aligned.length)) result.next_actions.push('优先寻找只改变一个制备条件的样品组，并复核未对齐的制备字段。');
  if (result.observations.length && !result.next_actions.length) result.next_actions.push('用独立样品和相同测量协议检验该对照是否复现。');
  return result;
}

/** pdfplumber can superimpose two text layers. Read the native stream on candidate pages
 * only; the checked bytes are identical to the PDF supplied to the main extraction. */
async function addNativeEvidence(root: string, doc: SourceDocument, signal?: AbortSignal) {
  const pages = doc.pages.filter(p => p.extraction_method === 'pdfplumber' &&
    /overpotential|\b(?:OER|HER)\b|η|过电位/iu.test(p.text) && !p.native_text);
  if (!pages.length) return;
  const { buffer } = await readPaperFile(root, doc.path, signal);
  if (createHash('sha256').update(buffer).digest('hex') !== doc.sha256) throw new Error('两次读取间来源 PDF 已变化');
  const task = getDocument({ data: new Uint8Array(buffer), useSystemFonts: false });
  const abort = () => { void task.destroy().catch(() => {}); };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const pdf = await task.promise;
    for (const page of pages) {
      signal?.throwIfAborted();
      const parsed = await pdf.getPage(page.number);
      const content = await parsed.getTextContent();
      const text = content.items.map(item => 'str' in item ? item.str + (item.hasEOL ? '\n' : ' ') : '').join('').trim();
      if (text) page.native_text = text;
      parsed.cleanup();
    }
  } finally { signal?.removeEventListener('abort', abort); await task.destroy(); }
}

export async function collectInvestigationEvidence(root: string, knowledge: ExperimentStore, input: InvestigationEvidenceInput,
  signal?: AbortSignal): Promise<InvestigationEvidence> {
  signal?.throwIfAborted();
  if (input.record_ref && input.record_ref.paper_id !== input.paper_id) throw new Error('论文 ID 与绑定的修订引用不一致');
  const resolved = input.record_ref ? { record: knowledge.getReferencedPaper(input.record_ref), version: input.record_ref.version }
    : resolveSample(knowledge, input.paper_id);
  const ref = recordRef(resolved.record, resolved.version);
  selectedSamples(resolved.record, input.samples);
  const metric = requestedMetric(input.metric);
  const documents: SourceDocument[] = [], errors: string[] = [];
  for (const source of resolved.record.sources) {
    try {
      const [doc] = await readSources(root, [{ path: source.path, kind: source.kind }], signal, { allowSI: true, expectedSha256: source.sha256 });
      if (metric.potential) await addNativeEvidence(root, doc, signal);
      documents.push(doc);
    } catch (err) {
      signal?.throwIfAborted();
      errors.push(`${source.id} 原件读取失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }
  signal?.throwIfAborted();
  knowledge.getReferencedPaper(ref);
  const result = analyzeInvestigationDocuments(resolved.record, resolved.version, documents, input);
  result.gaps.push(...errors);
  return result;
}
