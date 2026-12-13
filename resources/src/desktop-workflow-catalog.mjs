import { TASK_LABELS } from '../../src/research/contracts.ts';

// Keep user-entered values separate from switches, file names and program names.
// Only the public form schema leaves the Node worker.
const text = (name, label, placeholder, required = false) => ({ name, label, type: 'text', placeholder, required });
const area = (name, label, placeholder, required = true) => ({ ...text(name, label, placeholder, required), type: 'textarea' });
const number = (name, label, value, required = false) => ({ name, label, type: 'number', value, required });
const check = (name, label) => ({ name, label, type: 'checkbox' });
const select = (name, label, items, required = false) => {
  const options = Object.entries(items).map(([value, label]) => ({ value, label }));
  return { name, label, type: 'select', options, value: options[0].value, required };
};
const paper = text('paper', '论文编号', 'SPINA-0093', true);
const optionalPaper = { ...paper, required: false };
const source = select('source', '原件类型', { '': '正文及补充材料', body: '正文', si: '补充材料' });
const version = select('version', '记录版本', { '': '自动选择', verified: '已确认', uncertain: '待核对' });
const sample = text('sample', '样品编号', 'S3');
const samples = area('samples', '样品编号，每行一个', 'S3\nS4', false);
const metric = text('metric', '研究指标', 'h2_evolution_rate', true);
const study = text('id', '课题编号', '请从研究任务中复制编号', true);
const question = text('question', '研究问题', '不同论文的温度效应是否一致？', true);
const search = [text('query', '检索词', '过电位', true), optionalPaper, source, number('limit', '结果上限', '8')];
const sync = [text('after', '从哪个编号之后继续', '上批返回的 next_after'), source,
  number('limit', '每批篇数', '20'), check('verified-only', '只处理确认版')];
const catalog = select('catalog', '题录清单', { 'selected-500': '原始清单 SPINA', 'new-500': '新增清单 NEW' });
const batch = [area('only', '论文编号，同一清单内用逗号或换行分隔', 'SPINA-0006,SPINA-0007'),
  select('mode', '执行方式', { '': '蒸馏并核验', 'distill-only': '只蒸馏', 'check-only': '只核验已有草稿', 'repair-existing': '修正已有草稿并入库' })];
const decide = area('file', '审核决定 JSON', '粘贴审核模板，保留 record_ref，并填写 reviewer、reason 和 decisions');
const paid = '会将所选论文内容或页面发送给原项目配置的 DeepSeek、OpenAI 及已启用的 PDF 解析服务，可能计费或消耗套餐。会保存任务，发布时更新工作库相应记录。是否继续？';
const analysisWrite = '将分析结果保存到项目研究库。是否继续？';
const run = text('run', '回放名称', '仅字母、数字、下划线和连字符', true);
const round = number('round', '轮次', '1', true);
const csv = select('csv', '原始数据位置', {
  'data/replay/K2CO3-all.csv': 'data/replay/K2CO3-all.csv', 'K2CO3-all.csv': '项目根目录 / K2CO3-all.csv',
});
const budget = number('budget', '揭示预算', '5', true);
const noSave = ['--no-save'];
const work = '--database=data/distillation/spina.sqlite';

export function workflowCatalog(attachments) {
  const commands = [];
  let group;
  function add(id, title, description, fields, program, args = [], confirm) {
    commands.push({ id, group, title, description, fields, program, args, confirm });
  }
  group = '文献与索引';
  add('literature-search', '全文检索', '在项目本地页索引查找原文，返回来源、页码和命中片段。', search,
    'literature', ['search', '--backend=local']);
  add('literature-status', '检查本地索引', '查看覆盖范围，可选逐份核对原始 PDF 的 SHA-256。',
    [optionalPaper, check('verify', '核对原件摘要')], 'literature', ['status', '--backend=local']);
  add('literature-index', '索引单篇论文', '从工作库已绑定的原件建立可搜索的本地页索引。', [paper, source],
    'literature', ['index', '--backend=local', work], '将更新该论文的本地全文索引。是否继续？');
  add('literature-sync-preview', '预览批量索引', '检查原件是否可用，不改索引。', sync, 'literature', ['sync', work, '--plan']);
  add('literature-sync', '批量建立索引', '按工作库记录分批建立本地全文索引。建议先预览。', sync,
    'literature', ['sync', work], '将解析这一批 PDF 并更新本地全文索引，可能需要较长时间。是否继续？');
  add('knowledge-pages', '重建问答原页快照', '工作库修订后，从本地原件重新提取供跨论文检索和原文核对使用的页文字。需要 Python 3.11+ 和 pdftotext。', [],
    'pages', [], '将读取全库已绑定的本地 PDF，可能需要较长时间。成功后保留旧版并切换到新快照。是否继续？');
  add('check-quote', '核对原文与数值', '按工作库绑定的物理页核对连续原文、数值和样品归属。',
    [paper, text('source-id', '来源编号', 'src_1', true), number('page', 'PDF 页码', '1', true),
      area('quote', '连续原文', '至少 8 个字符'), area('value', '数值和单位，每行一个', '120 min', false),
      area('pair', '样品与数值，每行一组', 'S3=120 min', false)],
    'literature', ['check-quote', work, '--pages=data/literature/working-knowledge-pages.jsonl']);
  add('audit-answer', '检查回答引用', '只对照回答时实际展示的证据片段，检查页码、编号、样品与数值。',
    [{ ...question, required: false }, area('packet', '证据 JSON', '检索输出或含 paper_id、source_id、page、quote 的数组'),
      area('answer', '待核查回答', '带有 [SPINA-0093|src_1|p3] 形式引用的回答')], 'literature', ['audit-answer']);
  add('weknora-search', 'WeKnora 检索', '使用项目已配置的 WeKnora 服务。限定来源时同时指定论文编号。', search,
    'literature', ['search', '--backend=weknora'], '检索词和筛选条件将发送给已配置的 WeKnora 服务。是否继续？');
  add('weknora-index', 'WeKnora 收录', '把指定论文的已绑定原件送入配置好的 WeKnora 知识库。', [paper, source],
    'literature', ['index', '--backend=weknora', work], '会上传所选 PDF 和题录并更新服务端知识库，可能产生解析和向量化费用。是否继续？');
  add('weknora-status', 'WeKnora 解析状态', '使用收录时返回的 knowledge_id 查进度。',
    [text('knowledge', '文档编号', 'knowledge_id', true)], 'literature', ['status', '--backend=weknora'],
    '将向已配置的 WeKnora 服务查询该文档。是否继续？');

  group = '论文蒸馏';
  const files = Object.fromEntries(attachments.map(file => [file.id, file.name + ' · ' + file.id.slice(0, 8)]));
  const selected = [select('body', '正文 PDF', { '': '从研究任务的附件中选择', ...files }, true),
    select('si', '补充材料 PDF', { '': '无补充材料', ...files })];
  add('attachment-import', '保存附件到项目', '从研究任务选择附件，核对文件摘要后复制到 data/paper/desktop。不会自动发布实验记录。', selected,
    'attachment', [], '只创建或复用相同内容的项目副本。是否继续？');
  add('attachment-distill', '从附件蒸馏新论文', '请先在研究任务添加论文附件，填写论文真实 DOI 和题名，正文与补充材料会保存到项目内。',
    [...selected, { ...paper, placeholder: 'LOCAL-0001' }, text('doi', 'DOI', '10.xxxx/…', true), text('title', '原文题名', '', true)],
    'distill', ['distill_paper'], paid);
  add('distill', '蒸馏并核验单篇论文', '按项目题录或已有记录查找原件。使用原项目的蒸馏和核验凭据。', [paper],
    'distill', ['distill_paper'], paid);
  add('repair', '定点修正待核对版', '从当前待核对记录继续，保留未改字段。',
    [paper, area('feedback', '核对意见', '注明需回查的字段和疑点', false), text('continue_run_id', '续接任务编号', '可留空')],
    'distill', ['repair_uncertain_paper'], paid);
  add('resume', '恢复蒸馏任务', '尝试复用任务已返回的内容继续核验。',
    [text('run_id', '蒸馏任务编号', 'run_id', true), area('feedback', '核对意见', '', false),
      number('repair_round', '选择修正版本（1–3）'), check('recheck_cached', '重新核验已有待核对版')],
    'distill', ['resume_distillation_run'], paid);
  add('sync-matches', '重建金属匹配', '按既有核验结果重建匹配索引，不调用模型。', [paper],
    'distill', ['sync_verified_matching'], '将更新工作库中该论文的匹配索引并记录任务。是否继续？');
  group = '批处理';
  add('batch-preview', '批处理预检', '检查清单、来源及入库状态，不调用模型。', batch, 'batch', ['--dry-run']);
  add('batch-run', '按编号处理论文', '只处理明确填写的论文编号，建议先预检。凭据和缓存沿用原项目设置。', batch, 'batch', [], paid);
  add('batch-status', '查看队列', '检查锁、队列统计和需要处理的任务。', [catalog], 'batch', ['--status']);
  add('batch-recover-preview', '预览队列恢复', '查看哪些任务可恢复，不改队列。', [catalog], 'batch', ['--recover', '--dry-run']);
  add('batch-recover', '恢复队列', '按已入库记录重排队列，不调用模型。', [catalog], 'batch', ['--recover'],
    '将对所选清单的整个队列应用恢复结果。是否继续？');

  group = '人工核对';
  add('review-list', '待核对问题', '按论文、问题类型查看审核列表。',
    [optionalPaper, select('category', '问题类型', { '': '全部', matching: '匹配', value_unit: '数值与单位', step_attribution: '步骤归属', source: '来源' }),
      number('limit', '每页条数', '20'), number('offset', '跳过条数', '0'), check('all', '包括已解决问题')], 'review', ['list']);
  add('review-show', '查看论文与问题', '核对样品、字段、引文和修订版本。', [paper, version], 'review', ['show']);
  add('review-template', '生成审核模板', '复制结果，按问题填写审核决定，先预览再发布。', [paper, version, text('reviewer', '审核人')], 'review', ['template']);
  add('review-preview', '预览审核修订', '检查版本、字段与证据。decisions 中可填写 confirm、correct、keep_conflict 或 request_repair。', [decide], 'review', ['apply', '--dry-run']);
  add('review-apply', '发布审核修订', '仅适用于带有原版本 record_ref 的决定，版本已变化时会拒绝。', [decide], 'review', ['apply'],
    '将发布新修订并写入审核历史。请核对预览结果后再继续。');
  add('review-history', '审核历史', '查看以前的决定与依据版本。', [paper], 'review', ['history']);
  add('review-pending', '待模型修正', '查看已登记的修正请求，不调用模型。', [optionalPaper], 'review', ['pending-repair']);

  group = '研究分析';
  const analysis = (id, title, description, fields, confirm) => add('research-' + id, title, description, fields, 'research',
    [id, ...(confirm ? [] : noSave)], confirm);
  analysis('capabilities', '研究能力清单', '列出输入、适用范围和分析结果类型。', []);
  analysis('plan', '规划研究分析', '根据问题列出所需证据和仍未满足的条件。', [select('type', '任务类型', TASK_LABELS, true), question, optionalPaper, sample]);
  analysis('identity', '材料身份', '解析目标相、金属元素和组成证据。', [paper, sample, text('phase', '相编号'), version]);
  analysis('relate', '比较材料', '分别比较组成、结构与样品身份。', [area('entity', '两个论文与样品编号，每行一组', 'SPINA-0093:S3\nSPINA-0092:s1'), version]);
  analysis('lineage', '样品谱系', '追踪共用制备步骤、样品关系和观测。', [paper, { ...sample, required: true }, version]);
  analysis('series', '系列对照', '梳理控制变量和混杂因素。', [paper, text('control', '对照样品', 'S3'), samples, version]);
  analysis('continuity', '跨版本证据连续性', '检查研究记录能否绑定当前制备修订。', [paper, version]);
  const observe = [paper, metric, samples, number('table', '表格序号'), text('map', '样品别名 JSON', '{"Our work":"nco_hnss"}'), version];
  analysis('observe', '预览表格观测', '仅本地解析原文，列出候选观测，不保存。', observe);
  add('research-observe-save', '保存表格观测', '仅本地解析，保存观测并在可比时进行对照。', observe, 'research', ['observe'], analysisWrite);
  analysis('ingest', '登记研究证据', '登记带样品、来源和版本信息的观测、关系、论断或假设。',
    [area('file', '研究证据 JSON', '{"observations":[],"specimen_relations":[],"claims":[],"hypotheses":[]}')], analysisWrite);
  analysis('disagreement', '比较科学论断', '检查同主题论断间的冲突与证据独立性。', [optionalPaper, area('file', '论断 JSON', '留空读取研究库', false)]);
  analysis('hypotheses', '区分竞争假设', '根据预测和可证伪条件分析候选观测。',
    [area('file', '假设 JSON', '{"hypotheses":[]}')]);
  analysis('structure', '解析晶体结构', '解析项目 data/structures 中的 CIF 或 POSCAR 文件。', [text('structure', '文件名', 'NiCo2O4.cif', true), text('formula', '期望化学式', 'NiCo2O4')]);
  analysis('computation', '准备计算任务', '结构路径限 data/structures/。列出待定参数，不启动计算。',
    [area('file', '计算意图 JSON', '{"question":"计算目标是什么？","observable":"能量差","structures":[]}')]);

  group = '跨论文课题';
  add('research-start', '按变量启动研究', '为跨论文对照指定变量和研究数，课题可在研究任务中继续。',
    [question, metric, optionalPaper, text('formula', '目标相'), text('factor', '制备变量', 'temperature'),
      number('min-studies', '最少研究数'), number('budget', '论文总预算', '3'), number('steps', '本次篇数', '1'), samples,
      select('direction', '事前预测', { '': '不填数值预测', increase: '升高', decrease: '降低', within_tolerance: '在容差内' }),
      text('unit', '单位'), text('tolerance', '容差'), text('discover-query', '公开检索词', '留空不向 Crossref 查询')],
    'research', ['start', work], '将创建课题并本地取证。填写公开检索词时，证据不足可能向 Crossref 发送检索词。是否继续？');
  add('research-synthesis', '综合课题证据', '核对研究独立性、对照条件、可比性和结论。', [study], 'research', ['synthesis']);
  add('research-hypothesize', '修订课题假设', '按已保存课题步骤及其实际读到的证据修订竞争解释。', [study,
    area('file', '假设 JSON', '{"step_id":"…","hypotheses":[]}')], 'research', ['hypothesize'], '将写入该课题的假设历史。是否继续？');

  group = '历史实验回放';
  add('replay-start', '新建回放', '使用本地历史 CSV，不代表前瞻实验。结果保存在 .runtime/replay/。', [run, csv,
    select('policy', '策略', { start: '逐轮选择', baseline: '随机基线', auto: '自适应' }), number('seed', '随机种子', '7', true), budget], 'replay', [],
    '将新建独立回放记录，已有同名记录不会覆盖。是否继续？');
  add('replay-status', '查看回放', '查看可选条件、已揭示历史和剩余预算。', [run], 'replay', ['status']);
  add('replay-choose', '提交本轮预测', '先冻结候选、单相概率和理由，再揭示结果。', [run, round,
    text('candidate', '候选编号', 'c_…', true), text('probability', '单相概率', '0.6', true), text('reason', '选择依据', '', true)],
    'replay', ['choose'], '预测提交后不能撤回。是否继续？');
  add('replay-reveal', '揭示历史结果', '揭示已冻结预测对应的一条历史测量。', [run, csv, round], 'replay', ['reveal'], '将揭示本轮记录并消耗一轮回放预算。是否继续？');
  add('replay-verify', '核对回放记录', '核对 CSV 摘要、候选条件、回合顺序和已揭示测量。', [run, csv], 'replay', ['verify']);
  add('replay-benchmark', '配对比较策略', '用相同种子和预算对照随机与自适应策略。', [csv, text('seeds', '随机种子，逗号分隔', '1,2,3', true), budget,
    area('manual', '已完成的手动回放名称，每行一个', '可留空。若填写，需同源、同预算、同种子', false)],
    'replay', ['benchmark'], '将运行离线回放，并在 .runtime/replay 下新建结果目录。是否继续？');

  group = '导出与维护';
  add('export', '导出样品对照', '生成保留版本和字段归属的独立文件，保存在 exports/。',
    [area('papers', '论文编号:样品编号，每行一组', 'SPINA-0093:S3\nSPINA-0092:s1'), text('conditions', '筛选条件'),
      select('format', '格式', { md: 'Markdown', csv: 'CSV', json: 'JSON' })], 'export', [work], '将新建样品对照文件。是否继续？');
  add('report', '生成工作库报告', '按当前工作库生成论文清单、样品清单、逐篇制备内容和 JSON。', [], 'report', [],
    '将在 reports/ 下新建本次完整报告目录。是否继续？');
  add('backup', '备份项目', '默认只备份知识库，完整包或包含 PDF 的备份可能很大。', [check('full', '包含任务产物和队列'), check('include-sources', '包含 PDF 原件')],
    'backup', [], '将在 backups/ 下新建独立备份，请确认可用磁盘空间。是否继续？');
  const backup = text('backup', '备份目录名', '只填 backups/ 下的目录名称', true);
  add('backup-verify', '校验备份', '核对备份摘要、计数与固定查询。', [backup], 'backup');
  add('backup-restore', '恢复到独立目录', '校验后恢复到 backups/ 下的全新目录，保留当前工作库。', [backup],
    'backup', [], '将复制所选备份到新目录。请确认磁盘空间后继续。');
  add('doctor', '环境诊断', '检查原项目的依赖和凭据是否可用，不发起在线模型测试。',
    [select('scenario', '使用场景', { browse: '浏览', ask: '问答', distill: '蒸馏', all: '全部' })], 'doctor');
  return commands;
}
