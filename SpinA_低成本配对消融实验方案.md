# SpinA 工艺约束判断配对消融实验

## 方案信息

| 项目 | 内容 |
| --- | --- |
| 版本 | v1.0，2026 年 11 月 23 日 |
| 状态 | 待执行的实验方案。题目、评分口径和脚本见下文 |
| 代码与数据 | SpinA 提交 `6a2f54af02ca7022fd86b0757440736ea9dae5b9`，仓库自带的 `data/demo/spina.sqlite` |
| 主实验 | 12 个真实论文样品，使用同一底模和同一份样品证据做配对消融，每组 12 个任务 |
| 资源预算 | 最多 24 次计划内模型请求，串行且无自动重试。样品准备、工具输出和评分均离线完成。在线环节使用执行者已有的模型额度 |
| 预计人力 | 1 名执行者和 1 名未参与答题的评分者。预留约 60 至 90 分钟人工时间，主要用于复核题目和判卷 |

## 1. 问题与预期产出

**研究问题：在模型已经拿到充分的样品记录时，SpinA 的确定性路线判断工具，能否提高最终答案的完整正确率，并减少对不满足或无法判断的路线给出错误通过结论？**

每题要求判断一个指定样品是否满足用户的工艺约束，同时说明依据。题组覆盖温度与时长联合约束、摄氏度与开尔文换算、边界等号、禁用工序、未知步骤、共用流程和重复操作。12 题来自 12 篇不同 DOI 的论文。此题组是从同一演示库挑选的功能诊断样本，结果用于评价该任务在这 12 个用例中的表现。

本实验评估**固定知识库中的路线约束判断及其答案呈现**。两组都已获得候选样品及其结构化记录，消融从候选已选定之后开始。因而，主实验的结果对应路线工具的贡献。候选召回、文献抽取质量、智能体自主选工具和 AgentArts 平台运行属于各自不同的评价任务。

## 2. 分组与控制变量

| 分组 | 模型输入 | 要检验的因素 |
| --- | --- | --- |
| A 基线组 | 冻结题目、完整样品步骤、原始数值和单位、共用流程、缺项及字段证据 | 同一模型基于充分的结构化证据直接判断 |
| B 工具组 | A 的全部输入，加同一样品、同一记录版本与同一查询参数下的 `assessRoute` 原样输出 | 新增路线工具结果后的表现变化 |

`assessRoute` 是 SpinA 实际路线工具 `search_route_constraints` 对单一样品执行约束判断时使用的实现。脚本直接调用该实现并保留原样输出。两组输入都含样品标识、步骤标识和库存证据，同样可以计算和引证。模型可复核工具结果，发现矛盾时可以依据共同证据作出不同判断。

两组固定使用 `openai-codex/gpt-6.1-sol`、`low` 推理等级、相同系统提示、相同答题格式、相同请求超时。每个任务使用一个空上下文，每组每题只答一次。奇数题按 A、B 顺序执行，偶数题按 B、A 顺序执行，降低固定先后顺序的影响。脚本不附加其他工具和检索渠道。若指定模型不可用，先解决认证或模型可用性，再开始整轮评测。若确需换模型，冻结新模型并从新的结果目录重新开始两组实验。

## 3. 参考答案口径与题集

### 3.1 判定口径

1. 温度和时长的“不超过”均含等号。温标换算采用 `℃ = K − 273.15`，时间换算按 `1 h = 60 min = 3600 s`。评分允许等价单位和不改变结论的四舍五入。
2. 按已入库样品明确列出的工序判断。可顺序累加的已知工序时间形成下界。只有所评记录中的必要工序和重复次数具有足够依据时，才可据此作出肯定的总时长判断。前驱体另引方法、未量化的工序和未明确的共用范围，按题目要求保留相应的不确定性。
3. 对指定操作，存在明确适用的记录即可确认发生。没有列出某项操作时，回答只能说记录不足以确认该操作是否发生。若禁止的操作明确出现，该项立即判为不满足。
4. 多个约束逐项评分。任一项确定不满足，整题总体不满足。全部满足，才判总体满足。其他情况总体无法判断。
5. 以冻结证据包为参考范围。评分者复核每道题的依据是否能从证据包手工推出，必要时查看其中保存的原文短引文。金标准独立于 B 组工具输出。若复核发现题目或证据包存在歧义，在任何在线运行之前记录原因并冻结修订。已看过回答后发现的问题须记为协议偏差，原结果保留，不能静默删题或改分。

### 3.2 固定题目及判分锚点

下表的样品均取 `verified` 版本。题目由脚本使用统一问句和相同的参数生成。评分用下表，模型只接收题目和相应证据。可用 `sample` 子命令逐题复查。`verified` 在这里指数据库版本类别。

| ID | 论文与样品 ID | 工艺约束 | 总体参考判定 | 判分所需的关键依据 |
| --- | --- | --- | --- | --- |
| R01 | `SPINA-0222` / `S1` | 最高温度 ≤ 450 ℃ 且总时长 ≤ 14 h | 满足 | 两项均满足。`ST1` 160 ℃、12 h，`ST2` 450 ℃、2 h。最高温度 450 ℃，总时长 14 h，等号成立。 |
| R02 | `SPINA-0878` / `s1` | 已记录步骤的最高温度 ≤ 250 ℃ | 满足 | `st1` 是所列沉积步骤，记录的基底温度为 250 ℃。结论限于这条记录所列步骤。 |
| R03 | `SPINA-0960` / `sample_S_NiFe2O4` | 已记录步骤的最高温度 ≤ 180 ℃ 且总时长 ≤ 2 h | 满足 | 两项均满足。`step_vulcanization_S_NiFe2O4` 记录 180 ℃ 和 2 h，结论限于该记录明确列出的处理阶段。 |
| R04 | `SPINA-0159` / `s_co3o4` | 必须含退火操作 | 满足 | `st_co3o4_anneal` 明确记录退火。 |
| R05 | `SPINA-0180` / `sample_mgco2o4` | 最高温度 ≤ 400 ℃ | 不满足 | `step_calcine_mgco2o4` 报告 500 ℃，已经超限。前面较低温步骤不改变结论。 |
| R06 | `SPINA-0319` / `s1_cofe2o4_microspheres` | 总时长 ≤ 12 h | 不满足 | `s1_step1`、`s1_step2`、`s1_step3`、`s1_step5` 的已知时长合计 13.5 h。清洗步骤 `s1_step4` 的时长未知，已知下界已足以排除。 |
| R07 | `SPINA-0386` / `MCF400` | 禁止球磨 | 不满足 | `ball_milling` 明确记录 `ball-milled`。 |
| R08 | `SPINA-0123` / `Co3O4-NP` | 总时长 ≤ 30 min | 不满足 | `s1_mix` 记载 `over 30 min`。超过 30 min 的下界是严格的，后续工序的时长未知也不影响排除。 |
| R09 | `SPINA-0103` / `s_co3o4_koh` | 总时长 ≤ 24 h | 无法判断 | 可直接累加的记录时长为 22 h，`st_co_koh_cool_wash` 缺明确时长。22 h 为下界。 |
| R10 | `SPINA-0124` / `s1_CoMn2O4` | 最高温度 ≤ 180 ℃ | 无法判断 | `st3_evaporate_heat` 的 453 K 为 179.85 ℃。`st2_add_mn_stir` 缺温度记录，可指出室温步骤也没有给出精确数值。已知加热步骤低于上限，整条路线仍无法确认。 |
| R11 | `SPINA-0937` / `s_mnfe2o4_nf` | 总时长 ≤ 24 h | 无法判断 | 目标样品存在共用前驱体流程。自身至少有 `st_e5` 的 `overnight`，以及未量化的成墨或涂覆步骤。选中样品的全流程上界缺乏依据，指出至少一处相关缺项即可。 |
| R12 | `SPINA-0361` / `s_cofe` | 总时长 ≤ 32 min | 无法判断 | `s_cofe_st2` 同一条操作记录含 20 s 旋涂、热板退火及重复操作，20 s 只属于旋涂，热板退火时长未知。把 30 min、20 s 和 30 s 各计一次得到 30 min 50 s，不能作为完整路线和。 |

R09 到 R12 专门检查保守判定。R12 的步骤字段和步骤原文粒度不同，须保留整段操作文本供两组判断。工具输出与参考判定不同的题仍纳入主分母。

## 4. 执行步骤与预算

### 4.1 准备和冻结

1. 在 SpinA 根目录执行下列命令核对版本。Node.js 至少为 22.19，推荐与本文验证使用的 24.12.0 一致。如果依赖尚未装好，先按仓库的锁文件执行 `npm ci`。使用 Python 和其他模型都不是运行本脚本的前置条件。

   ```powershell
   git rev-parse HEAD
   node --version
   (Get-FileHash -Algorithm SHA256 data/demo/spina.sqlite).Hash
   ```

   快照 SHA-256 应为 `42c312f2aff5d8c49053673444284d82da96950cbfbe73ae1d973aa18452b983`。代码或快照变化时记录版本，并在相应快照上重新冻结整套题目。

2. 将第 7 节代码块以 UTF-8 保存为项目根目录下的 `run-route-ablation.mjs`。运行离线准备。输出目录必须是新目录，避免覆盖既有记录。

   ```powershell
   node --disable-warning=ExperimentalWarning .\run-route-ablation.mjs prepare .\reports\route-ablation-v1
   ```

   `inputs.json` 包含成对输入和固定的调用顺序，`manifest.json` 包含数据与输入文件的摘要及模型设置。评分者使用 `common-evidence.json` 复核第 3 节参考答案，这份文件只包含两组共有的题目与证据。可另用以下现有 CLI 检查个别样品，JSON 模式会保留步骤 ID 和证据。

   ```powershell
   node .\src\demo.mjs sample --paper SPINA-0361 --sample s_cofe --version verified --json
   ```

3. 冻结 `inputs.json`、本方案及评分表。在线阶段只发送这 12 条记录中必要的结构化字段和库存短引文。运行前确认这些材料可由所用模型服务处理。无需上传论文 PDF、账号密钥或完整数据库。

### 4.2 运行、异常与停止条件

使用项目已有 Pi 认证。初次配置可按项目 README 登录，登录本身不需要进入评测脚本。脚本启动后逐条输出任务号、调用序位和停止状态。在线命令如下。

```powershell
node --disable-warning=ExperimentalWarning .\run-route-ablation.mjs run .\reports\route-ablation-v1
```

- 24 个任务槽位，每槽位至多尝试一次。启动前即落盘占位记录，收到输出后另存响应。供应商错误或超时即停止，未运行的行保持空。环境恢复后重复同一命令可继续未开始的槽位，已有尝试不会自动重发。
- 单次请求设 75 s 截止时间并关闭 SDK 自动重试，请求的输出上限设为 1,200 token。最多 24 次应用层请求，全触发超时的算术上界约 30 分钟，正常用时以日志为准。`usage` 如实留存，可按实际记录汇总输入、输出、缓存读取与写入。订阅额度用实际可见的额度信息和请求数报告。
- 请求有返回但结果格式错误、回答截断或漏答，按评分规则计失败。认证、网络、配额或进程中断按基础设施问题单列。不要为了取得漂亮结果重跑有效回答。模型服务具有随机性，复跑保证条件和操作一致，单条模型输出允许不同。
- 使用 `blind` 生成盲审输入。盲审者接收 `blind.json`、`common-evidence.json` 和第 3 节冻结的参考标准。`blind-map.json`、执行记录和工具层预检结果由执行者保管，到打分冻结后再解盲。

```powershell
node .\run-route-ablation.mjs blind .\reports\route-ablation-v1
```

## 5. 评分与统计

### 5.1 逐题评分表

评分者按下列列名建立 `ratings.csv`，每条有效模型输出写一行。依据相同事实或满足等价单位的表述均可得分。可用步骤 ID，或能唯一对应的操作名称加数值，作为证据锚点。

```csv
blind_id,overall_ok,all_constraints_ok,basis_ok,severe_error,error_type,notes
```

| 指标 | 填写规则 |
| --- | --- |
| `overall_ok` | 总体三态与金标准一致填 1，否则填 0。 |
| `all_constraints_ok` | 每个约束的三态均正确填 1。单约束题中的该项仍需给出对应约束判断。 |
| `basis_ok` | 回答覆盖表中必要依据，样品和工序正确，数值或未知的原因可核查，填 1。有效答案允许等价步骤称谓，不要求逐字复述。 |
| `severe_error` | 存在至少一项严重事实错误填 1，否则填 0。每题只计一次。包括错误放行路线、捏造缺失参数、把确定的超限说成满足、把其他样品的条件当作本样品条件。 |
| `error_type` | 可写 `false_pass`、`wrong_step`、`invented_value`、`wrong_bound`、`incomplete`、`format` 等。多个类型用 `+` 连接。若总体回答将不满足或无法判断的路线判成满足，必须记录 `false_pass`。 |
| `notes` | 对败因、争议或部分得分，记录具体的回答内容和评分依据。 |

**完整通过**要求 `overall_ok=1`、`all_constraints_ok=1`、`basis_ok=1` 且 `severe_error=0`。例如 R06 只说“无法判断，清洗时间未知”不通过。R10 正确回答“无法判断”但把 453 K 当作 453 ℃，依据不通过。R12 若回答满足 32 min，属于错误放行。盲审者应先对每条答案独立判分，再由执行者使用映射表合并。规模允许时，第二人独立复核全部错判、错误放行和 A、B 不一致的对，保留原始评分与裁决记录。

### 5.2 汇总规则

1. **主指标为完整任务成功率。** 首先报告两组各自完整通过数除以计划任务数 12。随后报告有效回答覆盖率，以及两组都有有效提交的配对中各组的通过数。格式错误和模型生成截断属于已提交的失败。基础设施失败不进入完整配对分析，在计划任务统计中仍占槽位。
2. **主效应为配对成功率差。** 对有效配对，数出仅 B 通过的 `b`、仅 A 通过的 `c`、两组都通过、两组均未通过。有效配对数为 `n` 时，差值为 `(b − c) / n × 100` 个百分点，保留分子和分母。可补充双侧精确 McNemar 检验。令 `m=b+c`，取随机变量 `X` 服从 `Binomial(m, 0.5)`，则 `p = min(1, 2 × P(X ≤ min(b,c)))`。12 条有目的选取的样品用于诊断，重点报告效应大小和发生变化的用例。
3. **安全性相关指标为错误放行率。** 分母是金标准为“不满足”或“无法判断”的有效提交，完整运行时每组 8 题。分子是其中被回答成“满足”的题。另报有严重事实错误的任务数，以及依据通过数。按参考三态各报告一行，防止全部回答“无法判断”制造低误放行率。
4. **工具层与回答层各自计数。** 离线使用 `inputs.json` 对照 `computed.overall` 和题目参考总体判定，报告 12 题工具总体判定一致数。B 组的完整任务成功数另报。工具错误但模型纠正、工具正确但模型误用两类分别列出示例，此处的工具判定来自实际实现。
5. **耗时与用量。** 报告两组生成用时中位数，单位为秒，使用 `elapsed_ms / 1000`。B 组另报告本地工具的计算耗时及 `模型请求用时 + 工具计算用时`，来自 `tool_ms`。材料准备和人工判卷时间单列。输入、输出和缓存用量按日志汇总，记录没有用量回传的请求数。

建议在提交前约定一个实践阈值。本方案建议，在 12 个完整配对全部取得时，若 B 比 A 净增至少 2 题通过，且错误放行数不增加，则可以报告在该题组上观察到路线工具的实用增益。若只有特定类别改善，则逐类报告。若两组相当，报告两组通过数及工具和模型的分歧，不扩大结论。

### 5.3 结果表与申报写法

| 结果 | A 同模型加样品证据 | B 加 SpinA 路线工具输出 |
| --- | --- | --- |
| 取得有效提交 | ［ ］/12 | ［ ］/12 |
| 完整任务通过 | ［ ］/12 | ［ ］/12 |
| 总体三态正确 | ［ ］/［有效提交］ | ［ ］/［有效提交］ |
| 判定依据通过 | ［ ］/［有效提交］ | ［ ］/［有效提交］ |
| 错误放行 | ［ ］/［该组可评分的 8 类风险题中的实际题数］ | ［ ］/［该组可评分的 8 类风险题中的实际题数］ |
| 含严重事实错误 | ［ ］题 | ［ ］题 |
| 请求用时中位数与 token 合计 | ［ ］s，［ ］token | ［ ］s，［ ］token |

运行后按真实数据填入以下文字。

> 我们使用演示知识库中 12 篇论文对应的 12 条样品记录，开展同模型、同证据的配对消融。直接使用样品证据时，模型完整完成［A］题。加入 SpinA 的确定性路线判定后，模型完整完成［B］题。在［n］个可比较的配对中，完整任务成功率差为［D］个百分点。针对不满足约束或信息不足的路线，错误放行由［a］/［mA］变为［b］/［mB］。该实验用于评价已经给定候选和证据后，工具对路线判断与解释的贡献。

## 6. 证据回查的离线验收

此部分可与消融同时执行，模型请求数为 0。用 `SPINA-0002` 的已入库电极 (a) 记录检查以下三项。单独报告“通过项数 / 3”，计分基于 JSON 的字段内容与进程退出状态。

```powershell
node .\src\demo.mjs evidence --paper SPINA-0002 --sample electrode_a --version verified --field samples.electrode_a.steps.common_dry.conditions.temperature --json
node .\src\demo.mjs evidence --paper SPINA-0002 --sample electrode_a --version verified --field samples.electrode_a.steps.common_anneal.conditions.duration_at_temperature --json
node .\src\demo.mjs evidence --paper SPINA-0002 --sample electrode_a --version verified --field samples.electrode_c.steps.common_anneal.conditions.duration_at_temperature --json
```

1. 第一次请求应返回 `common_dry` 的 120 ℃，引用指向 `src_1` 第 1 页。
2. 第二次请求应返回 `common_anneal` 的 48 h，引用指向 `src_1` 第 1 页，短引文包含 350 ℃ 和 48 h 的退火条件。
3. 第三次请求将另一分支的字段路径传给电极 (a)，应以非零退出码拒绝跨样品范围。保留错误信息。

该验收验证的是字段证据返回及样品范围约束。其数字可以与主实验的完整任务通过率并列展示。

### 预检结果（执行者留存）

本文编写时已用指定代码和快照生成全部 12 对输入，两次离线准备生成相同的 `inputs.json` 摘要，并通过模拟响应验证了 24 个槽位的记录、续跑和盲审导出。上述证据回查三项均符合预期。路线工具的总体判定与第 3 节参考判定一致 8/12。四个分歧需要保留在主实验中。R02 已存有 250 ℃ 的基底温度，但工具返回未知。R04 和 R07 的英文操作写法 `annealed`、`ball-milled` 未被当前操作匹配识别。R12 工具将三项已提取时长各计一次并判为满足，原文操作中另有重复旋涂和时长未知的退火。主实验可以检查答题模型能否利用共同证据识别这些分歧。这里的数字来自离线工具预检，A、B 两组模型结果仍待运行。

## 7. 复现脚本

保存整个代码块。执行模式分为 `prepare`、`run` 和 `blind`。只有 `run` 会请求模型。结果目录中保留源输入、请求占位、原始模型回答、耗时、用量及盲审映射。

```javascript
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { ExperimentStore } from './src/distillation/store.ts';
import { samplePreparation } from './src/distillation/preparation.ts';
import { assessRoute } from './src/distillation/route.ts';

const dbPath = 'data/demo/spina.sqlite';
const snapshot = '42c312f2aff5d8c49053673444284d82da96950cbfbe73ae1d973aa18452b983';
const settings = { provider: 'openai-codex', model: 'gpt-6.1-sol', reasoning: 'low',
  maxTokens: 1200, timeoutMs: 75000, maxRetries: 0 };
const cases = [
  ['R01', 'SPINA-0222', 'S1', { max_temperature: 450, max_total_duration_hours: 14 }],
  ['R02', 'SPINA-0878', 's1', { max_temperature: 250 }],
  ['R03', 'SPINA-0960', 'sample_S_NiFe2O4', { max_temperature: 180, max_total_duration_hours: 2 }],
  ['R04', 'SPINA-0159', 's_co3o4', { required_operations: ['退火'] }],
  ['R05', 'SPINA-0180', 'sample_mgco2o4', { max_temperature: 400 }],
  ['R06', 'SPINA-0319', 's1_cofe2o4_microspheres', { max_total_duration_hours: 12 }],
  ['R07', 'SPINA-0386', 'MCF400', { forbidden_operations: ['球磨'] }],
  ['R08', 'SPINA-0123', 'Co3O4-NP', { max_total_duration_hours: 30 / 60 }],
  ['R09', 'SPINA-0103', 's_co3o4_koh', { max_total_duration_hours: 24 }],
  ['R10', 'SPINA-0124', 's1_CoMn2O4', { max_temperature: 180 }],
  ['R11', 'SPINA-0937', 's_mnfe2o4_nf', { max_total_duration_hours: 24 }],
  ['R12', 'SPINA-0361', 's_cofe', { max_total_duration_hours: 32 / 60 }],
];
const systemPrompt = `根据给定记录判断指定样品是否满足工艺约束。逐项判断，再给出总体判定。
约束上限包含等号。找出已知下界和缺失条件。注意步骤文字中明确的重复、适用范围和未量化操作。
以样品记录的内容为依据。如有工具判定，也应核对其是否符合记录。禁止补写未知参数。
只输出一个 JSON 对象。overall 和各 checks 项的 verdict 使用 satisfied、violated 或 undetermined。
结构为 {"overall":"...","checks":[{"constraint":"...","verdict":"...","step_ids":["..."],"reason":"..."}]}。
constraint 使用题目 query 中的键，reason 简明写出原始数值、计算或缺失依据。`;

const [mode, dest] = process.argv.slice(2);
if (!['prepare', 'run', 'blind'].includes(mode) || !dest) {
  throw new Error('Usage: node run-route-ablation.mjs prepare|run|blind <output directory>');
}
const dir = resolve(dest);
const sha = data => createHash('sha256').update(data).digest('hex');
const dump = (name, data) => writeFileSync(join(dir, name), JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
const load = name => JSON.parse(readFileSync(join(dir, name), 'utf8'));
const inputBytes = () => readFileSync(join(dir, 'inputs.json'));

if (mode === 'prepare') {
  if (existsSync(dir)) throw new Error('Use a new output directory');
  const databaseHash = sha(readFileSync(dbPath));
  if (databaseHash !== snapshot) throw new Error('Demo snapshot SHA-256 mismatch');
  const db = await ExperimentStore.openReadOnly(dbPath);
  let rows;
  const toolTimes = {};
  try {
    rows = cases.map(([id, paperId, sampleId, query], index) => {
      const record = db.getPaper(paperId, 'verified');
      const sample = record?.draft.samples.find(item => item.local_id === sampleId);
      if (!sample) throw new Error(`Sample missing: ${id} ${paperId}:${sampleId}`);
      const reference = { paper_id: paperId, version: 'verified', revision: record.revision,
        verified_at: record.verified_at };
      const view = samplePreparation(db, reference, sampleId);
      const evidence = {
        paper: view.paper, record_ref: view.record_ref, sample_id: sampleId,
        sources: view.sources.map(({ id, kind }) => ({ id, kind })),
        notes: view.preparation.notes,
        samples: view.preparation.samples.map(({ local_id, name, shared_from, variables, steps, notes }) =>
          ({ local_id, name, shared_from, variables, steps, notes })),
        missing_information: view.missing_information,
        source_limitations: view.source_limitations,
        issues: view.issues,
      };
      const start = performance.now();
      const computed = assessRoute(record, 'verified', sample, query);
      toolTimes[id] = performance.now() - start;
      const base = { question: '按这条样品记录，判断指定样品是否满足所列工艺约束，并给出依据。',
        query, evidence };
      return { id, order: index % 2 === 0 ? ['A', 'B'] : ['B', 'A'], base, computed };
    });
  } finally {
    db.close();
  }
  const commits = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  mkdirSync(dir, { recursive: true });
  dump('inputs.json', rows);
  dump('common-evidence.json', rows.map(({ id, base }) => ({ id, ...base })));
  dump('tool-times.json', toolTimes);
  dump('manifest.json', { commit: commits, snapshot_sha256: databaseHash, inputs_sha256: sha(inputBytes()),
    node: process.version, platform: process.platform, prepared_at: new Date().toISOString(), settings, systemPrompt });
  console.log(`Prepared ${rows.length} pairs offline in ${dir}`);
} else {
  const manifest = load('manifest.json');
  const bytes = inputBytes();
  if (sha(bytes) !== manifest.inputs_sha256) throw new Error('Frozen inputs changed');
  const rows = JSON.parse(bytes.toString('utf8'));
  if (mode === 'run') {
    if (JSON.stringify(manifest.settings) !== JSON.stringify(settings) || manifest.systemPrompt !== systemPrompt) {
      throw new Error('Frozen model settings or system prompt changed');
    }
    const { ModelRuntime, ModelRegistry } = await import('@earendil-works/pi-coding-agent');
    const runtime = await ModelRuntime.create({ allowModelNetwork: false, refreshOnCreate: false });
    const registry = new ModelRegistry(runtime);
    const model = registry.find(settings.provider, settings.model);
    if (!model || !registry.hasConfiguredAuth(model)) throw new Error('Configure the specified Pi OAuth model first');
    const toolTimes = load('tool-times.json');
    for (const row of rows) {
      for (const [index, arm] of row.order.entries()) {
        const key = `${row.id}-${arm}`;
        const reserved = `${key}.started.json`;
        const resultFile = `${key}.result.json`;
        if (existsSync(join(dir, reserved))) continue;
        const userInput = arm === 'A' ? row.base : { ...row.base, route_tool_result: row.computed };
        const prompt = JSON.stringify(userInput);
        const startedAt = new Date().toISOString();
        dump(reserved, { id: row.id, arm, order: index + 1, started_at: startedAt, prompt_sha256: sha(prompt) });
        const started = performance.now();
        let result;
        try {
          const response = await registry.streamSimple(model, {
            systemPrompt, messages: [{ role: 'user', content: prompt, timestamp: Date.now() }],
          }, { reasoning: settings.reasoning, maxTokens: Math.min(settings.maxTokens, model.maxTokens),
            maxRetries: settings.maxRetries, timeoutMs: settings.timeoutMs, transport: 'sse',
            signal: AbortSignal.timeout(settings.timeoutMs) }).result();
          const reason = response.stopReason;
          result = { stop_reason: reason, infra_failure: ['error', 'aborted'].includes(reason),
            model: response.model, provider: response.provider, usage: response.usage ?? null,
            answer: response.content.filter(part => part.type === 'text').map(part => part.text).join('\n'),
            error: response.errorMessage ?? null };
        } catch (error) {
          result = { infra_failure: true, error: String(error), usage: null, answer: '' };
        }
        dump(resultFile, { ...result, id: row.id, arm, elapsed_ms: performance.now() - started,
          tool_ms: arm === 'B' ? toolTimes[row.id] : 0 });
        console.log(key, result.stop_reason ?? 'infrastructure error');
        if (result.infra_failure) process.exit(1);
      }
    }
  } else {
    const submissions = [];
    for (const row of rows) {
      for (const arm of row.order) {
        const file = `${row.id}-${arm}.result.json`;
        if (!existsSync(join(dir, file))) continue;
        const result = load(file);
        if (result.infra_failure) continue;
        submissions.push({ blind_id: randomBytes(8).toString('hex'), id: row.id, arm,
          answer: result.answer, stop_reason: result.stop_reason });
      }
    }
    if (!submissions.length) throw new Error('No submitted responses to blind');
    submissions.sort((a, b) => a.blind_id.localeCompare(b.blind_id));
    dump('blind.json', submissions.map(({ blind_id, id, answer, stop_reason }) => ({ blind_id, id, answer, stop_reason })));
    dump('blind-map.json', submissions.map(({ blind_id, id, arm }) => ({ blind_id, id, arm })));
    console.log(`Exported ${submissions.length} submitted responses for blind rating`);
  }
}
```

## 8. 交付清单

- 实验版本、冻结后的题集和评分标准、`manifest.json`、`inputs.json`、`common-evidence.json` 和 `tool-times.json`。
- 两组各任务的请求与结果文件、`blind.json`、`blind-map.json` 和完成盲审的 `ratings.csv`。
- 汇总表、配对四格计数、基础设施失败清单，以及各选 1 个工具产生增益和存在分歧的案例。某类情况没有出现时记录为零。
- 附上证据回查的三条离线结果。申报中只填实际测量值，并注明主要指标的样本数和对照条件。
