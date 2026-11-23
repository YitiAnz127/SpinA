# 整条路线条件约束实施记录（2026-11-05）

对应文档：`docs/demo-engineering-improvement-review-20261105.md` 的 P1 5.2“从单字段筛选逐步发展到整条路线约束”。
本文记录已实现部分、判定口径与仍然存在的边界。

## 1. 解决什么问题

原 `search_preparation_conditions` 只判断**同一步骤内**的温度、时长和原料。它可以回答“有没有一步是 350 ℃、48 h”，但不能回答：

- 整条路线的最高温度是否低于 400 ℃；
- 整条路线能否在 24 h 内完成；
- 路线里是否用到球磨，或是否避免了球磨。

直接拿单步命中回答这类问题，会把“某一步 350 ℃”误当成“整条路线低于 400 ℃”。本次新增 `search_route_constraints`，把所选样品及其显式共用祖先的全部步骤聚合后再判断。

## 2. 数值类型

`src/distillation/numeric.ts` 把库存原始表述解析为显式类型，始终保留原文：

| 类型 | 示例 | 最高温度判定 | 总时长判定 |
| --- | --- | --- | --- |
| 单值 `single` | `900 °C`、`4 h` | 直接取值 | 直接累加 |
| 区间 `range` | `350–400 °C`、`2–4 h` | 取上界 400 | 取下界/上界 |
| 下界 `lower` | `≥ 400 °C`、`at least 24 h` | 最大值未知 | 至少该值 |
| 上界 `upper` | `≤ 400 °C`、`at most 2 h` | 取上界 | 至多该值 |
| 近似 `approximate` | `about 400 °C` | 无误差范围时待定 | 无误差范围时待定 |
| 分段温程 `program` | `200 °C 1 h → 400 °C 2 h` | 取各段最大值 | 各段保温之和 |
| 升温速率 `program` | `5 °C/min to 400 °C` | 目标温度 400 | 保温未知 |
| 无法解析 `unparsed` | `room temperature`、`a few hours` | 未知 | 未知 |

单位统一换算：温度到 °C（K、°F 可换算），时长到秒（s/min/h/d、中文单位、`a day` 等）。**不使用区间中点**，也不把无法解析的值填成默认值。

## 3. 受控同义词

`src/distillation/synonyms.ts` 只收录真正的翻译/写法等价：

- 步骤：annealing/退火、calcination/煅烧、sintering/烧结、ball-milling/球磨、hydrothermal/水热、sol-gel/溶胶凝胶等。
- 试剂：urea/尿素/CH4N2O、sodium hydroxide/NaOH/氢氧化钠、citric acid/柠檬酸 等。

明确不合并：

- 退火与煅烧、烧结等相关但不同的工艺；
- 水合物与无水物（如硝酸镍与六水合硝酸镍）；
- 浓度规格（1 M 与 0.1 M）；
- 易混淆缩写（如 GO 不自动等同 graphene oxide）。

## 4. 路线聚合口径

`src/distillation/route.ts`：

1. 取所选样品及 `shared_from` 祖先链，祖先步骤在前、自身步骤在后。
2. 每一步收集温度与时长条件；样品级但未绑定步骤的变量单独列入 `unbound_conditions`，不参与聚合。
3. 最高温度：所有已报告温度的步骤取最大值；显式未报告或无法解析的温度使结果 `undetermined`，除非已有步骤明确超过上限（此时 `violated`）。没有温度条件的步骤按未知处理。
4. 总时长：每一步都需要可解析时长；缺少任一步只给已知下界，结果 `undetermined`。已知下界已超过上限时 `violated`。
5. 操作：必需操作按同义词匹配，命中 `satisfied`，未命中 `undetermined`（库内未记录不等于未使用）；排除操作命中 `violated`，未记录时为 `undetermined`。
6. 汇总：任一 `violated` → `violated`；否则任一 `undetermined` → `undetermined`；否则 `satisfied`。

返回 `assumptions`，明确“步骤按记录顺序视为顺序执行，记录没有并行或替换标记，本工具不推断这些关系”。

## 5. 接口

```bash
npm run demo -- route --max-temp 400 --max-hours 24 --json
npm run demo -- route --metals Ni,Co --require 退火 --forbid 球磨
```

Pi 工具 `search_route_constraints` 使用同一实现。参数：

```text
metal_elements / match / include_uncertain
max_temperature               整条路线最高温度上限（°C）
max_total_duration_hours      整条路线总时长上限（h）
required_operations           必需操作（同义词匹配）
forbidden_operations          排除操作
limit / offset
```

至少提供一个温度、时长或操作约束；金属集合只是附加过滤。

## 6. 与单步筛选的分工

| 问题 | 工具 |
| --- | --- |
| 有没有一步在 350 ℃、48 h | `search_preparation_conditions` |
| 整条路线最高温度是否低于 400 ℃ | `search_route_constraints` |
| 整条路线能否一天内完成 | `search_route_constraints` |
| 是否用到球磨 / 是否避免球磨 | `search_route_constraints` |
| 某个数值来自哪句话 | `get_preparation_evidence` |

单步工具仍保留 `needs_review`、`unevaluable_samples` 等字段；路线工具新增 `satisfied` / `undetermined` / `violated` 计数与每个样品的 `unknown_steps`、`reasons`。

## 7. 验证

本次新增 22 个用例：`tests/numeric.test.mjs`（7）、`tests/route.test.mjs`（13）、`tests/backup.test.mjs` 的研究产物备份（2）。覆盖：

- 单值、区间、上下界、近似、分段温程、升温速率、冠词时长、不可解析；
- 区间取上界而非中点；
- 单步低温不能让整条路线满足低温上限；
- 未报告温度 → `undetermined`；
- 共用祖先步骤计入子样品路线；
- 缺少时长只给下界；
- 分段温程的最大温度与保温之和；
- 中文/英文同义词匹配、必需操作缺失、排除操作命中；
- 样品级变量未绑定步骤时只报告、不聚合；
- 金属过滤、三态计数与排序、非法参数拒绝。

`npm test` 共 281 个用例，0 失败。

## 8. 仍存在的边界

- **并行与替换分支**：记录没有显式标记，当前一律按顺序执行。若后续加入并行/替换关系，需要先扩展数据合同，再修改聚合。
- **必需操作缺失**：只能报 `undetermined`。要判定“实际未使用”，需要来源声明完整且经人工确认。
- **总时长**：任何一步缺少时长都会使结果不确定；这是有意保守，不提供估计值。
- **温度缺失**：任一步骤温度缺失会使最高温度无法确定，除非已知步骤已超过上限。
- **跨论文合并**：不支持。每条路线只来自同一论文的一个样品及其祖先。

## 9. 顺带修复

研究分析层引入的 `data/research/research.sqlite` 原先不在备份范围内。本次 `--full` 备份包会一并快照该库，`--verify` 比对五张表的计数，`--restore` 恢复到 `data/research/`；轻量包仍只含制备知识。
