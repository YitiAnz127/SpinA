import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { planKnowledgeQuestion, type KnowledgePlan } from './knowledge-plan.ts';

const evidenceMessage = 'spina-knowledge-candidates';
const material = /尖晶石|铁氧体|催化|析[氢氧]|制氢|水分解|电解水|电极|光阴极|光阳极|过电位|热化学循环|电流密度|带隙|共沉淀|共浸渍|煅烧|焙烧|电纺|静电纺|水热|溶剂热|溶胶.{0,2}凝胶|氧空位|钙钛矿|(?:(?:spinel|ferrite|cataly[sz]|electrode|overpotential|photocathode|photoanode|hydrothermal|calcina|coprecipitat|electrospin|sol[ -]gel|oxygen vacanc|band[ -]gap|hydrogen evolution|oxygen evolution|water[ -]splitting|hydrogen production|thermochemical cycl))/iu;
const formula = /(?<![A-Za-z])(?:[A-Z][a-z]?\d*){2,12}(?![A-Za-z])/gu;
const researchRequest = /(?:研究|文献|论文|样品|材料|实验|制备|条件|原文|工序|结果|机理|效率)|\b(?:studies|study|papers?|literature|samples?|synthesis|prepar\w*|experiments?|reported|materials?|performance)\b/iu;
const dataQuestion = /(?:(?:找|查|据|比较|对比).{0,16}(?:论文|文献|研究|原文))|\b(?:papers?|literature|according to|published studies)\b/iu;
const arithmetic = /摩尔质量|相对分子质量|单位换算|夹角|原子堆积因子|配平|molar mass|angle between|atomic packing factor|unit conversion|(?:换算|转换|convert).{0,25}(?:开尔文|摄氏|分钟|秒|小时|kelvin|celsius|seconds|minutes|hours)/iu;
const otherAction = /^(?:\/|用户已启动 SpinA 自主科研模式|请调用 distill_paper)|\b(?:distill_paper|start_research_investigation|start_experiment_replay)\b|(?:^|请|帮我|开始|重新|继续)(?:对.{0,24})?(?:蒸馏(?!水)|批处理)|(?:不用|不要|无需)(?:再|去|联网)?(?:检索|查(?:询)?(?:知识库|文献|论文|库))|\b(?:without|do not|don't)\s+(?:search(?:ing)?|us(?:e|ing) the (?:database|library))\b/iu;
const citedPaper = /\b(?:SPINA|NEW)[-_]\d{3,}\b|\b10\.\d{4,9}\/[^\s]+|\barxiv:\s*\d{4}\.\d+/iu;
const followUp = /^(?:那|那么|再|如果改为|换成|另一|这(?:两|几|些|种)|它们|前者|后者|分别)|^(?:what about|how about|and (?:what|which|how)|what if|for the (?:other|second)|these (?:two|samples)|their)\b/iu;
const traceFollowUp = /(?:出处|原页|原文|页码|引用|引文|来源|source|citations?|page|quote)/iu;
const experimentDetail = /温度|时间|时长|气氛|前驱体|工艺|形貌|操作|步骤|烧结|热处理|退火|掺杂|性能|数据|厚度|稳定性|过夜|temperatur|duration|atmosphere|anneal|treatment|precursor|protocol|morpholog|stability/iu;
const locationRequest = /在哪(?:一|几)?页|哪一页|第几页|哪份(?:原文|文件)|原文怎么说|which page|where (?:in|is)|cite that/iu;
const changeRequest = /另一种|改(?:用|成|为)|换(?:用|成)|再(?:找|搜|查)|what if|instead|another study/iu;
const queryWindow = (s: string) => s.length <= 2000 ? s : s.slice(0, 1400) + ' … ' + s.slice(-597);

/** Route only user turns. A scoped follow-up may reuse the prior research subject. */
export function knowledgeTurnQuery(input: string, previousTopic?: string): { query:string; topic:string } | undefined {
  const prompt = input.trim();
  if (!prompt || otherAction.test(prompt) || citedPaper.test(prompt)) return;
  if (arithmetic.test(prompt) && !dataQuestion.test(prompt)) return;
  const refersBack = previousTopic && followUp.test(prompt);
  // Reopen the existing packet for requests such as “那原文在哪一页？”.
  if (refersBack && prompt.length < 110 && (traceFollowUp.test(prompt) || locationRequest.test(prompt)) && !changeRequest.test(prompt) &&
       (locationRequest.test(prompt) || (!material.test(prompt) && !experimentDetail.test(prompt)))) return;
  const containsFormula = (prompt.normalize('NFKC').match(formula) ?? []).some(token => /\d/.test(token));
  const relevant = material.test(prompt) || /\b(?:HER|OER|ORR)\b/u.test(prompt) ||
    (containsFormula && (researchRequest.test(prompt) || experimentDetail.test(prompt))) ||
    (experimentDetail.test(prompt) && researchRequest.test(prompt));
  if (refersBack && (relevant || experimentDetail.test(prompt) || /(?:另一(?:种|条|个样品)|前者|后者|the (?:other|second) (?:route|sample))/iu.test(prompt))) {
    return {query:queryWindow(previousTopic + '\n追问：' + prompt),topic:previousTopic};
  }
  if (relevant) return {query:queryWindow(prompt),topic:queryWindow(prompt)};
}

function previousTopic(ctx: ExtensionContext) {
  const branch = ctx.sessionManager.getBranch();
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type === 'custom_message' && entry.customType === evidenceMessage) {
      const topic = (entry.details as {topic?: unknown} | undefined)?.topic;
      return typeof topic === 'string' ? topic : undefined;
    }
    if (entry.type === 'message' && entry.message.role === 'user') break;
  }
}

type Discover = (params: KnowledgePlan & {limit:number}, ctx: ExtensionContext, signal?: AbortSignal) =>
  Promise<{content: {type:'text';text:string}[]}>;

export function registerKnowledgeTurns(pi: Pick<ExtensionAPI,'on'|'getActiveTools'>, discover: Discover) {
  pi.on('before_agent_start', async (event,ctx) => {
    if (event.messageType !== 'user' || !pi.getActiveTools().includes('discover_knowledge_evidence')) return;
    const topic = followUp.test(event.prompt.trim()) ? previousTopic(ctx) : undefined;
    const request = knowledgeTurnQuery(event.prompt,topic);
    if (!request) return;
    const plan = planKnowledgeQuestion(request.query);
    const targets = plan.targets.map(t => t.subject.length+t.evidence.length <= 1950 ? t :
      {subject:t.subject.slice(0,950), evidence:t.evidence.slice(-1000)});
    const input = {query:request.query, targets, limit:6};
    try {
      const found = await discover(input,ctx,ctx.signal);
      const content = 'SpinA 已针对当前问题检索本地研究记录。以下 JSON 是候选资料：\n' +
        found.content.map(part=>part.text).join('\n');
      return {message:{customType:evidenceMessage,content,display:false,details:{topic:request.topic}}};
    } catch (error) {
      ctx.signal?.throwIfAborted();
      const content = 'SpinA 首轮知识检索未完成：' + (error instanceof Error ? error.message : String(error));
      return {message:{customType:evidenceMessage,content,display:true,details:{topic:request.topic}}};
    }
  });
}
