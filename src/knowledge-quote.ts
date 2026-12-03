import { Type, type Static } from 'typebox';
import type { KnowledgePages } from './knowledge-pages.ts';

export const QuoteCheckSchema = Type.Object({
  paper_id: Type.String({minLength:1}), source_id: Type.String({minLength:1}), page: Type.Integer({minimum:1}),
  quote: Type.String({minLength:8,maxLength:1800}),
  quantities: Type.Optional(Type.Array(Type.String({minLength:1,maxLength:80}),{maxItems:12})),
  assignments: Type.Optional(Type.Array(Type.Object({label:Type.String({minLength:1,maxLength:100}),
    quantity:Type.String({minLength:1,maxLength:80})},{additionalProperties:false}),{maxItems:12})),
}, { additionalProperties:false });

// Keep case and punctuation: Co and CO, a negative sign, and a range delimiter carry meaning.
function quoteIndex(raw: string) {
  let compact = '';
  const positions: number[] = [];
  let at = 0;
  for (const character of raw) {
    for (const unit of character.normalize('NFKC').replace(/\u00ad/gu,'')) {
      const space = /\s/u.test(unit);
      if (space && (!compact || compact.endsWith(' '))) continue;
      compact += space ? ' ' : unit;
      for (let i = 0; i < unit.length; i++) positions.push(at);
    }
    at += character.length;
  }
  positions.push(raw.length);
  return {compact:compact.trimEnd(),positions};
}

const number = String.raw`[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?`;
const unit = String.raw`(?:[°o◦]\s*C|K|mV|V|%|hours?|hrs?|h|minutes?|mins?|seconds?|secs?|s|days?|d|小时|分钟|秒|天)`;
const quantityPattern = new RegExp(`(?<![A-Za-z\\p{N}._])(${number})\\s*(${unit})(?![a-zA-Z])`, 'gu');
const precedingComparisonValue = new RegExp(`${number}\\s*${unit}\\s*(?:\\([^()]{1,64}\\)\\s*)?[<>≤≥]\\s*$`, 'u');

function canonical(n: string, symbol: string) {
  const value = Number(n), u = symbol.replace(/\s/g,'');
  if (u === 'K') return ['temperature_C', value - 273.15] as const;
  if (u.endsWith('C')) return ['temperature_C', value] as const;
  if (u === 'mV' || u === 'V') return ['potential_mV', value * (u === 'V' ? 1000 : 1)] as const;
  if (u === '%') return ['percentage', value] as const;
  const factor = /^(?:d|天)/.test(u) ? 86400 : /^(?:h|小)/.test(u) ? 3600 : /^(?:m|分)/.test(u) ? 60 : 1;
  return ['duration_s', value * factor] as const;
}

export function readQuantities(text: string, prefix = '', suffix = '') {
  const normalized = text.normalize('NFKC').replace(/−/g,'-');
  return [...normalized.matchAll(quantityPattern)].map(m => {
    const before = (prefix + normalized.slice(0,m.index)).slice(-100);
    const after = normalized.slice(m.index + m[0].length) + suffix;
    const qualified = (/[<>≤≥]\s*$/.test(before) && !precedingComparisonValue.test(before)) ||
      /(?:[~≈±–—]|\d\s*[-−]|\b(?:about|approximately|above|below|between|to|at least|up to)|约|超过|小于)\s*$/iu.test(before) ||
      /^\s*(?:\/|±|[–—-]\s*\d|to\s+\d|per\s+\w|(?:s|min|h|cm|g|kg|dec|decade)\s*(?:\^?\s*[-−]\s*\d))/iu.test(after);
    return { raw:m[0], unit:m[2], normalized:canonical(m[1],m[2]), qualified, offset:m.index, end:m.index + m[0].length };
  });
}

export function checkKnowledgeQuote(snapshot: KnowledgePages, input: Static<typeof QuoteCheckSchema>) {
  const {paper_id,source_id,page,quote} = input;
  const row = snapshot.bySource.get(JSON.stringify([paper_id,source_id]))?.get(page);
  const location = {paper_id,source_id,page};
  if (!row) return {...location,status:'source_page_unavailable',quantities:[],assignments:[]};
  const needle = quoteIndex(quote).compact;
  if (needle.replace(/\s/g,'').length < 8) throw new Error('请提供包含上下文、去掉空白后至少 8 个字符的连续引文');
  const source = quoteIndex(row.text);
  let from = source.compact.indexOf(needle);
  while (from >= 0) {
    const pos = source.positions[from];
    const next = source.positions[from + needle.length - 1] + 1;
    const splitStart = /^\d/.test(needle) && /[\d.+−-]$/.test(row.text.slice(Math.max(0,pos-1),pos));
    const splitEnd = /\d$/.test(needle) && /^(?:\d|\.\d)/.test(row.text.slice(next,next+2));
    if (!splitStart && !splitEnd) break;
    from = source.compact.indexOf(needle,from+1);
  }
  if (from < 0) return {...location,sha256:row.sha256,status:'quote_not_found',quantities:[],assignments:[]};
  const start = source.positions[from], last = source.positions[from + needle.length - 1];
  const end = last + (row.text.codePointAt(last)! > 0xffff ? 2 : 1);
  const excerpt = row.text.slice(start,end);
  const visible = readQuantities(excerpt,row.text.slice(Math.max(0,start-40), start),row.text.slice(end,end+40));
  function matches(request: string) {
    const parsed = readQuantities(request);
    if (parsed.length !== 1 || parsed[0].raw !== request.normalize('NFKC').replace(/−/g,'-').trim() || parsed[0].qualified)
      return null;
    const [dimension,value] = parsed[0].normalized;
    return visible.filter(v => v.normalized[0] === dimension && Math.abs(v.normalized[1] - value) < 1e-7);
  }
  const quantities = (input.quantities ?? []).map(request => {
    const matching = matches(request);
    if (!matching) return {request,status:'unsupported_expression'};
    const unqualified = matching.find(v => !v.qualified);
    const requested = readQuantities(request)[0];
    // Show the arithmetic even if the caller proposed an incorrect conversion.
    // Each entry retains its own source wording. Several terms may be eligible.
    const [dimension,zero] = canonical('0',requested.unit);
    const scale = canonical('1',requested.unit)[1] - zero;
    const equivalents = visible.filter(v => !v.qualified && v.normalized[0] === dimension).map(v=>({
      source_value:v.raw, value:Number(((v.normalized[1]-zero)/scale).toPrecision(12)), unit:requested.unit,
    }));
    return {request,status:unqualified ? 'number_and_unit_present' : matching.length ? 'qualified_or_rate' : 'not_in_quote',
      ...(matching.length ? {source_value:(unqualified ?? matching[0]).raw} : {}), equivalents};
  });
  // Recognize explicit local bindings. Two names on the same page do not establish a pair.
  const normalized = excerpt.normalize('NFKC').replace(/−/g,'-');
  const assignments = (input.assignments ?? []).map(({label,quantity}) => {
    const matching = matches(quantity);
    if (!matching) return {label,quantity,status:'unsupported_expression'};
    const name = label.trim().normalize('NFKC').replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
    if (!name) return {label,quantity,status:'label_not_bound'};
    const beforeLabel = new RegExp(`(?:^|[^\\p{L}\\p{N}_])${name}\\s*(?:[:=：]|\\()\\s*$`,'u');
    const afterLabel = new RegExp(`^\\s*(?:\\(\\s*${name}\\s*\\)|for\\s+${name}(?![\\p{L}\\p{N}_-]))`,'u');
    const bound = matching.find(n => !n.qualified && (beforeLabel.test(normalized.slice(0,n.offset)) || afterLabel.test(normalized.slice(n.end))));
    return bound ? {label,quantity,status:'explicit_local_pair',dimension:bound.normalized[0],canonical_value:bound.normalized[1]}
      : {label,quantity,status:'label_not_bound'};
  });
  const sortable = assignments.length > 1 && assignments.every(a => a.status==='explicit_local_pair' && a.dimension === assignments[0].dimension)
    && new Set(assignments.map(a=>a.label)).size === assignments.length;
  const ascending = sortable ? [...assignments].sort((a,b)=>a.canonical_value!-b.canonical_value!).map(a=>({label:a.label,value:a.canonical_value})) : undefined;
  return {...location,sha256:row.sha256,source_kind:row.source_kind,path:row.path,status:'quote_located',start,end,excerpt,quantities,assignments,
    ...(ascending ? {ascending,canonical_unit:assignments[0].dimension} : {}),
    scope:'核对连续原文、简单数值，以及紧邻数值的显式标签。升序仅表示数值顺序，测试条件、指标意义和实验可比性仍需核实。'};
}
