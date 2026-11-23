# SpinA 研究分析层实施记录（2026-11-05）

对应文档：`docs/ai4s-functional-architecture-proposal-20261105.md`。
本文只记录**已实现并有测试覆盖**的部分，并明确哪些仍是输入合同而非自动能力。

## 1. 一句话总结

在制备知识核心之上增加了一个独立研究分析层：材料身份（F1）、样品状态（F4）、论文内系列（F2）、论断分歧（F3）、竞争假设（F5）、计算准备（F6）。六项能力都有确定性实现，产物带 `provenance` 写入独立的研究库 `data/research/research.sqlite`，**不写回制备记录**。

## 2. 架构落点

文档建议的四层与代码对应关系：

| 层 | 实现 | 说明 |
| --- | --- | --- |
| 交互适配层 | `src/research-tools.ts`、`src/research.mjs` | 只做参数校验、调用与呈现，不实现科学规则 |
| 研究任务层 | `src/research/contracts.ts` 的 `planResearchTask` | 把问题编译成节点、未满足输入、信息域与模型步骤 |
| 领域能力层 | `materials.ts`、`specimens.ts`、`study-design.ts`、`claims.ts`、`hypotheses.ts`、`computation.ts` | 每项能力有输入/输出/前置条件/明确不支持情形 |
| 资料与计算适配层 | `adapters/preparation-reader.ts`、`computation.ts` | 复用现有版本绑定读取；结构文件解析；不解释研究价值 |

没有单独创建 `task-runner.ts`：当前每个确定性能力都可直接调用，计划节点只表达依赖；模型步骤显式列出而不假装由程序执行。文档本身允许“按规模合并文件，不要求一次创建全部空模块”。

## 3. 六项功能

### F1 材料身份与分层关联

`src/research/materials.ts`、`npm run research -- identity|relate`

- 确定化学式由程序解析：支持 Unicode 下标、`_x`/`_{3−x}`、小数系数、括号、结晶水、氧缺位 `O4-δ`。
- 变量式保留符号与定义域，不塌缩为单一组成；定义域可从样品名/说明中的 `x = 0.0–1.0` 读取，并计算元素范围（如 Co 0–1、Fe 2–3）。
- 组成键与元素顺序无关：`NiCo2O4` 与 `Co2NiO4` 相同，`NiCo2O4` 与 `Ni2CoO4` 不同。
- 结构身份只来自原文标注（正/反尖晶石、氧尖晶石）；没有标注时按化学计量给出**候选**并明确 `confirmed: false`，不推晶型或占位。
- 关联分四层：元素集合、计量组成、结构身份、是否同一样品。没有总分；元素相同但计量不同会明确报告。

### F4 样品状态与转化谱系

`src/research/specimens.ts`、`npm run research -- lineage`

- `shared_from` 只生成 `preparation_inherits` 边，注释明确“不是分装、后处理或因果”。
- `aliquot_of`、`deposited_on`、`processed_into`、`state_after`、`observes` 只能通过显式登记产生，必须带 `note`，可选证据。
- 关系端点不在当前记录中时保留为 `external` 节点并列入未解决项，不编造样品。
- 观察只绑定到显式记录的样品；没有记录时返回 `unbound`，并说明“不默认归到初始粉体或制备后状态”。

### F2 论文内样品系列

`src/research/study-design.ts`、`npm run research -- series`

- 从样品及共用祖先构建条件向量：变量、步骤条件（同名条件按出现次序编号）、方法、原料集合。
- 输出四类差异：明确改变、保持一致、未报告（字段存在但状态不是 reported）、未对齐（字段只在一侧出现）。
- 判断状态：`cannot_isolate_variable`、`unresolved_design`、`partially_controlled`、`no_variation`、`insufficient_observations`、`measurement_not_comparable`、`single_variable_contrast`。
- 多个变量同时改变时给出具体变量列表并明确“不能把观察差异单独归因于其中任何一个”。
- 观察按指标配对；单位或测量上下文不同判为不可比；不跨论文合并，不从曲线图读数。
- 新论文的表格观测可由 `npm run research -- observe` 自动抽取并绑定修订版，见 `docs/observation-facet-20261105.md`。

### F3 科学论断图与分歧解释

`src/research/claims.ts`、`npm run research -- disagreement`

- 论断合同：`topic`、`kind`（作者观察/作者解释/计算结果/系统假设）、`stance`、主体、范围（组成/处理/测量）、支持、假设、反证、来源家族、五种关系。
- 校验强制：作者观察必须有直接观察或证据支撑；系统假设的 `origin_family` 必须以 `system:` 开头；引用关系单独存在。
- 分歧分类：真正冲突、范围未对齐、主体不同、证据层次不同、引用非独立支持、无冲突。先对齐主体与范围，再判断矛盾。
- 独立支持按来源家族去重；引用不增加独立来源；系统假设不计入。
- `subject_refs[].material` 提供跨论文的受控材料标签；没有它时只按论文/样品对齐，避免把不同样品当成同一对象。

### F5 竞争假设与区分性观察

`src/research/hypotheses.ts`、`npm run research -- hypotheses`、工具 `identify_discriminating_observations`

- 假设必须有：试图解释的观察、至少一个“可观测量 → 预期”、至少一个可反驳条件；否则拒绝登记。
- 区分性观察由程序判定：两条假设对同一观察量预期不同才算可区分；预期相同或没有共同观察量时输出“现有信息不能区分”。
- 假设产物 `provenance=model_hypothesis`，不进入论文事实表。

### F6 结构计算任务准备

`src/research/computation.ts`、`npm run research -- structure|computation`

- 解析 POSCAR（含 Selective dynamics、Direct/Cartesian、负缩放体积）与 CIF（晶胞、空间群、原子位点、占位）。
- 组成一致性检查：exact / 超胞倍数 / 不匹配 / 变量组成未解决。
- 计算规范：问题、可观测量、候选结构、已固定参数、待决定参数（泛函、赝势、U、磁构型、k 点、smearing、收敛标准）、预期输出与检验的假设。
- 没有结构文件时输出结构需求清单，不编造晶格与坐标；未指定参数不会默认固定；明确“格式检查不等于结构合理，更不等于计算完成”。

## 4. 数据对象与存储

| 表 | 内容 | 写入方 |
| --- | --- | --- |
| `artifacts` | 六类分析产物，带 `provenance`、输入引用、警告与未解决项 | 分析命令与工具 |
| `specimen_relations` | 显式样品关系（分装/负载/后处理/测试后/观察） | `research ingest` / `record_research_objects` |
| `observations` | 结果变量、单位、方法、测量上下文、证据 | 同上 |
| `claims` | 科学论断及关系 | 同上 |
| `hypotheses` | 竞争假设与可反驳条件 | 同上 |

产物 `provenance` 取值：`source_reported`、`deterministic_analysis`、`model_interpretation`、`model_hypothesis`、`simulation_result`。由原文温度计算出的温差是确定性分析；“这个温差造成性能变化”是模型解释，两者不共用一个事实标签。

## 5. 边界如何被代码强制

| 边界 | 强制方式 |
| --- | --- |
| 身份关联 ≠ 物相确认 | 结构身份只来自原文标注；无标注时 `confirmed=false`，`basis=stoichiometry_candidate` |
| 样品继承 ≠ 因果 | `shared_from` 只生成 `preparation_inherits`，不进入转化边；转化边必须显式登记 |
| 文献论断 ≠ 观察 | `kind` 必填；观察类必须有观察/证据支撑 |
| 引用 ≠ 独立支持 | `cites` 不进入独立来源计数 |
| 系统假设 ≠ 文献结论 | `origin_family` 必须 `system:`；产物 `provenance=model_hypothesis` |
| 计算准备 ≠ 计算完成 | 无结构时只输出需求清单；待定参数不填默认值；固定警告写入产物 |

## 6. 使用

```bash
npm run research -- capabilities
npm run research -- plan --type series_analysis --question "作者是否只改变了温度？" --paper SPINA-0093
npm run research -- identity --paper SPINA-0020 --sample S_CoFe_ZrO2_series --database data/demo/spina.sqlite
npm run research -- relate --entity SPINA-0020:S_CoFe_ZrO2_series --entity SPINA-0093:S3 --database data/demo/spina.sqlite
npm run research -- lineage --paper SPINA-0093 --sample S3 --database data/demo/spina.sqlite
npm run research -- series --paper SPINA-0093 --database data/demo/spina.sqlite
npm run research -- ingest --file research-input.json
npm run research -- disagreement --topic activity_origin
npm run research -- hypotheses --file hypotheses.json
npm run research -- structure --file data/structures/NiCo2O4.cif --formula NiCo2O4
npm run research -- computation --file intent.json
```

TUI 内由 10 个研究工具提供同样的能力（含跨版本证据连续性 `check_evidence_continuity`）；`plan_research_task` 用于多步问题，简单检索仍走原有工具。

演示库上的真实输出示例：`SPINA-0020` 的 `Co_xFe_{3−x}O4` 被解析为变量组成，定义域 `x = 0–1` 来自样品名，元素范围 Co 0–1、Fe 2–3、O 4；结构标为“原文标注尖晶石，未说明正/反占位”。

## 7. 验证

```bash
npm run check
npm test        # 259 个用例，0 失败
```

新增 7 个测试文件、53 个用例：

| 文件 | 覆盖 |
| --- | --- |
| `tests/research-materials.test.mjs` | 化学式、变量域、结晶水、结构分层、计量冲突 |
| `tests/research-specimens.test.mjs` | 制备继承边、显式关系、外部端点、观察绑定 |
| `tests/research-study.test.mjs` | 混杂变量、未报告、部分控制、单位/上下文不可比 |
| `tests/research-claims.test.mjs` | 合同校验、六类分歧、独立来源计数 |
| `tests/research-hypotheses.test.mjs` | 不可证伪拒绝、区分/不可区分 |
| `tests/research-computation.test.mjs` | POSCAR/CIF、组成匹配、待定参数 |
| `tests/research-cli.test.mjs` | 端到端命令、只读演示库、产物落库 |

## 8. 未实施与原因

| 文档建议 | 状态 | 原因 |
| --- | --- | --- |
| 从 PDF 自动抽取性能、表征、机理（facet 抽取流水线） | 部分实施 | 表格中的单指标观测已实现（`docs/observation-facet-20261105.md`）；曲线图、表征与机理仍未实施，需要新的抽取合同、核验与评测 |
| 结构数据库检索 / 结构候选生成 | 未实施 | 需要可靠结构来源与许可证评估；当前只读用户提供的 CIF/POSCAR |
| 执行 DFT 或调用计算后端 | 未实施 | 文档明确首版不要求；接口已按 `ComputationSpec` 预留 |
| 独立 `task-runner.ts` | 未实施 | 确定性能力可直接调用；模型步骤显式标注，无需假装自动编排 |
| 跨版本证据连续性 | 已实施（后续增量） | 观察与关系保存化学指纹，见 `docs/evidence-continuity-20261105.md` |
| 跨版本证据连续性 | 已实施（后续增量） | 观察与关系保存化学指纹，见 `docs/evidence-continuity-20261105.md` |
| 跨论文因果效应估计 | 未实施 | 文档明确第二阶段之后再做；当前跨论文只做身份与论断对齐 |

## 9. 与上一份工程文档的关系

上一份文档（`demo-engineering-improvement-review-20261105.md`）的演示入口、人工审核、评测、恢复、备份、导出、CI 保持原样；本次只新增研究层，没有改动制备抽取、检索与发布语义。研究产物使用独立数据库，备份与恢复整库时自然包含，不影响知识库摘要。
