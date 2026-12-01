import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parseFlags, printJson, table } from './cli-format.mjs';
import { planMeasurement, recordMeasurement } from './research/investigation.ts';
import { startInvestigation, extendInvestigation, runInvestigation } from './research/investigation-runner.ts';
import { investigationReport, studySynthesisReport } from './research/investigation-report.ts';
import { synthesizeInvestigation } from './research/study-synthesis.ts';
import { investigationMarkdown } from './research/dossier.ts';
import { writeExport } from './export-file.mjs';
import { reviseInvestigationHypotheses } from './research/investigation-hypotheses.ts';

export const investigationHelp = `自主科研课题
  npm run research -- start --question "处理条件如何影响 η10？" --metric eta10 --paper SPINA-0202 [--formula NiCo2O4] [--budget 3]
  npm run research -- start --question "..." --metric eta10 --paper P --sample A --sample B --direction increase --unit mV --tolerance 5
  npm run research -- start --question "温度效应能否跨论文复核？" --paper SPINA-0202 --metric "OER eta10" --factor temperature --min-studies 2
  npm run research -- synthesis --id ID [--json]
  npm run research -- report --id ID [--output exports/课题报告.md]
  npm run research -- list [--query 关键词] [--status awaiting_measurement] [--limit 20 --offset 0]
  npm run research -- status --id ID [--json]
  npm run research -- resume --id ID [--paper P] [--recheck] [--budget 4] [--steps 1]
  npm run research -- hypothesize --id ID --file hypotheses.json
  npm run research -- measure-plan --id ID --file plan.json
  npm run research -- measure-result --id ID --step MEASUREMENT_ID --file result.json
  start/resume 支持 --database 指定只读制备库；研究库由 SPINA_RESEARCH_DB 或项目默认位置确定。
  --formula 在已核验的目标相记录内查找同计量候选；--steps 限制本次执行篇数，--budget 为课题总额度。
  --discover-query "公开检索词" 允许本地证据不足时检索 Crossref 题录。`;

const flags = {
  start: { strings: ['question', 'metric', 'paper', 'formula', 'factor', 'database', 'direction', 'unit', 'discoverQuery'], numbers: ['budget', 'steps', 'tolerance', 'minStudies'], repeated: ['sample'] },
  resume: { strings: ['id', 'paper', 'database'], numbers: ['budget', 'steps'], repeated: ['sample'] },
  status: { strings: ['id'] }, synthesis: { strings: ['id'] }, list: { strings: ['query','status'], numbers: ['limit','offset'] },
  report: { strings: ['id','output'] },
  hypothesize: { strings: ['id', 'file'] },
  'measure-plan': { strings: ['id', 'file'] }, 'measure-result': { strings: ['id', 'file', 'step'] },
};
export const isInvestigationCommand = command => Object.hasOwn(flags, command);

export async function investigationCommand(command, argv, { root, openResearch, openKnowledge }) {
  const { values, positional } = parseFlags(argv, { ...flags[command], booleans: command === 'resume' ? ['help', 'json','recheck'] : ['help', 'json'] });
  if (values.help) { console.log(investigationHelp); return; }
  if (positional.length) throw new Error('课题参数需要使用命名选项');
  if (!['start', 'list'].includes(command) && !values.id) throw new Error('请提供 --id 课题编号');
  if (values.steps !== undefined && (!Number.isSafeInteger(values.steps) || values.steps < 1)) throw new Error('--steps 应为正整数');
  const store = await openResearch(['status', 'synthesis', 'report', 'list'].includes(command));
  let knowledge;
  try {
    let state;
    if (command === 'report') {
      if (values.json) throw new Error('报告采用 Markdown；完整 JSON 可用 status --json');
      state = store.getInvestigation(values.id);
      const report = investigationMarkdown(state);
      if (!values.output) { process.stdout.write(report); return; }
      if (!/\.md$/i.test(values.output)) throw new Error('报告文件请使用 .md 后缀');
      const output = resolve(root,values.output);
      await writeExport(root,output,report,store.databasePath);
      console.log(`已导出研究课题 ${state.id} r${state.revision}：${output}`);
      return;
    }
    if (command === 'synthesis') {
      const summary = synthesizeInvestigation(store.getInvestigation(values.id));
      if (values.json) printJson(summary); else console.log(studySynthesisReport(summary));
      return;
    }
    if (command === 'list') {
      if (['query','status','limit','offset'].some(key => values[key] !== undefined)) {
        const page = store.pageInvestigations({ query: values.query, status: values.status, limit: values.limit, offset: values.offset });
        if (values.json) printJson(page);
        else {
          console.log(table(['课题','状态','论文步骤','研究问题'], page.results.map(row => [row.id,row.status,row.steps,row.question])));
          console.log(`共 ${page.total} 个课题。${page.has_more ? '下一页 --offset ' + page.next_offset : ''}`);
        }
        return;
      }
      const rows = store.listInvestigations();
      if (values.json) printJson(rows);
      else console.log(table(['课题', '状态', '论文步骤', '研究问题'], rows.map(row => [row.id, row.status, row.steps, row.question])));
      return;
    }
    if (command === 'start' || command === 'resume') {
      knowledge = await openKnowledge(values.database ?? (command === 'resume' ? store.getInvestigation(values.id).database : undefined));
      let id = values.id;
      if (command === 'start') {
        let prediction;
        if (values.direction || values.unit || values.tolerance !== undefined) {
          if (values.sample?.length !== 2) throw new Error('数值预测须依次指定两个 --sample（对照、处理）');
          prediction = { control: values.sample[0], treatment: values.sample[1], direction: values.direction, unit: values.unit, tolerance: values.tolerance };
        }
        id = startInvestigation(store, knowledge, { question: values.question, metric: values.metric, paper_id: values.paper,
          formula: values.formula, samples: values.sample, factor: values.factor, min_studies: values.minStudies, budget: values.budget,
          database: values.database, discovery_query: values.discoverQuery, prediction }).id;
      } else if (values.paper || values.budget !== undefined || values.sample || values.recheck) {
        if (values.sample && !values.paper) throw new Error('限定新增样品需要 --paper');
        extendInvestigation(store, knowledge, id, { paper_id: values.paper, samples: values.sample, budget: values.budget, recheck: values.recheck });
      }
      try { state = await runInvestigation(store, knowledge, root, id, { steps: values.steps }); }
      catch (error) { throw new Error(`课题 ${id}：${error.message}`); }
    } else if (command === 'status') state = store.getInvestigation(values.id);
    else {
      if (!values.file) throw new Error('请提供 --file JSON 文件');
      const path = resolve(root, values.file);
      const data = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
      if (command === 'hypothesize') state = reviseInvestigationHypotheses(store, values.id, data);
      else if (command === 'measure-plan') state = planMeasurement(store, values.id, data);
      else {
        if (!values.step || typeof data.raw_file !== 'string' || !data.raw_file.trim()) throw new Error('请提供 --step 和结果 JSON 内的 raw_file');
        state = await recordMeasurement(store, values.id, values.step, { ...data, raw_file: resolve(dirname(path), data.raw_file) });
      }
    }
    if (values.json) printJson(state); else console.log(investigationReport(state));
  } finally { knowledge?.close(); store.close(); }
}
