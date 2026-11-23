# 论文表格观测抽取实施记录（2026-11-05）

对应需求：先打通“论文表格 → 两个样品 → 可比性判断 → 差值及依据”，为 F2（系列分析）、F3（论断）、F5（假设）提供自动输入。

## 1. 解决什么问题

此前 `analyze_sample_series` 只能消费**已登记**的观察；新论文的样品、指标、单位、测量方法和条件仍需人工录入。本次新增 `observe` 命令与 `extract_paper_observations` 工具：

1. 读取论文原件中的表格（pdfplumber 行列与页面坐标）。
2. 按指标找到表头与数值列，解析单位与数值。
3. 把表格里的样品标签配对到已入库样品。
4. 从页面文字与表格条件列提取测量方法、光源、牺牲剂、电解质等条件。
5. 以 `source_reported` + 当前 `record_ref` 写入研究库。
6. 至少两个样品时，自动调用 F2 输出可比性判断、差值与依据。

## 2. 支持的指标

首版以产氢速率为目标指标，同时提供几个同结构的指标组：

| 指标键 | 表头别名（示例） |
| --- | --- |
| `h2_evolution_rate` | H2 evolution rate、hydrogen evolution rate、H2 production rate、产氢速率、析氢速率 |
| `oer_overpotential` | overpotential、过电位、η10 |
| `specific_capacitance` | specific capacitance、比电容 |
| `degradation_rate_constant` | degradation rate constant、rate constant、kapp、降解速率常数 |
| `conversion` | conversion、转化率 |

也可以直接传表头文字（如 `"H2 evolution rate"`），按字面匹配。

## 3. 表格解析规则

- **表头**：扫描每一行，找到包含指标别名的单元格；同一表格只取第一个命中。
- **样品列**：表头含 sample/catalyst/material/photocatalyst/electrode/样品/催化剂/材料/电极 的列；没有时用第一列。
- **单位**：优先取表头括号/方括号内的单位（如 `(umol g-1 h-1)`、`[mV]`）；没有时取表头下一行的括号单位。
- **数值**：支持 `120`、`1.2 × 10^2`、`1.2e2`、`180 ± 5`；`n.r.`、`–`、`N/A` 记为跳过并列出原因。
- **多行表头**：只支持“表头 + 一行单位”的形式；合并单元格与多级表头会明确报告未解决，不猜测。
- **样品配对**：
  - 精确匹配 local_id、name、aliases（忽略大小写、空格、连字符）。
  - 唯一包含匹配记为 `medium` 置信度并提示复核。
  - 多个候选、无候选或空标签进入 `unmatched_labels`，附候选样品 ID，**不自动猜一个**。
  - `--map '{"表标签":"样品ID"}'` 可手动绑定；映射到不存在样品会报错。
- **条件提取**：
  - 页面文字：光源（`300 W Xe lamp`、`AM 1.5G`、`λ > 420 nm`）、牺牲剂（TEOA、甲醇、Na2S 等）、电解质（`1.0 M NaOH`）、助催化剂、方法（photocatalytic/electrocatalytic）。
  - 表格条件列：同样规则，解决“条件写在表格里而不是正文”的情况。
  - 一个条件都没有时 `context_status=unknown`，不补默认值。

## 4. 可比性判断

观察写入后，`analyze_sample_series` 按以下顺序判断（任一不满足即 `incomparable`，`delta=null`）：

1. 指标相同；
2. 单位字符串相同（`mV`/`umol g-1 h-1` 等已规范化）；
3. 记录修订版与当前记录一致（`record_ref` 的 version、revision、verified_at 全部匹配）；
4. 测量方法非空且双方相同；
5. 测量条件键集合非空、双方都存在且值相同。

只有全部满足才输出 `comparability=comparable` 与差值。缺少方法或条件时输出 `measurement_not_comparable`，并说明缺什么；不会只给一个看起来精确的差值。

## 5. 跨版本绑定

- 每条观察写入时保存 `record_ref`（论文、版本、修订号、核验时间）。
- 论文重新蒸馏后，旧观察的 `record_ref` 与当前记录不一致，比较结果标记 `evidence_version.status=stale`，`comparable=false`，并提示“需按当前版本重新抽取”。
- 样品关系（`specimen_relations`）同样保存 `record_ref`，为后续“新版是否沿用同一实验样品”提供基础。
- 旧研究库通过 `PRAGMA table_info` + `ALTER TABLE` 自动补列，不需要手工迁移。

## 6. 使用

```bash
# 预览，不写库
npm run research -- observe --paper SPINA-0081 --metric oer_overpotential \
  --database data/demo/spina.sqlite --no-save

# 写入观察，并自动做系列对照
npm run research -- observe --paper SPINA-0093 --metric h2_evolution_rate \
  --sample S3 --sample S4 --database data/demo/spina.sqlite

# 手动绑定表格标签
npm run research -- observe --paper SPINA-0081 --metric oer_overpotential \
  --map '{"Our work":"nco_hnss"}' --no-save
```

TUI 内使用 `extract_paper_observations`，参数相同；`save` 默认 true，`comparison` 在至少两个样品时返回。

真实示例（SPINA-0081 的过电位表）：

```text
指标 oer_overpotential（表头「Overpotential at a current density of 10 mA/cm2 [mV]」）
扫描表格 1 个；候选观察 1 条
nco_hnss | NCO-HNSs on FTO… | 340 | mV | 未记录
未匹配：Core-shell NiCoO2…（候选 nco_nrs、nco_hnss、nco_hnss_ldh）
```

参考行不会被自动映射成本文样品；需要人工确认后才能用 `--map` 绑定。

## 7. 验证

新增 `tests/research-observations.test.mjs`（14 个用例）：

- 表格行 → 样品、数值、单位、方法、条件、证据、`record_ref`；
- 未匹配标签与 `n.r.` 分别列出；
- 科学计数法、± 不确定度；
- 无指标列 → 明确不支持；
- 表头下单位行；
- 手动映射；
- `table_index` 选择；
- 抽取 → 写入 → F2 差值 60、`single_variable_contrast`；
- 缺少测量条件 → `measurement_not_comparable`、`delta=null`；
- 旧修订观察 → `stale`、不可比；
- 化学式被改写 → 旧差值被阻断；
- 旧研究库自动补 `record_ref` 列。

`npm test` 共 324 个用例，0 失败。

## 8. 边界

- **只读表格，不读曲线图**。图中数值仍需人工录入或后续图形抽取。
- **不处理合并单元格与多级表头**；这类表格会报告未解决，不猜列。
- **不自动绑定参考文献行**。表格里的 `Ref.[1]` 等不是本文样品，必须人工确认。
- **需要原件**。演示库只有结构化记录，没有 PDF 时 `observe` 会明确报错；`data/paper/` 不在仓库中。
- **单位不做换算**。`umol` 与 `mmol` 视为不同单位，避免静默换算错误；需要换算时先人工确认。
- **条件缺失不补**。没有方法/条件时不做定量对比，这是有意保守。

## 9. 后续（本次未做）

- 任务执行器（自动传递中间产物）与计算后端接入；
- ~~跨版本“同一实验样品”的连续性判断~~（已实施，见 `docs/evidence-continuity-20261105.md`）；
- 留出论文上的同底模对照评测；
- 更多指标与曲线图数值抽取。
