# SpinA

[项目能力与使用指南](SpinA_项目能力与使用指南.md) 提供可直接运行的例子、真实论文结果和数据覆盖范围。

SpinA 是一个**尖晶石制备与科研工作台**。可以按金属和工艺筛选样品、回查论文原页，也可以启动一个持续保存的研究课题，围绕指定指标找对照、查反证并登记下一项测量。

给定论文 PDF，SpinA 逐页提取文字、表格与页图，整理目标相、样品分支、原料和工艺条件，由独立模型核验后写入本地知识库。全文检索可使用本地 SQLite 页索引或连接 WeKnora，用于回查论文正文和补充材料（SI）中的表格、图注和原文论述。

## Windows 桌面版

首次安装请准备 Windows x64、[Node.js 24 x64](https://nodejs.org/en/download)、[.NET 10 Desktop Runtime x64](https://dotnet.microsoft.com/en-us/download/dotnet/10.0) 和 [WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/)。已有完整安装可直接双击项目根目录的 `SpinA.exe`。

1. 下载代码，或执行 `git clone https://github.com/YitiAnz127/SpinA.git`。
2. 在项目根目录新建 `release-assets`，从 [论文与工作库发行页](https://github.com/YitiAnz127/SpinA/releases/tag/spina-data-20261213) 下载 6 个 `SpinA-data-*.zip`、`manifest.json`、`SHA256SUMS.txt` 和 `README-data.md` 放入其中。ZIP 和解压后的数据合计约 6.5 GB，另需为程序、依赖和运行产物预留空间。
3. 在新项目根目录按 [数据安装说明](data/README.md#新安装) 校验并解压，执行 `npm ci` 和 `npm run setup:desktop -- --verify-data .\release-assets\manifest.json`。完成后双击 `SpinA.exe`。已有工作库请先备份，切勿覆盖。

安装脚本核对每个数据文件的长度和 SHA-256，检查桌面程序与依赖，并在缺少 `node.exe` 时从本机 Node.js 安装目录复制运行时。日常检查用 `npm run setup:desktop -- --check`，不会覆盖已有文件。原生窗口依赖同目录的 DLL、`resources/`、`src/`、`node_modules/` 和 `data/`，移动时请保留整套目录。

### 桌面工作流

- **文献库和科研工具**直接读取 `data/distillation/spina.sqlite`。在「科研工具 → 证据检索」中输入研究问题、化学式、单步条件或路线约束，无需登录。点击结果可核对样品、工序、库存引文和原页文字。工作库缺失时会提示恢复。
- **研究任务**可从指定论文或材料出发，保存课题、预测和测量记录。「科研工具 → 项目操作」提供论文导入与蒸馏、批处理、审核、研究分析、历史回放、导出和备份。模型请求会消耗服务商额度，请先确认数据去向和费用。
- **设置 → 模型与服务**管理服务连接和新对话的默认模型。输入框旁的选择器切换当前对话模型。操作前请核对连接名称、接收方与计费方式。
- **原版 Pi 会话、论文蒸馏和核验**沿用各自的项目配置。普通对话切换服务商不会替换 Pi 的授权或核验模型。桌面连接和附件保存在 Windows 当前用户的本机目录，新增模型凭据使用 Windows DPAPI 加密。不要把本机配置和授权文件放入数据包。

### 添加模型服务

| 连接 | 认证与配置 |
| --- | --- |
| OpenAI | 保留原有 ChatGPT 账号和套餐授权，也可使用单独计费的 OpenAI API Key。 |
| OpenRouter | 可选择浏览器授权或 API Key。消息和所需证据经 OpenRouter 发送至所选模型提供方，消耗 OpenRouter 余额。 |
| DeepSeek、千问（阿里云百炼）、Google Gemini、Anthropic Claude、Kimi、智谱 GLM | 使用各自平台的 API Key。请按实际账号权限选择模型和服务区域。 |
| 自定义 OpenAI 兼容接口 | 填写兼容 Chat Completions 的服务根地址和模型 ID。远程接口须使用 HTTPS，本机回环地址可使用 HTTP 并允许留空密钥。 |

点击「添加服务」，填入连接名称、授权信息和模型 ID。可通过「获取模型」筛选列表，也可手动填写。OpenRouter 浏览器授权完成后，从「管理」进入模型配置。新增连接未经工具验证时仅支持普通文本对话。点击「测试连接」会向所选服务发送最多两次简短示例请求，不含项目资料，可能计费。通过完整工具调用测试并保存后，该模型才能在问答中检索工作库、读取本轮所选附件。更换密钥或模型后请重新测试。更换服务地址时请新建连接。

## 命令行快速体验

在项目目录使用 Node.js 22.19 或更新版本。第一次可以先从演示库筛选样品，再按命令输出展开记录和反查证据。

```powershell
npm ci
npm run demo -- search --metals Fe,Mn --limit 5
```

- 运行在锁定版本的 [Pi](https://github.com/earendil-works/pi) 原生 TUI 之上，提供制备检索、全文检索与研究分析工具。
- 蒸馏使用 DeepSeek 官方 API，核验固定使用 `openai-codex/gpt-6.1-sol`。
- 制备问答按原文报告已有条件。自主科研模式单独登记系统预测、观察、实验建议和研究者回填的实测结果。

## 它能做什么

- 自主科研课题支持事前预测、按组成发现候选论文、正文和表格冲突检查、预算停止、中断恢复和实测回填。历史实验回放可逐轮检验选点策略。[使用方法](#自主科研) · [设计依据与训练方案](docs/auto-research-training.md)
- 按目标尖晶石相的金属集合匹配样品，展开每个样品的制备方法（原料、配比、步骤、温度/时间/气氛等）。
- 区分正文与 SI，扫描页本地 OCR，页图按来源与内容摘要隔离缓存。
- 记录缺项（原文未报告）、来源限制（原文含糊/自相矛盾）与抽取问题（记录偏离原文），三者分开表达。
- 支持确认入库与“带疑惑入库”两种版本，检索时保留 `certainty`、`possible` 与问题说明。
- 单篇处理与批量队列（并发 1–4），批处理带单实例锁与崩溃恢复入口。
- 离线只读浏览演示库，人工核对字段并留下审核记录，导出带版本绑定的候选对照，备份与恢复演练。
- 研究分析层：材料身份分层关联、样品状态谱系、论文内系列设计、论断分歧解释、竞争假设区分、结构计算任务准备。

## 命令行入口

| 场景 | 命令 | 需要什么 | 不需要什么 |
| --- | --- | --- | --- |
| 浏览知识库 | `npm run demo` | Node ≥ 22.19、仓库自带的演示库 | 任何模型认证、PDF、网络 |
| 自然语言问答 | `npm start` | 一个可用的对话模型认证（`/login`、`/model`） | DeepSeek 密钥（仅检索时） |
| 新论文蒸馏 | `npm start` + `/distill` | 对话模型、DeepSeek 密钥、ChatGPT OAuth 核验 | PDF 提取依赖可缺省（会退化为纯文字层） |

先用 `npm run doctor` 确认当前场景缺什么；它会给出该场景的必需项与可选项，不会在未加 `--online` 时联网。

## 前置条件

| 依赖 | 是否必需 | 说明 |
| --- | --- | --- |
| Node.js ≥ 22.19 | 必需 | 使用内置 `node:sqlite`，运行时会打印 `ExperimentalWarning: SQLite is an experimental feature`，属预期。只读浏览、人工核对、导出与备份也只依赖它。 |
| DeepSeek API Key | 蒸馏必需 | 蒸馏与修正。可在 TUI 内 `/login` 保存，或在 `.env` 设置 `DEEPSEEK_API_KEY`。只读浏览与已有记录的检索不需要。 |
| ChatGPT 账号（Plus/Pro）+ Pi OAuth | 蒸馏必需 | 独立核验固定走 `openai-codex/gpt-6.1-sol`。未登录时工具会明确报错，不会静默换模型。自然语言问答另需一个可用对话模型。 |
| Python 3.9+ | 可选 | 表格/版面提取（`pdfplumber`、`pypdf`、`pypdfium2`）。不配置时退回 PDF.js 纯文字层。 |
| Poppler (`pdftoppm`) | 可选 | 普通文本页的原页图。未配置时只提供 OCR 页的原图。 |
| Tesseract 语言包 | 可选 | 由 `npm run setup:pdf` 下载至 `.runtime/tessdata/`；OCR 由 `tesseract.js` 执行，无需安装系统 Tesseract。 |

## 源码配置

```powershell
git clone https://github.com/YitiAnz127/SpinA.git
cd SpinA
npm ci

# 1. 先看当前环境缺什么（不联网）
npm run doctor

# 2. 不需要任何密钥就能浏览自带演示库
npm run demo
npm run demo -- search --metals Ni,Co --limit 5

# 可选：配置 PDF 提取（创建 .runtime/pdf-python/、安装 requirements-pdf.txt、下载 OCR 语言包）
npm run setup:pdf

# 配置蒸馏密钥（也可以进 TUI 后 /login）
if (!(Test-Path .env)) { Copy-Item .env.example .env }
# 编辑 .env，填写 DEEPSEEK_API_KEY=

# 准备论文目录
New-Item -ItemType Directory -Force data\paper | Out-Null

npm start
```

进入 TUI 后：

1. `/login` 配置 DeepSeek 与 ChatGPT（OpenAI Codex）认证；`/model` 选择对话模型。
2. 把 PDF 放进 `data/paper/`。
3. `/spina` 查看 harness 状态，`/distill <paper_id>` 开始单篇任务。

启动时不会加载其他全局／项目扩展、skill、prompt template、AGENTS.md 或 MCP；只加载本项目的 `src/spina.ts` 与 `src/skills/pdf-extraction/SKILL.md`。模型会话历史保存在项目的 `.runtime/sessions/`。

## 环境诊断

GPT 默认使用 `openai-codex/gpt-6.1-sol`。如需让 SpinA 使用这台电脑当前 Codex CLI 的 ChatGPT 账号，运行 `npm run auth:gpt -- login`，并在官方 OpenAI 页面选择该账号。授权完成后，SpinA 按登录邮箱核对身份，匹配成功才启用独立的 Pi 登录配置。可用 `npm run auth:gpt -- status` 检查两边是否一致；浏览器回调不可用时可使用 `login --device`。授权由 Pi 在用户目录中保存，项目只记录所选配置名。重新启动 SpinA 后，问答、批处理核验与环境诊断将读取同一配置。

```powershell
npm run doctor                        # 只读浏览场景（默认）
npm run doctor -- --scenario ask      # 加对话模型检查
npm run doctor -- --scenario distill  # 加核验模型与 DeepSeek 密钥检查
npm run doctor -- --json              # 机器可读
npm run doctor -- --online            # 额外发一次真实请求（默认不联网）
```

检查项包括 Node 版本、项目文件、依赖安装、演示库与工作库可读性、一次真实的检索自检、PDF/OCR 依赖、模型认证与蒸馏密钥。必需项未通过时退出码为 1；可选项（PDF 提取、pdftoppm、OCR 语言包）缺失只提示，不影响离线浏览。诊断输出不回显任何密钥。

## 只读演示与离线筛选

`npm run demo` 默认只读打开仓库自带的 `data/demo/spina.sqlite`，**不调用模型、不读取 PDF、不写入数据库**，也不会覆盖你的工作库：

```powershell
npm run demo                                                       # 概览、常见金属集合与示例
npm run demo -- search --metals Ni,Co --limit 5                    # 金属集合检索（exact）
npm run demo -- search --metals Fe,Mn --superset                   # 含额外金属的补充体系
npm run demo -- search --metals Ni,Co --exclude-uncertain          # 只保留确认版
npm run demo -- conditions --temp-max 400 --dur-min 24             # 同一步骤的温度/时长筛选
npm run demo -- conditions --material 尿素 --limit 10              # 原料字面匹配
npm run demo -- route --max-temp 400 --max-hours 24                # 整条路线约束（三态）
npm run demo -- route --require 退火 --forbid 球磨                 # 必需/排除操作（同义词）
npm run demo -- sample --paper SPINA-0093 --sample S3              # 展开样品与共用祖先
npm run demo -- evidence --paper SPINA-0093 --sample S3 --field samples.S3.steps.S3-T3.conditions.treatment_temperature
```

- 温度单位 °C；时长 `--dur-unit s|min|h|d`，默认 `h`；范围默认包含端点，用 `--temp-min-exclusive` 排除端点。
- `route` 是整条路线约束，不是单步筛选：聚合样品及共用祖先的全部步骤，结果分满足/不满足/无法判断；缺少时长的步骤只给下界。详见下文“整条路线约束”。
- 检索输出的展开命令会保留数据库和完整记录版本。样品详情也会给出库存证据的反查命令。复制这些命令可沿着同一条记录核对，版本已经更新时请重新检索。
- 手动调用 `sample` 或 `evidence` 时，可以用 `--version verified|uncertain` 指定版本，也可以同时传 `--revision` 和 `--verified-at` 锁定版本修订。默认选择包含该样品的版本，并打印实际 `record_ref`。
- 所有子命令都支持 `--json`，输出与领域工具一致的结构，便于脚本处理。
- `--database <路径>` 可指向其他数据库，仍以只读方式打开。

演示库只用于浏览与试用；需要检索自己的语料时，把论文放进 `data/paper/` 后蒸馏，写入的是工作库 `data/distillation/spina.sqlite`。

## MinerU 与 WeKnora

**结构化蒸馏**使用 MinerU 解析全文，沿用 `/distill`、批处理、独立核验与 SQLite 入库。MinerU 负责逐页文字、图注、公式和表格。简单表格提供单元格行列，合并单元格保留在布局中供人工核读。解析器会校验原 PDF 的页数和页序。

在项目目录安装独立环境，并把对应的解释器路径写进 `.env`。

```powershell
uv venv .runtime/mineru
uv pip install --python .runtime/mineru/Scripts/python.exe -r requirements-mineru.txt
```

```dotenv
SPINA_MINERU_PYTHON=.runtime/mineru/Scripts/python.exe
SPINA_MINERU_TIER=basic
```

Linux/macOS 上将解释器路径换成 `.runtime/mineru/bin/python`。默认使用本机 SDK，Basic 首次运行会下载模型。也可将 `SPINA_MINERU_URL` 指向与该 SDK 协议匹配的自建 MinerU 服务。未配置 `SPINA_MINERU_PYTHON` 时沿用已有 PDF 解析器。已启用的 MinerU 失败会报告具体错误，供排查文件或配置。

**本地全文检索**按来源文件和 PDF 页序建立 SQLite FTS5 索引，按 BM25 返回片段、页序和文件摘要。可先索引一篇有本地原件的论文。相同文件再次导入会复用索引；原件变化后应重新导入。没有配置 WeKnora 时默认选择本地检索，也可以显式传 `--backend local`。可用 `SPINA_LOCAL_INDEX` 为项目内的其他页索引指定路径。[SQLite FTS5](https://www.sqlite.org/fts5.html#the_bm25_function) · [BEIR 检索基准](https://arxiv.org/abs/2104.08663)

```powershell
npm run literature -- index --backend local --paper SPINA-0202 --database data/demo/spina.sqlite
npm run literature -- search "η10 过电位" --backend local --paper SPINA-0202 --source body
npm run literature -- status --backend local
npm run literature -- status --verify --paper SPINA-0202
```

已入库的许多论文可以按批次整理。先用 `npm run literature -- sync --plan --database data/demo/spina.sqlite --limit 20` 检查 PDF 文件头及记录中已绑定的摘要，再去掉 `--plan` 执行。下一批使用返回的 `next_after` 作为 `--after`。对于已建索引的文档，`status --verify` 会列出每份本地副本的核对结果。只要还有一份摘要匹配的副本，该文档就能继续检索。指定范围没有文档，或任一文档失去全部有效副本时，命令退出码为 1。

**WeKnora 全文检索**可由服务端调用 MinerU 建索引并返回片段和页码。按 [WeKnora 部署文档](https://github.com/Tencent/WeKnora/blob/v0.9.0/website-docs/01-getting-started/02-installation.md) 启动 v0.9.0。在 WeKnora 配置自建 MinerU 地址，创建文档知识库并绑定 embedding 模型。v0.9.0 调用 MinerU 4.0 的 `/v1/uploads` 和 `/v1/parse/jobs`，服务端用 `requirements-mineru-weknora.txt` 安装到独立环境。SpinA 的本机蒸馏可继续使用 4.2.3。 [MinerU 4.1 协议变更](https://opendatalab.github.io/MinerU/zh/reference/migration_4_1/)

```powershell
uv venv .runtime/mineru-weknora
uv pip install --python .runtime/mineru-weknora/Scripts/python.exe -r requirements-mineru-weknora.txt
New-Item -ItemType Directory -Force .runtime/mineru-server | Out-Null
Push-Location .runtime/mineru-server
../mineru-weknora/Scripts/mineru-kit.exe api-server --host 127.0.0.1 --port 18084 --tier basic
Pop-Location
```

若 WeKnora 在 Docker Desktop 中运行，可将 WeKnora 的 MinerU 地址设为 `http://host.docker.internal:18084`。按 `.env.example` 填写 `SPINA_WEKNORA_URL`、`SPINA_WEKNORA_KB_ID` 和具有 `retrieve` 权限的 `SPINA_WEKNORA_API_KEY`。上传可配置独立的 `SPINA_WEKNORA_INGEST_KEY`，该密钥需要 `ingest` 权限。

在本地写入一份论文来源清单。正文和 SI 各占一项，文件放在 `data/paper/` 或新增主清单的 `fulltext/`、`supplement/` 归档中。已收录的 `paper_id` 可省略 `doi` 和 `title`。

```json
{
  "paper_id": "LOCAL-0001",
  "doi": "10.1234/example.2026.001",
  "title": "论文真实题名",
  "sources": [
    { "path": "data/paper/new-paper.pdf", "kind": "body" },
    { "path": "data/paper/new-paper-si.pdf", "kind": "si" }
  ]
}
```

```powershell
npm run literature -- index paper-sources.json
npm run literature -- status <knowledge_id>
npm run literature -- search "哪些论文在 SI 中解释了煅烧气氛？"
npm run literature -- search "Table S1" --paper NEW-0157 --source si
```

上传返回 `knowledge_id` 与处理状态，等待 `completed` 后查询。批量导入可使用 `.jsonl`，每行一篇的来源清单。失败的行会报告行号，其余行继续导入。TUI 也可以直接问全文问题，由 `search_literature` 返回候选片段，并按 DOI、正文/SI、文件版本和 PDF 页码回读。若原文件变化，先索引新文件。缺少页码的片段可用于发现候选论文，引用时应再定位原页。

已知论文时可用 `--paper` 在该论文内检索。加 `--source body` 或 `--source si` 可限定来源。范围内的文件先校验索引版本，再参与排序。`scope.available_sources` 为 0 时返回空结果。

## 单篇蒸馏

原题录以及 `data/literature/new-500/metadata.jsonl` 中 `selected: true` 的主清单可用 `paper_id` 直接蒸馏。程序先在 `data/paper/` 按 DOI 查找文件，也会根据采集台账查找新增主清单归档中的已获取正文和 SI。台账标记正文待核验时，可核实原件后通过 `sources` 明确指定正文。

```text
/distill SPINA-0001
```

新论文不需要任何清单，直接提供 `paper_id`、真实 DOI、题名与文件列表：

```json
{
  "paper_id": "LOCAL-0001",
  "doi": "10.1234/example.2026.001",
  "title": "论文真实题名",
  "sources": [
    { "path": "data/paper/new-paper.pdf", "kind": "body" },
    { "path": "data/paper/new-paper-si.pdf", "kind": "si" }
  ]
}
```

在对话中把这段 JSON 交给 agent，或 `/distill` 后接 JSON。规则：

- `paper_id` 只能包含字母、数字、下划线和连字符，建议 `LOCAL-0001` 这类自有前缀。
- `doi` 必须形如 `10.xxxx/...`。`sources` 为 1–8 个文件，单个不超过 50 MiB，文件须在本文所列的本地论文来源目录内。
- 发布过一次后，再跑只需同一个 `paper_id`；补 SI 或换正文时，`sources` 要给本次使用的完整文件列表（包括保留的正文）。

执行流程：

1. **提取**：PDF 逐页提取文字、布局文本与表格，保留来源 ID 与原始页码；扫描页本地 OCR 并保留原页图。
2. **蒸馏**：目标相、必要样品分支、原料用量、制备操作与条件；省略空字段。
3. **核验**：另一个角色直接对照原文检查草稿与实际工具输出 `reader_view`，检查目标相归属、关键样品与制备事实、共用步骤的子样品约束，并反查缺样与遗漏。
4. **修正**：核验反馈交回 DeepSeek，最多 3 次。第三次要求删除无依据推算、把无法确认的字段标为未知。通过则确认入库；仍有疑惑则带标记入库。

两个角色分别发起独立请求，没有主对话历史或编码工具。正常任务 2 次调用；格式失败也计入修正上限；未形成可解析修正稿时不重复核验。按 Esc 取消，取消不入库。身份不符、没有相关实验或没有可核验样品时，结论与原始草稿保存在任务记录中，不发布成可检索实验。

## 批处理

批处理支持原清单 `data/literature/selected-500.jsonl` 和新增主清单 `data/literature/new-500/metadata.jsonl`。原清单每行一个 JSON。

```json
{"paper_id":"SPINA-0001","doi":"10.1016/xxxx","title":"..."}
```

```powershell
# 处理编号大于 0005 的全部论文
npm run batch -- --after SPINA-0005

# 只处理指定论文
npm run batch -- --only SPINA-0006,SPINA-0007,SPINA-0008

# 只检查已有 DeepSeek 草稿，不修正、不入库
npm run batch -- --only SPINA-0006 --check-only

# 对已有草稿自动修正并入库
npm run batch -- --only SPINA-0006 --repair-existing
```

```powershell
# 预检新增主清单的全部 500 项，输出来源和状态
npm run batch -- --catalog new-500 --after NEW-0000 --dry-run

# 预检指定论文，按 ID 自动选择主清单
npm run batch -- --only NEW-0157,NEW-0235 --dry-run
```

预检只读取文件信息和已有发布状态。输出区分 `ready`、`already_published` 和 `source_unavailable`。`ready` 表示来源文件已找到，正文识别和科学核验在实际蒸馏时完成。待核对版也会作为已有发布记录列出，并标明 `verification: uncertain`。新增主清单默认使用 `data/distillation/batch/jobs/new-500/`，可用 `--catalog new-500 --status` 查看状态。

- 默认并发 2 篇，`SPINA_BATCH_CONCURRENCY` 可设 1–4。
- 批处理与交互工具均使用定点补丁修正，保留未改字段；最多修正 3 次，最后一次按保守收敛规则处理。新回复和缓存回复均先做结构校验。
- 来源缺失的论文单列，已有发布记录默认跳过。
- 任务失败时用 `error_kind` 区分超时、取消、配额、网络、结构及来源问题。网络与超时最多重试 2 次；用户取消、结构错误不会触发自动重试，配额耗尽沿用等待恢复机制。默认 20 分钟请求超时不变。
- 在当前队列目录的 `control.json` 写入 `{"stop": true}` 可在当前论文完成或等待期间停止。继续前清除该标记，再执行同一命令。

### 单实例锁、状态与恢复

同一工作库只允许一个批处理写入进程。启动时会在 `data/distillation/batch/.batch.lock` 建立项目级锁（实例 ID、pid、主机名、心跳、模式），第二个进程会被明确拒绝而不是并发写库；不同 `--job` 目录也不能绕过该约束。锁只在有证据时才会被判定失效：同主机的 pid 已退出，或他机心跳超过 30 分钟；失效锁会归档为 `.batch.lock.stale` 并记录原因。

```powershell
npm run batch -- --status     # 锁状态、控制状态、队列计数、需要处理的任务（不调用模型）
npm run batch -- --recover --dry-run  # 只读预览哪些任务会重排、跳过或继续等待
npm run batch -- --recover    # 对照数据库终态重排队列（不调用模型）
```

恢复规则：数据库里已提交的发布记录优先于队列行，已发布论文会转为 `already_published`，不会重复扣费；中断的 `running/claimed` 回到 `pending` 并保留 `run_id`，已完成阶段的调用缓存仍可复用；等待窗口已过的 `waiting_for_*` 重新排队，未过期的保留。`--check-only` / `--repair-existing` 会重跑指定论文，不受“已发布即跳过”影响。

## 从研究问题寻找论文和证据

在 `npm start` 中可以直接问「比较泡沫镍上直接生长和硅模板制备的钴铁尖晶石，两条路线分别用怎样的热处理条件？」领域知识问题会先按原问题检索工作库；GPT 可追加搜索并通过 `trace_knowledge_evidence` 展开命中的样品、工序、每项条件的短引文及物理页。默认原页快照为 `data/literature/working-knowledge-pages.jsonl`，缺失或过期时先返回库存证据并提示重建。要生成工作库的快照，把下例数据库换为 `data/distillation/spina.sqlite`，并将输出指定为上述工作快照路径。

“先找……再找……”会按研究对象分别检索。分目标结果列出每侧实际返回的证据编号，GPT 可以针对缺的一侧补查。要求独立研究时，会优先为各侧分配不同 DOI。引用展开时还会检查当前正文与 SI 文件的摘要。文件缺失、内容变化和未绑定摘要均单独标记，便于区分库存引文与本机当前原件。

可以直接用材料、工艺或实验现象提问。检索会返回不同论文中的样品、所匹配的步骤或 PDF 原页片段，以及各自的文件编号和物理页码。下例使用随项目分发的演示库，无需模型密钥。

```powershell
npm run literature -- discover "水热制备与共沉淀制备的铁氧体，各有什么前驱体和后处理记录？" --database data/demo/spina.sqlite --limit 6
```

默认搜索库存中带页码的证据。要一起搜索本地原件的文字层，可用 Python 3.11+ 和 Poppler 的 `pdftotext` 生成逐页快照。命令中的数据库需要与后续查询使用同一个文件。生成器会汇报哪些附件缺失，目标文件须为新路径。

```powershell
python src/literature/knowledge-source-pages.py --project-root . --database data/demo/spina.sqlite --output data/literature/demo-knowledge-pages.jsonl
npm run literature -- discover "哪些工艺使用模板，脱模板和成相分别在哪一步？" --database data/demo/spina.sqlite --pages data/literature/demo-knowledge-pages.jsonl
```

原页结果给出页内文字位置。样品归属需要结合原句判断。图表、没有可读文字层的页和缺失的附件可能需要另查。Pi 问答中的 `discover_knowledge_evidence` 使用工作库；将 `SPINA_KNOWLEDGE_PAGES` 设为**据工作库生成**的快照路径，还可调用 `read_knowledge_page` 阅读命中页及邻页。

比较两种材料或路线时，可以分别声明所需证据。下面的命令先为每个材料找候选研究，再在入选的论文里找相应工序和原页。两侧共用 8 条结果。每条结果的 `target_index` 表示哪次搜索返回了它，材料归属仍须根据引文核实。

```powershell
npm run literature -- discover "比较电纺与共沉淀路线的热处理" --database data/demo/spina.sqlite --pages data/literature/demo-knowledge-pages.jsonl --mode scoped --target "电纺金属氧化物纤维" --target "共沉淀铁氧体粉末" --need "退火温度、时间和气氛" --limit 8
```

一项 `--need` 可由各目标共用；各目标要查不同事实时，按顺序提供同样数量的 `--need`。使用 `--mode flat` 可对同样的目标直接在全库排片段，适合交叉核查候选。省略这些选项时沿用单查询入口。

需要核实答案中的数字时，`check-quote` 会在指定论文、文件和物理页上找连续引文，再检查引文包含的数值与单位。命令支持温度、时间、电位、百分数及简单等价换算。范围、近似值或速率会提示复核。找到数字后，仍需从上下文确认它属于哪个样品、操作或测量指标。

```powershell
npm run literature -- check-quote --database data/demo/spina.sqlite --pages data/literature/demo-knowledge-pages.jsonl --paper <论文编号> --source-id <来源编号> --page <物理页> --quote "<检索返回的一段连续原文>" --value "120 min"
```

返回值包括实际原文和页内字符位置。若原文把数值与样品紧邻标注，例如 `369 mV (CuFe2O4)`，可以重复传入 `--pair "CuFe2O4=369 mV"` 等配对。所有配对都有直接文本依据且量纲一致时，工具给出规范单位下的数值升序。遇到分散在表头、图例或其他句子的标签，会提示需要查原页。命令退出码为零表示引文已定位，所请求的数值和显式配对均找到。在 Pi 的已配置原页快照会话中，可调用 `check_knowledge_quote` 做同样的检查。

也可以对已经写好的回答和它实际看到的片段运行 `npm run literature -- audit-answer --packet hits.json --answer answer.txt --question "原始问题"`。`hits.json` 可直接用 discover 的 JSON 输出。检查会指出未展示的页码、与来源不一致的片段编号，以及数字或题中点名的样品在相应片段里找不到的位置。这些标记用于回查；否定句、推导值、复合引文和定性结论需要另作判断。

## 人工核对

`uncertain` 不等于抽取错误：问题可能来自原文歧义、历史状态或真实抽取错误。`npm run review` 提供不依赖模型的核对入口：

```powershell
npm run review -- list                                  # 按四类问题列出待核对项
npm run review -- list --category matching --limit 20   # 只看影响目标相匹配的问题
npm run review -- show --paper SPINA-0020               # 字段、短引文、页码、样品树、审核历史
npm run review -- template --paper SPINA-0020 --output review.json
npm run review -- apply --file review.json --dry-run    # 先演练
npm run review -- apply --file review.json              # 发布新修订并写入审核记录
npm run review -- history --paper SPINA-0020
npm run review -- pending-repair                        # 审核人要求模型重抽的问题
```

模板固定论文修订，列出待处理问题的编号、字段和原文引文。填写 `reviewer` 和 `decisions` 后再预览。若要在确认或修正字段时一并关闭某个问题，把模板中的 `field_path`、`issue_index` 同时写入这条决定，并给出理由。省略编号时只审核字段。已解决的问题仍可通过 `list --all` 和 `history` 追溯。用演示库练习时，在 `template` 与 `apply --dry-run` 中都传入 `--database data/demo/spina.sqlite`。

分类：影响目标相匹配（含 `affects_matching` 或相/样品归属错误）、数值或单位错误、步骤归属、来源缺失或冲突。四类决定：

| 动作 | 作用 | 约束 |
| --- | --- | --- |
| `confirm` | 确认某字段与原文一致 | 只作用于实际定位到的字段，不整篇盖章 |
| `correct` | 修正字段值/单位/证据 | 改为 `reported` 必须带 `source_id`、`page`、`quote`；改数值必须同时给原文表述 `raw` |
| `keep_conflict` | 保留原文自身冲突 | 只能用于来源限制；已确认的抽取错误不能改标为原文限制 |
| `request_repair` | 请求模型定点重抽 | 只登记问题，不自动调用模型；用 `pending-repair` 取出后作为 feedback |

发布前会重跑结构校验（数据合同、重复 ID、原料引用、共用流程成环、证据来源与页码）和版本冲突检查；任一失败则不写入。新修订号高于两个已存版本（确认版与待核对版），`verified_at` 更新，审核人、时间、理由、修改前后值、证据与所依据的 `record_ref` 写入 `review_actions` 表，同时记录在 `record.human_review`。审核动作与记录更新在同一个 SQLite 事务中提交。

## 候选对照导出

把筛选出的 2–5 个样品保存为可复查的对照表，而不是从聊天记录里手工整理：

```powershell
npm run export -- --paper SPINA-0093:S3 --paper SPINA-0092:s1 --format md
npm run export -- --select selection.json --format csv --output exports/组会对照.csv
```

每个单元格保留样品与字段归属（Markdown 用〔…〕标注，JSON 给出完整 `field_path`），并写入导出时的查询条件、时间与每个样品的 `record_ref`。不跨论文合并“最好条件”，也不把不同来源的数值拼成一格。文件默认写到 `exports/`，已存在时拒绝覆盖（`--force` 可覆盖）；库更新后旧文件保持原样。

## 自主科研

历史课题可用 `npm run research -- list --query 温度 --limit 10` 查找。用 `npm run research -- report --id <课题编号> --output exports/课题报告.md` 导出带原文引文、各版预测及实测反馈的完整 Markdown。省略 `--output` 时输出到终端。Pi 内的 `get_research_investigation` 也可取 `view=report`。

如果要复核“升高热处理温度是否改变析氧过电位”，可将研究变量和需要对齐的来源数写入课题。以下示例按种子样品已记录的唯一组成寻找候选，先用论文总预算 2 进行核查。

```powershell
npm run research -- start --question "不同论文能否复核同一温区的析氧差异？" --paper SPINA-0202 --metric "OER eta10" --factor temperature --min-studies 2 --budget 2 --database data/demo/spina.sqlite
npm run research -- synthesis --id <课题编号>
```

`synthesis --json` 给出逐对照引文、研究变量的原值、统一方向后的差值和未对齐的字段。相同 DOI、原件摘要或同篇复核合并计数。跨文分组要求具体指标、材料和样品状态、制备工序与取值区间、共同制备条件和测量协议匹配。过电位还要核对反应、电流密度、面积归一化、参比标尺等条件。两个来源给出相反变化时分别列出方向。默认单篇行为仍可用；`HER eta10` 和 `OER eta10` 分别对应析氢和析氧。同一页的正文/SI 候选只影响查证顺序，进入综合还需要原文样品与数值依据。材料主张的证据核查与电化学对照设计分别参考了以下原始研究。[Matter-of-Fact 基准与开源实现](https://github.com/cognitiveailab/matter-of-fact) · [McCrory 等的 HER/OER 测量研究](https://doi.org/10.1021/ja510442p)

在 Pi 中输入 `/research 研究 SPINA-0202 中处理温度和气氛对 OER η10 的影响，并指出需要怎样的对照`。已有课题可以输入 `/research 继续 inv_…`。无在线对话模型时，命令行也能执行取证与比较。

```powershell
npm run research -- start --question "同一气氛中处理温度如何影响 η10？" --paper SPINA-0202 --metric eta10 --database data/demo/spina.sqlite
npm run research -- list
npm run research -- status --id <课题编号> --json
npm run research -- resume --id <课题编号> --paper <补充论文编号>
```

原文取证需要本地正文或 SI。按论文编号启动时，研究范围为该文及其样品。添加 `--formula NiCo2O4` 可从核验版记录中继续选择同计量组成的样品系列。默认最多核查 3 篇，`--budget` 设置课题总篇数，`--steps` 设置本次最多执行几篇。用 `--discover-query "nickel cobalt spinel oxygen evolution"` 可在本地证据用尽后查 Crossref 题录，候选 DOI 获得原件并入库后可用 `resume --paper` 继续。制备记录更新时，冻结的旧修订会留下中止原因。

有数值预测时，在 start 命令中依次指定 `--sample 对照ID --sample 处理ID --direction increase --unit mV --tolerance 5`。方向支持 `increase`、`decrease` 和 `within_tolerance`，容差应来自课题设计。系统先保存预测，再读取原件。报告保留同端点的原表值、来源页码、比较差值、同时改变的条件、冲突与待查事项。每篇论文独立判读，详细引文和读取文件摘要在 JSON 中。

**修订竞争解释**。在 Pi 中让 SpinA “根据这个课题已保存的证据提出两种可反驳解释，并指出怎样区分”。也可用 `npm run research -- hypothesize --id <课题编号> --file hypotheses.json`。输入包含取证 `step_id` 和 2–4 条假设。每条有 `statement`、`evidence`（样品、来源、原页和端点）、`predicts`（可观测量与预期）、`falsifiers`（观察与反驳结果）。系统把锚点与课题中实际读到的行、引文或冲突核对，再登记新版本。报告展示最新一版；完整历史可用 `status --json` 查看。补齐本地原件后，`resume --id <课题编号> --paper <论文编号> --recheck` 会重新取证并保留上次记录，每次复核占一个论文预算名额。

**录入实测**。用 `measure-plan --id <课题编号> --file plan.json` 保存下一项测量，取得 `measure_…` 编号。可用 `hypothesis_id` 关联本课题已登记的假设。以下示例的样品、条件与容差仅演示输入格式。

```json
{
  "metric": "eta10",
  "protocol": "OER-P1",
  "conditions": "同一批前驱体，按实验单 T1 处理",
  "prediction": {"control": "A", "treatment": "B", "direction": "increase", "unit": "mV", "tolerance": 5}
}
```

实验者将 `control`、`treatment`、`metric`、`unit`、`protocol`、`actual_conditions`、`control_value`、`treatment_value` 和 `raw_file` 写入 result.json，执行 `npm run research -- measure-result --id <课题编号> --step <测量编号> --file result.json`。原件路径相对 result.json；系统记录文件 SHA-256 和提交的读数。条件或协议发生变化时保留实际值并送回复核，读数解释由实验者负责。课题和回填记录保存在研究 SQLite 库。

**历史实验选点**。将作者公开的 `K2CO3-all.csv` 保存在本地。按相同的 CSV、种子和预算创建独立运行文件，即可比较人工或 Pi 选择、固定种子随机顺序和基于已揭示近邻的选择。[作者固定版本 CSV](https://github.com/AccelerationConsortium/gremlin/blob/4e4a30b4d12b0e3f55f0990bb2edaaff0c34bfe6/data/K2CO3-all.csv)

```powershell
npm run replay -- start --run .runtime/replay/manual.sqlite --csv K2CO3-all.csv --seed 7 --budget 5
$env:SPINA_REPLAY_RUN = '.runtime/replay/manual.sqlite'
$env:SPINA_REPLAY_CSV = 'K2CO3-all.csv'
npm start
```

在 Pi 输入 `/replay`。模型看到五个实验变量、剩余候选和已揭示历史；每轮提交选择、单相概率和依据后才揭示该条件的一条历史测量。`/replay status` 查看进度。也可用 `npm run replay -- --help` 查看分步 CLI；将 `start` 换为 `baseline` 或 `auto` 并指定不同的运行文件，即可离线运行两种参考策略。回放保存命中次数、首次命中轮次和 Brier 分数。

要按多个种子比较历史选点策略，可运行下列命令，输出逐种子的累计命中、首次命中轮次和配对差值。已有的人工或 Pi 轨迹可以重复传 `--manual <运行.sqlite>`；只比较同源数据、相同种子和预算下已完成的运行。固定查表参照 BayBE 的实验回测，同预算随机对照参照 NeurIPS 2020 黑箱优化挑战。该竞赛的原任务是机器学习超参数搜索，SpinA 的计分对象是这份材料数据的 XRD 单相标签。[BayBE 回测示例](https://emdgroup.github.io/baybe/stable/examples/Backtesting/full_lookup.html) · [NeurIPS 竞赛组织者论文](https://proceedings.mlr.press/v133/turner21a.html)

```powershell
npm run replay -- benchmark --csv K2CO3-all.csv --dir .runtime/replay/paired --seeds 1,2,3,4,5,6,7,8 --budget 5
npm run replay -- verify --run .runtime/replay/manual.sqlite --csv K2CO3-all.csv
```

`verify` 可以在回放中途或结束后运行，逐项核对 CSV 摘要、候选条件、回合顺序和已揭示的结果。评测复用已有运行时也执行这些检查。

## 研究分析层（F1–F6）

制备记录回答“有哪些配方、条件来自哪里”；研究分析层回答“这些记录说的是不是同一种材料、样品处于什么状态、论文系列实际改变了什么、解释是否冲突、怎样区分、计算要准备什么”。所有研究产物写入 `data/research/research.sqlite`，**不修改制备记录**。

```bash
npm run research -- capabilities
npm run research -- plan --type series_analysis --question "作者是否只改变了温度？" --paper SPINA-0093
npm run research -- identity --paper SPINA-0020 --sample S_CoFe_ZrO2_series --database data/demo/spina.sqlite
npm run research -- relate --entity SPINA-0020:S_CoFe_ZrO2_series --entity SPINA-0093:S3 --database data/demo/spina.sqlite
npm run research -- lineage --paper SPINA-0093 --sample S3 --database data/demo/spina.sqlite
npm run research -- series --paper SPINA-0093 --database data/demo/spina.sqlite
npm run research -- observe --paper SPINA-0093 --metric h2_evolution_rate --sample S3 --sample S4 --database data/demo/spina.sqlite
npm run research -- continuity --paper SPINA-0093 --database data/demo/spina.sqlite
npm run research -- ingest --file research-input.json
npm run research -- disagreement --topic activity_origin
npm run research -- hypotheses --file hypotheses.json
npm run research -- structure --file data/structures/NiCo2O4.cif --formula NiCo2O4
npm run research -- computation --file intent.json
```

| 功能 | 确定性部分（程序完成） | 需要模型或人工输入 |
| --- | --- | --- |
| F1 材料身份 | 元素集合、计量组成、变量式与定义域、结构表述分层 | 实测组成、真实晶体结构 |
| F4 样品状态 | 制备继承边、显式分装/负载/后处理/测试后关系、观察绑定 | 关系本身需登记并附依据 |
| F2 系列分析 | 变量差异、保持一致项、未报告/未对齐项、观察可比性 | 结果观察（可由表格抽取）、作者解释 |
| F3 论断分歧 | 主体/范围对齐、冲突分类、独立来源计数 | 论断登记（topic、kind、stance、范围） |
| F5 竞争假设 | 可反驳性检查、区分性观察 | 假设生成 |
| F6 计算准备 | CIF/POSCAR 解析、组成一致性、待定参数清单 | 结构来源、泛函/U/磁构型等科学选择 |

### 论文表格观测抽取

`observe` 从论文表格读取一个指标，配对到已入库样品，写入研究库并自动做系列对照：

```bash
npm run research -- observe --paper SPINA-0093 --metric h2_evolution_rate --sample S3 --sample S4
npm run research -- observe --paper SPINA-0081 --metric oer_overpotential --map '{"Our work":"nco_hnss"}' --no-save
```

- **指标**：`h2_evolution_rate`、`oer_overpotential`、`specific_capacitance`、`degradation_rate_constant`、`conversion`，也可直接传表头文字。
- **样品配对**：按 local_id/name/aliases 精确匹配；唯一包含匹配标为 `medium`；无匹配或多候选进入 `unmatched_labels`，不自动猜。
- **单位与数值**：支持 `1.2 × 10^2`、`180 ± 5`；`n.r.`、`–` 记为跳过；单位不做静默换算。
- **测量条件**：从表头、条件列与页面文字读取光源、牺牲剂、电解质、方法与助催化剂；缺失标 `unknown`，不补默认值。
- **可比性**：同指标、同单位、同方法、同条件、同修订版才输出差值；否则 `incomparable`、`delta=null` 并说明缺什么。
- **版本绑定**：观察保存 `record_ref` 与样品化学指纹；论文重新蒸馏后用 `continuity` 判断是“样品未变、只需复核数值”还是“样品已被改写”。
- **边界**：只读表格，不读曲线图；合并单元格/多级表头会报告未解决。需要本地论文原件，以及开启表格提取的解析器。

### 跨版本证据连续性

论文重新蒸馏后，`continuity` 逐条判断已登记的观察与样品关系是否仍对应当前修订的实验样品：

```bash
npm run research -- continuity --paper SPINA-0081
```

| 状态 | 含义 | 能否沿用 |
| --- | --- | --- |
| `current` | 绑定的就是当前修订 | 可直接复用 |
| `same_specimen` | 样品 ID 与目标相化学指纹均未变，修订已更新 | 需复核数值 |
| `relabelled` | 样品换名，化学指纹唯一匹配 | 需人工确认 |
| `redefined` | ID 未变但化学指纹变化 | 不能沿用 |
| `missing` / `unverifiable` | 无法定位样品，或旧行没有指纹 | 不能沿用 |

指纹只覆盖目标相化学式与金属元素集合：它证明**记录一致**，不证明是同一物理批次；晶型、阳离子占位与纯度的变化仍以 `material_identity` 为准。两个样品化学指纹相同且原 ID 消失时判 `missing` 并列出候选，不自动绑定。

### 路线结构

`route.structure` 明确说明步骤如何组合，而不是让读者以为顺序已验证：

```json
{ "ordering_basis": "record_order", "parallelism_known": false, "replacement_known": false,
  "inheritance": [{ "sample_id": "S2", "shared_from": "S1" }], "inherited_step_count": 2,
  "warnings": ["记录未标注并行或替换关系；路线按记录顺序聚合，不代表已验证的工序顺序"] }
```

每个步骤带 `origin: own | inherited`。记录没有并行/替换标记时，工具如实报告“未标注”，不推断分支。

关键边界（写进能力合同，不只是回答末尾的提醒）：

- **身份关联不等于物相确认**：`NiCo2O4` 与 `Ni2CoO4` 元素集合相同但计量不同；化学式相同也不推出晶型或阳离子占位。
- **样品继承不等于因果关系**：`shared_from` 只作为 `preparation_inherits` 边；分装、负载、后处理、测试后状态必须显式登记，不按样品名推断。
- **文献论断不等于实验观察**：观察与解释分开存储；引用（`cites`）不产生第二份独立支持。
- **系统假设不等于文献结论**：假设的 `origin_family` 以 `system:` 开头，产物 `provenance` 为 `model_hypothesis`。
- **计算准备不等于计算完成**：结构文件通过格式检查不证明结构合理或解释成立；未指定的泛函、赝势、U 值、磁构型与 k 点列入 `requires_decision`，不默认固定。
- **指纹一致不等于同一批次**：化学指纹只比较记录中的目标相与金属集合；`same_specimen` 表示可以复核后沿用，不表示两次实验是同一份样品。

研究输入（显式关系、观察、论断、假设）用 `research ingest` 登记：

```json
{
  "specimen_relations": [
    { "paper_id": "SPINA-0093", "from": "SPINA-0093::S3", "to": "SPINA-0093::S4",
      "relation": "processed_into", "note": "原文说明 S4 由 S3 压制后退火", "evidence": [] }
  ],
  "observations": [
    { "paper_id": "SPINA-0093", "sample_id": "S3", "metric": "H2 rate",
      "value": 120, "unit": "umol g-1 h-1", "context": { "light": "300 W Xe" } }
  ],
  "claims": [
    { "claim_id": "c1", "paper_id": "SPINA-0093", "topic": "activity_origin",
      "statement": "活性提升来自能带变化", "kind": "author_interpretation", "stance": "positive",
      "subject_refs": [{ "paper_id": "SPINA-0093", "sample_id": "S4", "material": "MnFe2O4" }],
      "scope": { "measurement": "300 W Xe" },
      "support_refs": [{ "kind": "observation", "paper_id": "SPINA-0093", "sample_id": "S4" }],
      "origin_family": "paper:SPINA-0093" }
  ],
  "hypotheses": [
    { "hypothesis_id": "h1", "statement": "差异来自可接触表面积",
      "explains": ["活性提高"],
      "predicts": [{ "observable": "normalized activity", "expected": "no difference" }],
      "falsifiers": [{ "observation": "normalized activity", "outcome": "still higher" }] }
  ]
}
```

`subject_refs[].material` 是跨论文对齐用的受控材料标签；没有它时只按论文/样品对齐。观察类论断必须有直接观察或证据支撑；假设必须有至少一个可反驳条件，否则拒绝登记。

## 备份与恢复

完整工作包会从标准研究库快照提取已登记的实测原件，按 SHA-256 去重并校验。恢复后课题指向目标目录中的附件。同目录的无关文件不会随实测原件复制。另设路径的回放库、本地全文页索引和外部检索服务需单独管理。

```powershell
npm run backup                                   # 轻量包：只含可查询知识
npm run backup -- --full                         # 完整工作包：任务产物、批处理队列、配置摘要
npm run backup -- --include-sources              # 另外复制记录引用的 PDF 原件
npm run backup -- --verify backups/<name>        # 校验摘要、计数与固定查询
npm run backup -- --restore backups/<name> --to restore-check
npm run backup -- --drill                        # 自动演练：备份 → 校验 → 恢复 → 再校验
```

数据库快照使用 SQLite `VACUUM INTO`，不复制正在写入的文件；`manifest.json` 记录计数、SHA-256、知识摘要、数据合同版本与来源。`--full` 还会纳入 `data/research/research.sqlite`（研究产物）与 `runs/` 任务产物，并在校验时比对研究产物计数；轻量包只含可查询的制备知识。备份先写临时目录，成功后改名，目标已存在时拒绝覆盖。`.env`、`.runtime/sessions`、`.runtime/model-store.json` 与 `node_modules` 不进入任何备份包。恢复要求目标目录为空（或显式 `--force`），恢复后立即比对摘要与计数。

## 真实任务评测

`evals/tasks/frozen-20261105.json` 冻结了 24 道试点任务，覆盖金属集合检索、条件筛选、样品比较、证据追溯与边界情况；每题带成功标准与“严重错误”定义。

```powershell
npm run eval:score -- --init results/run-1.json    # 生成逐题记录模板
npm run eval:score -- --results results/run-1.json # 输出汇总（Markdown 或 --json）
```

分别报告完整任务成功率、严重事实错误、来源支撑、耗时、成本与基础设施失败；基础设施失败不计入成功率但单独列出。评测协议见 `docs/real-task-evaluation-20261105.md`。

研究任务的题集、对照条件和计分方式见[真实任务评测协议](docs/real-task-evaluation-20261105.md)。

## 数据与产物

Git 源码树包含命令行与桌面程序、文档、测试和只读演示库 `data/demo/spina.sqlite`。论文原件和实际工作库由同仓库的 [GitHub Release](https://github.com/YitiAnz127/SpinA/releases/tag/spina-data-20261213) 分卷提供。目录和校验方式见 [data/README.md](data/README.md)。

| 路径 | 内容 |
| --- | --- |
| `data/demo/spina.sqlite` | 随仓库分发的只读演示快照，`npm run demo` 直接读取，不需要复制。 |
| `data/paper/` | 论文正文与 SI。导入附件会创建按内容摘要命名的副本，保留原文件。 |
| `data/literature/working-knowledge-pages.jsonl` | 与工作库 SHA-256 绑定的原页文字快照，供跨论文检索与引用核对。 |
| `data/literature/selected-500.jsonl` | 可选，批处理清单。 |
| `data/distillation/spina.sqlite` | 工作库：已发布的结构化实验、修订号、任务状态、人工审核记录。不复制全文、不保存向量。 |
| `data/distillation/runs/<run_id>/record.json` | 单次任务的精简交付：论文、来源、样品（目标相与可匹配金属、原料、步骤与条件、页码、问题说明）。草稿、核验与程序检查另存同目录。 |
| `data/distillation/pages/` | 页图缓存，按完整来源路径与 PDF 内容摘要隔离版本。 |
| `data/distillation/batch/` | 批处理队列、单实例锁、每次调用的缓存与日志。 |
| `backups/` | `npm run backup` 生成的备份包，默认不进版本库。 |
| `exports/` | `npm run export` 生成的候选对照，默认不进版本库。 |

### 演示知识库

`data/demo/spina.sqlite` 是一份生成好的知识库快照：140 篇确认入库、255 篇待核对、978 条任务状态。`npm run demo` 以只读方式打开它，不调用模型、不读取 PDF、不写入工作库；没有 DeepSeek 密钥或 ChatGPT 订阅时仍可使用。

桌面版单独使用发行包中的工作库。演示库只包含结构化制备信息、DOI 题录、证据页码、短引文和原文件相对路径。其生成时间、计数来源与重建方式见 [data/demo/README.md](data/demo/README.md)。

## 领域工具

| 工具 | 用途 |
| --- | --- |
| `distill_paper` | 单篇蒸馏 + 核验 + 发布。 |
| `resume_distillation_run` | 复用已有 DeepSeek 输出继续核验与返工。 |
| `read_paper_pages` | 按原始页码读取文字、布局文本、表格与原页图；每次最多 20 页，不调用模型、不入库。 |
| `inspect_paper_sources` | 查看某论文实际解析到的来源（正文/SI、页数、提取方式）。 |
| `get_distillation_result` | 按 `paper_id` 读已入库记录，或按 `run_id` 读任务状态。 |
| `get_sample_preparation` | 读取指定版本的单个样品及其共用祖先流程，保留各层步骤、差异、短引文和限制，供主模型展开方法。 |
| `get_preparation_evidence` | 按样品及字段 ID 反查锁定版本的原始值、状态、限定和库存短引文，不依赖 PDF。 |
| `search_spinel_experiments` | 按金属集合或目标相的固定化学式检索样品。化学式命中保留相 ID、组成字段、来源页和并存相。 |
| `search_preparation_conditions` | 跨论文按同一步骤的温度、时长及原料名称筛选字段候选，保留版本、字段证据和待复核情况。 |
| `search_route_constraints` | 聚合整条路线的最高温度、总时长与必需/排除操作，返回满足/不满足/无法判断三态。 |
| `repair_uncertain_paper` | 对指定疑惑记录做定点修正。 |
| `sync_verified_matching` | 同步已核验记录的金属匹配索引。 |

研究分析工具（与制备工具分开注册）：

| 工具 | 用途 |
| --- | --- |
| `plan_research_task` | 把多步研究问题编译成有依赖的计划，列出未满足输入与需要的信息域。 |
| `resolve_material_identity` | 分层解析材料身份；变量式保留符号与定义域。 |
| `relate_material_entities` | 分层判断两个材料对象的关系，不给单一相似度分数。 |
| `build_specimen_lineage` | 样品状态谱系；`shared_from` 只作为制备继承边。 |
| `analyze_sample_series` | 论文内系列对照：改变了什么、哪些未报告、能否单独归因。 |
| `explain_claim_disagreement` | 论断分歧分类与独立来源计数。 |
| `record_research_objects` | 登记显式样品关系、观察、论断与假设，并做合同校验。 |
| `extract_paper_observations` | 从论文表格抽取一个指标，配对样品、绑定修订版，并自动做系列对照。 |
| `check_evidence_continuity` | 重新蒸馏后判断旧观察与样品关系是否仍对应当前修订的实验样品。 |
| `identify_discriminating_observations` | 找出能区分竞争假设的观察；不能区分时明确说明。 |
| `prepare_computation_spec` | 解析 CIF/POSCAR，输出带待定参数的计算任务规范。 |

## 检索与记录语义

`search_spinel_experiments` 默认 `match=exact`，要求目标相金属集合恰好一致；`match=superset` 单独查询含额外金属的补充体系；`related` 只返回补充体系的条目计数。`include_uncertain=false` 排除疑惑版本与可能匹配项。

返回分页对象：`results` 是当前页，`total` 为符合条件的版本／样品／相条目数，`has_more` 与 `next_offset` 表示后续页。默认 `limit=20`、`offset=0`，每页最多 100 条。确认与疑惑并存的版本分别计数，不等于独立论文数或独立配方数。

每条结果携带 `record_ref={paper_id, version, revision, verified_at}`；展开具体样品时，将完整 `record_ref` 和 `sample_id` 传给 `get_sample_preparation`。只给论文 ID 时，先用 `get_distillation_result` 取得实际版本和样品 ID。版本被替换或移除时要求重新检索，不自动回退。发布时在同一事务内核对开始读取的确认版与疑惑版快照，任一被其他任务更新则拒绝覆盖并结束为失败。任务产物先写入文件；论文记录与任务的发布终态随后在同一个 SQLite 事务内提交，终态保存失败会回滚论文更新及旧疑惑版清除。

样品流程工具只读数据库，不额外调用模型或读取 PDF。`preparation.samples` 按共用祖先到所选样品排列，保留各层原始步骤顺序和对象 ID；主模型结合论文级 `notes`、样品差异和字段限定组织实际流程。数组顺序表示依赖关系，不能直接把所有步骤串联，也不能用父流程数值填补子样品明确的未知条件。循环引用、缺失祖先或不存在的样品会明确报错。

追问某个条件的依据时，用 `get_preparation_evidence` 传入同一 `record_ref`、目标 `sample_id` 及 `field_path`。路径使用原始样品 ID、步骤／原料／相 ID 和变量／条件名称，不使用数组下标；只能读取目标样品及其共用祖先。返回的 `fields` 列表逐项保存 `source_sample_id`、原始 `fact` 和步骤上下文。同名字段有多项时全部返回并标明 `ambiguous=true`，不任意选取或合并；`context` 保留继承限制。`evidence_scope=stored_record` 表示只读取库存证据，原件删除后仍可用，不代表本次重新核查原文。没有保存引文时不补造，`has_recorded_content=false` 的空默认字段也不等于作者未报告。

三种“问题”不混用：

- `missing_information`：原文未报告个别条件或外部方法未取得。主要制备信息完整时不阻止确认入库。
- `source_limitations`：原文自身含糊、数值冲突或产物未明确确认。不是抽取错误。
- `issues`：记录偏离原文的具体抽取问题（已确认错误或明确要求修正）。已确认错误不能靠 `source_limit` 标签变成论文限制。

已确认且影响匹配的错误按样品／目标相范围排除，不能继续进入 `possible` 候选；真实来源限制仍可保留为可能匹配。

疑惑版本（`published_uncertain` / `status=uncertain`）存入历史待核对表，不覆盖既有确认版本；它本身不等于存在抽取错误。确认入库也不等于科学正确性。

## 跨库条件筛选

可在对话中要求“筛选 Ni–Co 中退火温度低于 400℃、同一步保温 48 小时的记录”，或“找原料表列有尿素的样品”。`search_preparation_conditions` 至少需要温度、时长或原料条件之一；步骤关键词 `step_terms` 仅作附加过滤，不能单独使用，搭配原料条件时同样限制步骤。也可附金属集合条件。

- 温度查询使用 °C；时长可用 `s`、`min`、`h`、`d`，默认 `h`。范围默认包含端点，严格低于／高于可排除端点。库存单值的常见单位会换算，原始字段和短引文保留。
- 温度和时长须落在同一步，不能把干燥温度与另一煅烧步骤的时长拼成命中。共用祖先、未绑定步骤的样品变量、复杂范围和明确未知均需结合完整流程复核。
- 原料条件组之间取 AND，同组别名取 OR，按保存的名称或化学式字面匹配。`not_listed` 只表示库内未列出，不能证明实验实际没有使用。
- `include_uncertain` 默认 `true`，与金属检索一致，包含历史待核对版本及可能匹配项，结果分别保留版本与状态。设为 `false` 同时排除这两类，不改变详情读取时“确认版优先”的独立规则。
- `total` 按版本／样品计数；`field_matches` 是字段支持数，`needs_review` 为待复核候选，`unevaluable_samples` 表示缺少可比较字段。结果分页返回；展开时沿用 `record_ref` 和 `sample_id`，具体字段可继续反查。字段命中不等于整条路线最高温度或总时长满足。

该工具只读取 SQLite，不依赖 PDF、页图、向量索引或额外模型调用。主模型对要实际列为满足条件的样品，继续通过流程展开和证据反查判断适用范围。

## 整条路线约束

`search_preparation_conditions` 只判断同一步骤内的字段。要回答“整条路线最高温度是否低于 400 ℃”“一天内能否完成”“是否用到球磨”，用 `search_route_constraints`（或 `npm run demo -- route`）。

- **聚合范围**：所选样品及其显式 `shared_from` 祖先的全部步骤；按记录顺序视为顺序执行，不推断并行或替换关系。
- **数值类型**：单值、区间、上下界、近似值、分段温程。范围取上界判最高温度，总时长取上下界，**不使用区间中点**。
- **三态结果**：`satisfied` / `violated` / `undetermined`。缺少温度或时长的步骤使结果不确定，而不是判为满足或不符合。
- **总时长**：要求每一步都有可解析时长；缺少时只给已知下界与 `unknown_steps`，不给估计值。
- **操作**：必需操作缺失 → `undetermined`（库内未记录不等于未使用）；排除操作命中 → `violated`。
- **受控同义词**：annealing/退火、calcination/煅烧、ball milling/球磨、urea/尿素等；水合物、浓度规格和相近但不同的工艺（退火/煅烧）不合并。

```bash
npm run demo -- route --metals Ni,Co --max-temp 400 --max-hours 24 --json
npm run demo -- route --require 退火 --forbid 球磨
```

返回满足/无法判断/不满足的计数、每个样品的步骤聚合、`unknown_steps`、`reasons` 与 `assumptions`。`undetermined` 既不是符合也不是不符合，回答时必须说明缺少哪些步骤或时长。

## 知识库报告

`npm run report` 按当前数据库生成新的北京时间快照目录，包含报告、论文清单、样品清单、逐篇制备内容及完整结构化 JSON。它只读取 SQLite 和可选题录，不检查或要求保留 PDF，也不依赖特定批处理任务。数据库、题录和输出目录均须在项目内，目录链接也会核对实际目标；已有报告目录不会被覆盖。

默认运行使用当前库和项目题录。指定 `--database` 时默认只统计该数据库，可用 `--catalog` 显式加入对应 JSONL，快照会记录两者来源。坏 JSON、结构无效或身份不符的实验／任务逐行跳过，`records.json`、`summary.json` 及报告顶部会列出表名、论文或任务 ID 和原因，并注明统计不完整；损坏记录不混计为“未入库”。缺库、缺少实验表或输出路径错误会给出可读报错。

```powershell
npm run report
npm run report -- --output reports/my-snapshot
npm run report -- --database data/demo/spina.sqlite --output reports/demo-snapshot
npm run report -- --database data/demo/spina.sqlite --catalog data/literature/selected-500.jsonl --output reports/demo-with-catalog
```

## 配置

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `DEEPSEEK_API_KEY` | 空 | 蒸馏与修正的密钥；优先于 `/login` 保存的认证。 |
| `SPINA_DISTILL_MODEL` | `deepseek-flash` | 蒸馏模型。`deepseek-v4-pro` 不支持图像，带页图的任务会明确报错。 |
| `SPINA_DISTILL_EFFORT` | `high` | `low` / `high` / `max`；官方 `medium` 映射为 `high`。 |
| `SPINA_REPAIR_EFFORT` | `max` | 修正阶段独立使用的推理强度，取 `low` / `high` / `max`，不随蒸馏强度自动改变。 |
| `SPINA_BATCH_CONCURRENCY` | `2` | 批处理并发，1–4。 |
| `SPINA_PDF_PYTHON` | 自动探测 | 指定 Python 解释器；默认写入 `.runtime/pdf-tools.json`。 |
| `SPINA_OCR_LANGUAGES` | `eng+chi_sim` | Tesseract 语言组合。 |
| `SPINA_OCR_LANG_PATH` | `.runtime/tessdata` | 识别模型目录。 |
| `SPINA_PDFTOPPM_PATH` | 未设置 | Poppler `pdftoppm` 路径，用于普通文本页原页图。 |

请求固定发往 `https://api.deepseek.com/chat/completions`，JSON 模式只取最终答案，思维链不写入结果或日志。批处理缓存必须同时符合来源、提示词、提供商、模型与思考强度；强度不一致的旧结果不复用，失败时不静默切换模型或降低强度。

## 页面图像与 OCR

`npm run setup:pdf` 复用可用 Python，并核对三个提取库的实际安装版本与 `requirements-pdf.txt`。版本不一致会明确提示；缺少依赖时在 `.runtime/pdf-python/` 建环境并安装固定版本。`npm run setup:pdf -- --check` 只输出实际版本和核对结果，不安装、下载或改写配置；缺少依赖或版本不一致时返回非零状态。

提取用 `pdfplumber`，文字提取失败用 `pypdf`；未配置 Python 时仍可用 PDF.js 读普通文字层，并明确标注没有结构化表格提取／OCR。新导入时未配置 `pdftoppm`，没有页图的页面会在 `warnings` 中说明仅使用文字和表格；已有 OCR 原页图继续保留。OCR 语言模型目录须位于项目内，包括目录链接的实际目标。

原始页面图像供模型核读文字、化学式与表格，不从 XRD 图推断相。页图按完整来源路径与 PDF 内容摘要隔离缓存，同名文件或内容更新不会覆盖另一来源或旧版本的页图。OCR 结果中的公式、上下标与数值仍需对照原图核验。

## 已知限制

- **核验通道固定**：必须能通过 Pi 完成 ChatGPT OAuth 登录并使用 `openai-codex/gpt-6.1-sol`；没有该订阅时只能做提取与草稿，无法完成入库流程。
- **本地来源目录**：论文原件位于 `data/paper/` 或新增主清单的 `fulltext/`、`supplement/` 归档内。
- **条件筛选范围**：单步筛选支持温度、时长和原料。整条路线支持最高温度、总时长与必需或排除操作的三态判断，并行与替换关系仍需人工确认，缺少时长的步骤只给下界。全文检索入口见上文“MinerU 与 WeKnora”。
- **只在 Windows 实测**：脚本对 Windows/macOS/Linux 做了分支，但开发与验证环境是 Windows 11 + Node 24。
- **批处理单进程**：并发只在进程内；同一工作库的第二个写入进程会被项目级锁拒绝，而不是靠文档提醒。跨主机共享同一份数据库文件仍不在支持范围。
- **人工核对的范围**：只能确认/修正已定位到具体字段的内容；`samples`、`reader_view.*` 这类指向整段或派生视图的问题只能保留冲突或请求模型重抽。审核不重新读取 PDF，引文来自库存证据。
- **演示库与工作库分离**：演示库只读，任何 `review apply`、蒸馏、批处理都写入工作库。
- **研究分析层的输入边界**：样品关系、结果观察、论断与假设需要显式登记，或通过 `observe` 从表格抽取；当前不会从曲线图读数值，也不自动抽取性能、表征或机理。没有登记观察时，系列分析只做设计判断，不判断效应。
- **表格抽取的边界**：只处理有行列结构的表格；合并单元格、多级表头、跨页表格会报告未解决。表格里的参考文献行不会被自动当作本文样品。
- **计算准备不执行计算**：只解析 CIF/POSCAR 并列出待定参数，不运行 DFT，也不判断结构是否物理合理。

## 开发

```powershell
npm run check   # .mjs 语法、TypeScript 与批处理 .mjs 严格类型检查
npm test        # 仅运行 tests/ 和 evals/ 下的项目测试
npm run doctor  # 环境诊断
npm run demo    # 只读演示
```

测试使用合成 PDF 与确定性模型响应，不需要提供商认证。用例数量以 `npm test` 输出为准；未配置 Python 或 Poppler 时，相应 PDF 提取/OCR/页图用例自动 skip。`npm run doctor` 会明确报告这类可选项，避免“整体绿色但关键用例一直跳过”。真实论文的科学事实质量仍须在实际蒸馏中核查。

新增的离线命令（`demo`、`review`、`export`、`backup`）只依赖 Node 与 SQLite，测试通过子进程验证真实退出码与输出，不依赖模型。

源码结构：

| 文件 | 职责 |
| --- | --- |
| `SpinA.exe`、`SpinA.dll` | Windows 桌面宿主，加载 WebView2 并通过私有管道调用本地 Node.js。当前仓库提供已编译的宿主，未包含对应 C# 工程。 |
| `resources/web/` | 桌面页面、会话、科研工具、模型配置和主题效果。 |
| `resources/src/` | 桌面请求、模型适配、登录、任务队列和原版 Pi 桥接，共用根目录 `src/` 的研究逻辑。 |
| `src/setup-desktop.mjs` | 桌面安装、运行依赖和已解压数据校验。 |
| `src/cli.mjs` | 固定项目工作目录，启动本地 Pi，配置加载范围与会话目录。 |
| `src/doctor.mjs` | 分场景环境诊断：Node、数据库、查询自检、PDF/OCR、模型认证；联网需显式开启。 |
| `src/demo.mjs` | 只读打开演示库，提供金属检索、条件筛选、样品展开与证据反查。 |
| `src/review.mjs` | 人工核对工作台：问题列表、证据对照、字段修订、审核历史。 |
| `src/export.mjs` | 选中样品的对照表导出（Markdown/CSV/JSON），保留字段归属与 `record_ref`。 |
| `src/backup.mjs` | 一致性备份、校验、恢复到空目录与恢复演练。 |
| `src/cli-format.mjs` | 离线命令共用的表格与参数解析（CJK 宽度对齐）。 |
| `src/batch.mjs` | 批处理队列、并发、停止标记与来源校验。 |
| `src/batch-lock.mjs` | 项目级单实例锁：实例标识、pid 存活判断、心跳与失效锁归档。 |
| `src/batch-recover.mjs` | 崩溃后的队列对账：以数据库终态为准，重排未完成任务。 |
| `src/batch-cache.ts` / `src/batch-retry.mjs` | 批处理缓存键与重试。 |
| `tsconfig.batch.json` | 批处理及其 I/O、重试、锁脚本的严格 JavaScript 类型检查，纳入 `npm run check`。 |
| `src/report.mjs` | 从数据库和题录生成可独立使用的知识库快照报告。 |
| `src/setup-pdf.mjs` | 安装或只读核对 PDF 提取依赖及其固定版本。 |
| `src/model-policy.ts` | 核验模型与推理强度策略。 |
| `src/spina.ts` | 扩展入口，注册领域工具与 `/distill`、`/spina`。 |
| `src/system-prompt.md` | 对话定位与回答约定。 |
| `src/skills/pdf-extraction/` | PDF 技能说明与 Python/Node 提取脚本。 |
| `src/distillation/pdf-extraction.ts` | Python 提取与本地 Tesseract OCR 适配。 |
| `src/distillation/documents.ts` | 题录查找、PDF 解析与来源边界。 |
| `src/distillation/images.ts` | 页图渲染与缓存。 |
| `src/distillation/deepseek.ts` | DeepSeek 官方 API、JSON 与页图适配。 |
| `src/distillation/agents.ts` | 蒸馏与核验角色。 |
| `src/distillation/prompts/` | 蒸馏、修正、核验提示词。 |
| `src/distillation/schema.ts` | 数据合同、证据校验与元素集合派生。 |
| `src/distillation/pipeline.ts` | 一次蒸馏、核验、最多 3 轮修正与发布。 |
| `src/distillation/store.ts` | SQLite、版本、检索分页、审核记录与逐轮产物。 |
| `src/distillation/review.ts` | 问题分类、字段定位、结构校验与审核发布事务。 |
| `src/distillation/missing-information.ts` / `source-version.ts` | 缺项归类与来源版本。 |
| `src/distillation/tools.ts` | Pi 模型适配与领域工具入口。 |
| `src/distillation/preparation.ts` | 锁定版本的样品与共用流程读取，保留步骤和条件原始归属。 |
| `src/distillation/evidence.ts` | 按对象 ID 定位制备字段，返回库存证据及适用范围上下文。 |
| `src/distillation/conditions.ts` | 跨库结构化条件筛选、保守单位换算及带版本的候选分页。 |
| `src/distillation/numeric.ts` | 单值/区间/上下界/近似值/分段温程的显式解析；不做中点替代。 |
| `src/distillation/route.ts` | 整条路线聚合：最高温度、总时长、必需/排除操作的三态判断。 |
| `src/distillation/synonyms.ts` | 受控步骤与试剂同义词；水合物与浓度规格不合并。 |
| `src/research.mjs` | 研究分析层命令行：身份、关联、谱系、系列、论断、假设、结构与计算准备。 |
| `src/research-tools.ts` | 研究能力的 Pi 工具适配；不实现科学规则。 |
| `src/research/contracts.ts` | 研究任务、产物、provenance 与能力合同（输入/输出/前置条件/不支持情形）。 |
| `src/research/store.ts` | 研究产物库 `data/research/research.sqlite`：产物、关系、观察、论断、假设。 |
| `src/research/materials.ts` | F1 化学式解析、变量定义域、结构表述分层与材料关联。 |
| `src/research/specimens.ts` | F4 样品谱系与观察主体绑定。 |
| `src/research/study-design.ts` | F2 系列对照、变量差异与观察可比性。 |
| `src/research/claims.ts` | F3 论断合同、分歧分类与独立来源计数。 |
| `src/research/hypotheses.ts` | F5 可反驳性检查与区分性观察。 |
| `src/research/computation.ts` | F6 CIF/POSCAR 解析与计算任务规范。 |
| `src/research/facets/observations.ts` | 论文表格观测抽取：指标列、单位、样品配对、条件与版本绑定。 |
| `src/research/adapters/preparation-reader.ts` | 复用现有版本绑定读取，不另写一套记录访问。 |
| `evals/tasks/` | 冻结的真实任务验收集。 |
| `evals/score-tasks.mjs` | 评测计分：成功率、严重错误、来源支撑、耗时、成本、基础设施失败。 |

## 许可与合规

本项目源码采用 [MIT License](LICENSE)。第三方组件和数据各自适用原有许可。桌面前端的第三方声明见 [NOTICES.txt](resources/web/vendor/NOTICES.txt)，WebView2 组件版本和许可见 [Microsoft.Web.WebView2 1.0.2535.41](https://www.nuget.org/packages/Microsoft.Web.WebView2/1.0.2535.41)。本版 `SpinA.exe` 与 `SpinA.dll` 没有代码签名，安装脚本会核对本版本随附二进制文件的 SHA-256。

- 论文及工作库通过发行资产单独分发。发布清单只覆盖指定数据文件，账号凭据、运行日志、缓存、私人配置和模型权重不随包分发。
- 使用者需自行确保所处理 PDF 的获取方式合法，并遵守出版商的文本与数据挖掘条款。
- 结构化结果可能包含论文摘录与原文表述，对外发布前请自行核对版权与引用规范。
