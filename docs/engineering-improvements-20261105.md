# SpinA 工程改进实施记录（2026-11-05）

对应文档：`docs/demo-engineering-improvement-review-20261105.md`。本文只记录**已经落地并有测试覆盖**的改动；未实施项在最后一节说明原因，避免把建议写成已完成能力。

## 1. 一句话总结

补齐了三个闭环中缺失的入口：**使用闭环**（只读演示 + 环境诊断 + 候选对照导出）、**质量闭环**（人工核对工作台 + 审核记录 + 结构/版本校验）、**运行闭环**（单实例锁 + 崩溃恢复 + 一致性备份与恢复演练）。没有改动蒸馏、核验、检索的既有语义。

## 2. 按文档条目对照

### 4.1 演示入口与环境诊断（P0）

| 要求 | 实现 |
| --- | --- |
| 明确的只读演示模式，不要求覆盖工作库 | `src/demo.mjs`，默认只读打开 `data/demo/spina.sqlite`；`ExperimentStore.openReadOnly()` 保证不创建、不写入文件 |
| 不调用模型的筛选入口 | `demo search / conditions / sample / evidence`，覆盖金属集合、温度、时长、原料、确认/待核对状态 |
| 统一环境诊断 | `src/doctor.mjs`：Node、项目文件、依赖、演示库/工作库、查询自检、PDF/OCR、对话模型、核验模型、蒸馏密钥；`--online` 才联网 |
| 三个启动场景与分场景依赖 | `doctor --scenario browse\|ask\|distill\|all`；README 新增“三种启动场景”表 |
| 修正“数据不随仓库分发”的旧表述 | 重写 `data/README.md`；README“数据与产物”明确演示库被跟踪；新增 `data/demo/README.md` |

验收方式：

```powershell
npm run demo
npm run demo -- search --metals Ni,Co --limit 5
npm run doctor
npm run doctor -- --scenario distill
```

### 4.2 人工核对工作台（P0）

| 要求 | 实现 |
| --- | --- |
| 按四类问题列出、优先显示影响当前查询的问题 | `listReviewIssues()`：`matching` → `value_unit` → `step_attribution` → `source` 排序，`affects_matching` 与 `confirmed_error` 优先 |
| 同屏展示字段、短引文、页码、父子样品、限定 | `showPaper()` + `review show`：样品树、条件值、证据页码、缺项与来源限制 |
| 四种操作 | `confirm` / `correct` / `keep_conflict` / `request_repair` |
| 保存审核人、时间、理由、前后值、证据、record_ref | `review_actions` 表 + `record.human_review`，同一事务提交 |
| 发布前结构校验与版本冲突检查 | `structuralErrors()`（数据合同、重复 ID、原料引用、共用流程成环、证据来源与页码、匹配项一致性）+ `publishReview()` 的 `PaperState` 比对 |
| 人工确认只覆盖实际核对范围 | 每条决定绑定一个 `field_path` 或 `issue_index`；`--confirm` 整篇确认要求没有剩余抽取问题 |

关键约束（均有测试）：

- 改为 `reported` 必须带 `source_id`、`page`、`quote`。
- 修改数值必须同时给出原文表述 `raw`，避免值与引文脱节。
- 已确认的抽取错误不能通过 `keep_conflict` 改标为原文限制。
- `record_ref` 与库内版本不一致时拒绝提交；提交时再次比对 `PaperState`。
- 审核写入失败会回滚记录更新。

### 4.3 真实任务验收集（P0）

- `evals/tasks/frozen-20261105.json`：24 题，5 类场景，每题带 `success_criteria` 与 `severe_errors`，并冻结三臂协议（SpinA / 通用检索 / 充分证据包）。
- `evals/score-tasks.mjs`：分别统计完整任务成功率、严重事实错误、来源支撑、耗时（中位数/P90）、成本、基础设施失败；未作答不计入成功率但计入覆盖率。
- 协议文档：`docs/real-task-evaluation-20261105.md`。

局限：题集当前基于演示快照，只能验证流程与评分口径；正式评测必须换成与开发集隔离的留出论文。

### 4.4 单实例与崩溃恢复（P0）

- `src/batch-lock.mjs`：项目级 `.batch.lock`，含实例 ID、pid、主机名、心跳、模式、job；`wx` 独占创建；失效判断只在有证据时成立（同主机 pid 已退出，或他机心跳超过 30 分钟）；失效锁归档为 `.batch.lock.stale`。
- `src/batch.mjs`：启动即取锁，第二个进程被拒绝并打印持有者信息；`snapshot()` 顺带刷新心跳，锁被替换时置 `stopRequested`；退出时只删除自己的锁。
- `--status`：锁、控制状态、队列计数、需要处理的任务，不调用模型。
- `--recover`：`reconcileQueue()` 以数据库终态为准重排队列，不调用模型。
- 故障注入测试（`tests/batch-lock.test.mjs`）：进程存活/退出、他机心跳新鲜/过期、锁被替换、释放他人锁、队列中断、事务已提交但队列未更新、产物已写但未提交、等待窗口过期。

### 4.5 备份与恢复（P0）

- `src/backup.mjs`：`VACUUM INTO` 一致性快照；轻量包 / 完整工作包（任务产物、批处理队列、配置摘要）/ `--include-sources`（明确选择原件）。
- `manifest.json`：计数、SHA-256、知识摘要、数据合同版本、来源路径、排除项。
- `--verify`：摘要、计数、样品数、匹配项数与固定查询。
- `--restore`：恢复到空目录，拒绝覆盖既有工作库，恢复后立即比对摘要。
- `--drill`：备份 → 校验 → 恢复 → 再校验，一条命令完成恢复演练。
- 失败不覆盖：先写临时目录，成功后改名；目标存在时直接拒绝。

### 5.1 候选对照与任务级导出（P1）

- `src/export.mjs`：`--paper 论文:样品[:版本]` 或 `--select selection.json`；Markdown/CSV/JSON。
- 每个单元格保留样品与字段归属（〔…〕/`field_path`），导出写入查询条件、时间与每个样品的 `record_ref`。
- 不跨论文合并条件；旧文件不随库更新变化。

### 5.5 发布与持续集成（P1）

- `.github/workflows/ci.yml`：Node 22/24 × Windows/Ubuntu 跑 `npm ci`、`npm run check`、`npm test`、`doctor`、只读演示检索、报告导出、备份恢复演练。
- 单独的 PDF job 安装 Python 3.12、Poppler、CJK 字体并运行 `npm run setup:pdf`，再断言 `tests/pdf-extraction.test.mjs` 与 `tests/image-cache.test.mjs` 的 `# skipped 0`——避免“整体绿色但 PDF 用例一直跳过”。

## 3. 明确没有改变的部分

- 蒸馏/核验/修正的提示词、模型策略、修正上限与发布语义未改。
- `search_spinel_experiments` 与 `search_preparation_conditions` 的匹配语义、单位换算、`needs_review` 判定未改；只把内部实现抽成“可传入已打开 store”的函数，供只读入口复用。
- `deliveryRecord()` 的输出结构未改；新增字段只在记录根部的 `human_review` 与独立审计表。
- 演示库未修改（测试用 SHA-256 与 mtime 断言只读）。

## 4. 未实施项与原因

| 文档条目 | 状态 | 原因 |
| --- | --- | --- |
| 5.2 条件表达与路线约束 | 已实施（后续增量） | 数值类型、受控同义词与三态路线判断已落地，见 `docs/route-constraints-20261105.md`；并行/替换关系仍需显式数据合同 |
| 5.3 统一成本与运行观测 | 未实施 | 现有 `usage` 元数据在交互与批处理两条路径上形状不同，需要先确定计费口径；仓促汇总会产出误导性数字 |
| 5.4 查询索引与迁移 | 未实施 | 文档要求“先测量再建索引”；当前 13.75 MB 演示库不足以证明瓶颈，迁移入口应随索引一起设计 |
| 6.x RAG / 实验反馈 / 多人服务 | 未实施 | 文档明确为 P2，需真实检索缺口、实验数据或部署场景后再做 |

## 5. 验证

```powershell
npm run check     # 语法 + 两个 TypeScript 严格检查
npm test          # 206 个用例（新增 48 个：锁/恢复、审核、备份、演示、诊断、导出、计分）
npm run doctor    # 当前环境全绿
npm run backup -- --drill
```

新增测试文件：

| 文件 | 覆盖 |
| --- | --- |
| `tests/batch-lock.test.mjs` | 单实例锁、失效锁、心跳、释放、队列对账 |
| `tests/review.test.mjs` | 分类、字段定位、四种决定、版本冲突、事务回滚、结构校验 |
| `tests/backup.test.mjs` | 备份、拒绝覆盖、篡改检测、恢复、覆盖保护、演练 |
| `tests/demo-cli.test.mjs` | 只读性（哈希/mtime）、检索、筛选、展开、证据、错误提示 |
| `tests/doctor.test.mjs` | 分场景检查、不泄露密钥、默认不联网 |
| `tests/export.test.mjs` | 归属标注、版本绑定、拒绝覆盖、选择文件 |
| `tests/eval-score.test.mjs` | 题集一致性、分项统计、非法输入 |

后续增量（2026-11-05）：路线约束 `docs/route-constraints-20261105.md`、研究分析层 `docs/research-layer-20261105.md`。当前总计 281 个用例。

## 6. 已知边界

- 人工审核只读库存证据，不重新打开 PDF；`evidence_scope=stored_record` 的语义保持不变。
- 指向整段或派生视图的问题（如 `samples`、`reader_view.samples.*`）无法定位到单一字段，只能保留冲突或请求模型重抽。
- 演示库与工作库严格分离；所有写操作只作用于 `data/distillation/spina.sqlite`。
- 锁的跨主机失效判断依赖心跳时间，不适合把同一份 SQLite 放在网络共享盘上并发写入。
