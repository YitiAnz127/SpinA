# 跨版本证据绑定实施记录（2026-11-06）

对应需求：论文重新蒸馏后，仍能判断旧观察对应哪个修订版、新版是否沿用了同一个实验样品；路线中的继承关系需要明确表达，而不是只能给“无法判断”。

## 1. 问题

此前观察只记录 `paper_id` + `sample_id`。重新蒸馏后：

- 修订号变了，观察看起来“过期”，但不知道是**同一样品换了修订**还是**样品被改写成另一种材料**；
- 样品 ID 若被模型重新编号，旧观察直接失去归属，却无法判断它是否只是换名；
- 两者都只能报“需重新抽取”，读者无法决定是复核数值还是重新读全文。

## 2. 化学指纹

`src/research/specimen-identity.ts` 为每个样品计算两个键：

| 键 | 内容 | 用途 |
| --- | --- | --- |
| `chemistry_key` | 目标相化学式（规范化）+ 金属元素集合的 SHA-256 前 16 位 | 判断“是不是同一种材料” |
| `label_key` | name + aliases 规范化 | 判断“是不是同一个标签” |

规范化包括：Unicode 下标（`NiCo₂O₄` → `nico2o4`）、全角字符、各种减号、空白。金属元素优先取记录里已派生的 `metal_elements`，缺失时从化学式派生，保证同一记录在两种形态下指纹一致。

没有目标相时回退到 `nominal_composition`；两者都没有时 `chemistry_key` 为空，连续性判为 `unverifiable`，不猜。

## 3. 连续性判定

`src/research/continuity.ts` 对每条观察与关系逐项判定：

| 状态 | 含义 | 能否沿用 |
| --- | --- | --- |
| `current` | 绑定的就是当前修订 | 可直接复用 |
| `same_specimen` | 样品 ID 与化学指纹均未变，但修订已更新 | 需按当前版本复核数值 |
| `relabelled` | 样品 ID 消失，恰好一个样品化学指纹一致 | 需人工确认是否同一批样品 |
| `redefined` | ID 未变，化学指纹变化 | **不能沿用** |
| `missing` | ID 消失且没有唯一匹配（含多个同指纹候选） | **不能沿用** |
| `unverifiable` | 旧行没有指纹，或记录没有可比的组成 | **不能沿用** |

关键取舍：

- **唯一匹配才算换名**。两个样品化学指纹相同且原 ID 消失时，判 `missing` 并列出候选，不自动绑定。
- **指纹相同不等于同一物理批次**。`same_specimen` 只说明记录一致；合成批次、取样位置仍可能不同。
- **关系需要两端都成立**。任一端 `redefined`/`missing`，整条关系标记为不可沿用，因为这条边可能已连接不同材料。

## 4. 系列分析的输出变化

`analyze_sample_series` 遇到过期观察时，不再统一说“需重新抽取”，而是分两种：

```text
样品化学指纹未变，但修订已更新；需按当前版本复核数值后再用
样品已不是原记录中的材料：样品 ID 未变，但目标相化学指纹变化（nife2o4 → ni0.5zn0.5fe2o4）…
```

两者都仍然 `comparable=false`、`delta=null`——差别只在下一步该做什么，不放松可比性门槛。

## 5. 路线结构

`search_route_constraints` / `npm run demo -- route` 新增 `route.structure`：

```json
{
  "ordering_basis": "record_order",
  "parallelism_known": false,
  "replacement_known": false,
  "inheritance": [{ "sample_id": "S1", "shared_from": null }, { "sample_id": "S2", "shared_from": "S1" }],
  "inherited_step_count": 2,
  "warnings": ["记录未标注并行或替换关系；路线按记录顺序聚合，不代表已验证的工序顺序", "其中 2 个步骤来自共用流程，需核对是否适用于本样品的实际分支"]
}
```

每个步骤新增 `origin: 'own' | 'inherited'`。这是**表达边界**而不是补数据：记录里没有并行/替换标记时，工具明确说明顺序来自记录顺序，不伪装成已验证的工序图。

## 6. 使用

```bash
# 抽取并写入观察（自动带修订版与指纹）
npm run research -- observe --paper SPINA-0081 --metric oer_overpotential

# 重新蒸馏后检查哪些证据还能用
npm run research -- continuity --paper SPINA-0081
npm run research -- continuity --paper SPINA-0081 --json

# 手动登记的关系与观察同样自动打指纹
npm run research -- ingest --file research-input.json
```

TUI 内对应 `check_evidence_continuity`，产物类型 `evidence_continuity`，写入 `data/research/research.sqlite`；该能力也登记在 `npm run research -- capabilities` 的能力合同中（含明确不支持的情形）。

真实演示库输出（SPINA-0081，未重新蒸馏）：

```text
SPINA-0081 · 当前 r1（uncertain，2026-10-16T09:55:30.475Z）
观察 1 条：可直接复用 1；需按当前版本复核 0；无法归属 0
关系 0 条：可沿用 0；需处理 0
current  nco_hnss  oer_overpotential  r1@2026-10-16  观察绑定当前修订
```

## 7. 验证

新增 `tests/research-continuity.test.mjs`（16 个用例）：

- Unicode 下标与空格不拆分同一化学式；
- 描述性标签的连字符写法（`Ni-Co oxide` / `NiCo oxide`）视为同一组成；
- 变量式 `3-x` 的减号保留，不与 `3x` 合并；
- 元素集合相同、计量不同 → 不同指纹；
- 缺少派生字段时从化学式派生金属；
- 无组成 → `unverifiable`，不猜；
- 未变样品 → `same_specimen`；
- ID 复用但化学式改变 → `redefined`；
- 换名且化学指纹唯一 → `relabelled`；
- 两个同指纹候选 → `missing`（不自动绑定）；
- 旧行无指纹 → `unverifiable` / `missing`；
- 当前修订 → `current`，可直接复用；
- 重新蒸馏后同一样品 → 需复核而非静默复用；
- 化学式被改写 → `orphaned`；
- 关系两端均成立才 `reusable`；
- 表格抽取出的观察自带匹配样品的指纹。

`tests/research-observations.test.mjs` 增加“改写化学式后旧差值被阻断”的用例；`tests/route.test.mjs` 增加两个结构表达用例。

`npm test` 共 324 个用例，0 失败。

## 8. 边界

- **不保留历史修订全文**。指纹是摘要，不是旧记录副本；需要逐字段对比时必须重新读取旧版本或备份。
- **指纹只覆盖目标相与金属集合**。晶型、阳离子占位、纯度变化不一定改变指纹，仍以 `material_identity` 的分层结果为准。
- **`shared_from` 仍不是物理转化**。`route.structure` 只说明继承关系与顺序来源，不推断分装、负载或后处理。
- **并行/替换仍无数据合同**。要真正表达分支，需要在蒸馏合同中增加步骤关系字段；当前只如实报告“未标注”。

## 9. 后续

- 研究计划执行器（自动传递中间产物）；
- 计算支线的外部结构检索与真实后端；
- 留出论文上的同底模对照评测。
