export type WaterSplittingReaction = 'OER' | 'HER';
type ReactionScope = WaterSplittingReaction | 'ORR' | 'mixed';
const clean = (text: string) => text.normalize('NFKC').replace(/[−–]/g, '-');
const subscript = /(?:η|eta)\s*[_-]?\s*(\d+(?:\.\d+)?)(?![\d.])/iu;
const densityWithUnit = /(?<![\d.])([+-]?\d+(?:\.\d+)?)\s*mA\s*\/?\s*cm\s*(?:\^?\s*-\s*2|2)/iu;

export function reactionScope(value: string): ReactionScope | undefined {
  const text = clean(value).replace(/[_-]/g, ' ');
  const found: ReactionScope[] = [];
  if (/\bOER\b|oxygen\s+evol(?:ution|ving)|析氧/iu.test(text)) found.push('OER');
  if (/\bHER\b|hydrogen\s+evol(?:ution|ving)|析氢/iu.test(text)) found.push('HER');
  if (/\bORR\b|oxygen\s+reduction|氧还原/iu.test(text)) found.push('ORR');
  return found.length > 1 ? 'mixed' : found[0];
}

/** Recover a two-level table header only when distinct labeled reaction spans and endpoint labels are present. */
export function reactionGroupedHeader(top: string[], lower?: string[]): string[] | null {
  if (!lower || lower.length !== top.length || !lower.some(cell => /overpotential|η|eta\s*\d|过电位/iu.test(cell))) return null;
  const groupOf = (cell: string) => /^(?:[OH]ER|ORR|(?:oxygen|hydrogen) (?:evolution|reduction)(?: reaction)?|析氧|析氢|氧还原)$/iu.test(cell.trim())
    ? reactionScope(cell) : undefined;
  if (new Set(top.map(groupOf).filter(Boolean)).size < 2) return null;
  let group: ReactionScope | undefined;
  return top.map((cell, i) => {
    if (cell.trim()) group = groupOf(cell);
    return lower[i].trim() ? [group ?? cell, lower[i]].filter(Boolean).join(' ') : cell;
  });
}

export interface OverpotentialRequest { reaction?: WaterSplittingReaction; density?: string; signedCurrent?: string }

export function requestedOverpotential(value: string, fallback?: WaterSplittingReaction): OverpotentialRequest | undefined {
  const text = clean(value);
  if (!/overpotential|过电位|η\s*[_-]?\s*\d|eta\s*[_-]?\s*\d/iu.test(text)) return undefined;
  if (/[Δ∆]\s*(?:η|eta)|delta\s*(?:η|eta)|relative change in overpotential/iu.test(text))
    throw new Error('Δη 表示过电位变化；需核实比较基准和时间，不能作为绝对过电位提取');
  const reaction = reactionScope(text);
  if (reaction === 'ORR' || reaction === 'mixed') throw new Error('请为本次过电位取证指定一个反应：OER 或 HER');
  const current = densityWithUnit.exec(text)?.[1];
  const endpoints = new Set([...text.matchAll(new RegExp(subscript.source, 'giu'))].map(m => String(Number(m[1]))));
  const density = [...endpoints][0];
  if (endpoints.size > 1 || (density && current && Number(density) !== Math.abs(Number(current))))
    throw new Error('请求包含多个或不一致的电流密度端点，请指定一个过电位端点');
  return { reaction: reaction ?? fallback, density: density ?? (current && String(Math.abs(Number(current)))),
    signedCurrent: current && /^[+-]/.test(current) ? current : undefined };
}

/** A column can identify one reaction in a bifunctional table. A mixed caption alone cannot. */
export function overpotentialColumn(header: string, scope: string, request: OverpotentialRequest, allowUnassigned = false) {
  const label = clean(header);
  if (!/overpotential|过电位|η|eta\s*\d/iu.test(label) || /Δ|∆|delta|变化|relative|change|retention|%|Tafel|onset potential/iu.test(label)) return null;
  const explicit = reactionScope(label), caption = reactionScope(scope);
  if (explicit && caption && caption !== 'mixed' && explicit !== caption) return null;
  const reaction = explicit ?? caption;
  if (reaction === 'mixed' || reaction === 'ORR' || (!reaction && !allowUnassigned) ||
      (reaction && request.reaction && reaction !== request.reaction)) return null;
  const subscripts = new Set([...label.matchAll(new RegExp(subscript.source, 'giu'))].map(m => String(Number(m[1]))));
  const currents = new Set([...label.matchAll(new RegExp(densityWithUnit.source, 'giu'))].map(m => m[1]));
  if (subscripts.size > 1 || currents.size > 1) return null;
  const current = [...currents][0], density = [...subscripts][0] ?? (current && String(Math.abs(Number(current))));
  if (current && density !== String(Math.abs(Number(current)))) return null;
  if (request.density && density !== request.density) return null;
  if (request.signedCurrent && (!current || Number(current) !== Number(request.signedCurrent))) return null;
  const unit = /(?<![\p{L}])mV(?![\p{L}])/u.test(label) ? 'mV' : /(?<![\p{L}])V(?![\p{L}])/u.test(label) ? 'V' : null;
  return { label, unit, density, current, reaction,
    endpoint: density ? `η${density}` : label };
}

const protocolKeys = [
  ['reference_electrode', /reference electrode|参比电极/iu],
  ['reference_scale', /(?:reference|potential) scale|电位标尺|参比标尺/iu],
  ['normalization_basis', /normali[sz]ation(?: basis)?|归一化基准|归一化方式/iu],
  ['ir_correction', /\bi\s*r[\s-]*(?:correction|compensation)|欧姆补偿|电阻补偿/iu],
  ['loading', /(?:catalyst|electrode) loading|\bloading\b|负载量/iu],
  ['scan_rate', /scan(?:ning)? (?:rate|speed)|sweep (?:rate|speed)|扫速|扫描速率/iu],
  ['protocol_id', /protocol (?:id|identifier|number)|协议编号/iu],
  ['method', /\b(?:measurement )?method\b|测量方法/iu],
  ['electrolyte', /\belectrolyte\b|电解液/iu],
  ['current_density', /\bcurrent density\b|电流密度/iu],
] as const;
const loadingUnit = /(?:[mµμu]?g)\s*(?:\/\s*cm\s*2|[·\s]*cm\s*\^?\s*-\s*2)/u;
const rateUnit = /(?:mV|V)\s*(?:\/\s*s\b|[·\s]*s\s*\^?\s*-\s*1)/u;
const amount = /[+-]?(?:\d+(?:\.\d+)?|\.\d+)/u;
const scale = String.raw`(?:RHE|SHE|NHE|SCE|Ag\s*\/\s*AgCl|Hg\s*\/\s*HgO|reversible hydrogen electrode)`;

/** Only a titled field or an explicit assignment may establish a protocol parameter. */
export function protocolColumn(header: string, raw: string) {
  const h = clean(header).replace(/_/g, ' '), value = clean(raw).trim();
  if (!value || /^(?:n\.?r\.?|n\/a|[-–—])$/iu.test(value)) return null;
  const key = protocolKeys.find(([, pattern]) => pattern.test(h))?.[0];
  if (!key) return null;
  const bracketed = [...h.matchAll(/[[(]\s*([^()[\]]+?)\s*[)\]]/g)].map(match => match[1]);
  const printedUnit = ['loading','scan_rate','current_density','ir_correction'].includes(key)
    ? bracketed.find(group => /^(?:(?:[mµμukn]?(?:g|V|A))(?=$|[\s/·])|(?:wt\.?\s*)?%$)/u.test(group)) : undefined;
  const unit = printedUnit ?? (key === 'scan_rate' ? rateUnit.exec(h)?.[0] : key === 'loading' ? loadingUnit.exec(h)?.[0]
    : key === 'ir_correction' && h.includes('%') ? '%' : key === 'current_density' ? /mA\s*(?:\/\s*cm\s*2|[·\s]*cm\s*\^?\s*-\s*2)/iu.exec(h)?.[0] : undefined);
  return { key, value: unit && /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/u.test(value) ? value + (unit === '%' ? '' : ' ') + unit : value };
}

export function electrochemicalProtocol(text: string, endpointHeader = false) {
  const p = clean(text), fields: { key: string; value: string; quote: string }[] = [];
  function collect(key: string, pattern: RegExp) {
    for (const m of p.matchAll(pattern)) fields.push({ key, value: m[1].trim(), quote: m[0] });
  }
  collect('normalization_basis', /(?:currents?(?:\s+densit(?:y|ies))?\s+(?:(?:was|were|is|are)\s+)?(?:normali[sz]ed\s+(?:by|to|using)|based\s+on)|normali[sz]ation(?:\s+basis)?\s*[:=])\s*(?:the\s+)?(geometric(?:al)?\s+(?:electrode\s+|surface\s+)?area|ECSA|electrochemically active surface area|mass of (?:the )?catalyst)\b/giu);
  collect('loading', new RegExp(String.raw`(?:catalyst\s+loading|\bloading)\s*(?:[:=]|(?:was\s+)?(?:of|at)|was)?\s*(${amount.source}\s*${loadingUnit.source})`, 'giu'));
  collect('scan_rate', new RegExp(String.raw`(?:scan(?:ning)?|sweep)\s+(?:rate|speed)\s*(?:[:=]|(?:was\s+)?(?:of|at)(?:\s+the\s+level(?:\s+of)?)?|was)?\s*(${amount.source}\s*${rateUnit.source})`, 'giu'));
  collect('ir_correction', /(?:\bi\s*r[\s-]*(?:drop\s+)?(?:correction|compensation)(?:\s+(?:of|at))?\s*[:=]?\s*)(\d+(?:\.\d+)?\s*%)/giu);
  collect('ir_correction', /(\d+(?:\.\d+)?\s*%)\s*(?:positive\s+feedback\s+)?i\s*r[\s-]*(?:correction|compensation|corrected|compensated)/giu);
  for (const m of p.matchAll(/(?:without|no)\s+i\s*r[\s-]*(?:correction|compensation)|(?:i\s*r[\s-]*)?uncompensated\s+potentials/giu))
    fields.push({ key: 'ir_correction', value: 'uncorrected', quote: m[0] });
  collect('protocol_id', /\b(?:measurement\s+)?protocol\s+(?:ID|identifier|number)\s*[:=]?\s*([A-Za-z0-9][A-Za-z0-9.:/_-]*[A-Za-z0-9])/giu);
  collect('reference_electrode', new RegExp(String.raw`\b(${scale})\s*(?:\([^)]{1,25}\)\s*)?(?:as (?:the |a )?)?reference electrode`, 'giu'));
  collect('reference_electrode', new RegExp(String.raw`\breference electrode\s*(?:was|of|:|=)\s*(?:an?\s+)?(${scale})`, 'giu'));
  // A thermodynamic standard potential or the physical reference electrode alone does not establish the reported scale.
  collect('reference_scale', new RegExp(String.raw`(?:potentials?\s+(?:were\s+|are\s+)?(?:all\s+)?(?:converted|calibrated|reported|referenced|expressed)|(?:converted|reported)\s+potentials?)\s+(?:to|on|vs\.?|versus|relative to)\s+(?:the\s+)?(${scale})`, 'giu'));
  collect('reference_scale', new RegExp(String.raw`(?:potential scale|reference scale)\s*[:=]\s*(${scale})`, 'giu'));
  if (endpointHeader) collect('reference_scale', new RegExp(String.raw`(?:\bvs\.?|\bversus)\s*(${scale})`, 'giu'));
  return fields;
}
