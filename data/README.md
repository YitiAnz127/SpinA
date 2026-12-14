# 论文与知识库安装

桌面版读取 `data/distillation/spina.sqlite`。源码树中的 `data/demo/spina.sqlite` 是另一个只读快照，仅供演示与回归测试。

**已下载 [SpinA.zip](https://github.com/YitiAnz127/SpinA/releases/download/spina-project-20261214/SpinA.zip) 的用户**直接按[项目首页](../README.md#windows-桌面版)首次配置即可。项目包已有工作库、题录、检索索引、原页快照、回放数据和工作库能定位到的全部 284 个 PDF 文件。包内的 `data/project-manifest.json` 记录这 297 个数据文件的长度和 SHA-256。不要再叠加解压数据分卷。

**原页覆盖范围**按工作库的论文编号与记录来源路径去重后有 412 组来源。发行时 285 组能与原件及页快照核对，覆盖 266 篇论文、3,355 页。另有 127 组来源涉及 126 篇论文，记录所指原件在整理时已缺失。仍可查阅已有结构化字段和短引文。额外收集的同主题文件不能自动替代这些来源。

## 从源码安装

如果使用 Git 克隆或 GitHub 自动生成的 Source code，请从下列两种方式中选择一种。全程使用新的项目目录。

1. **只需要工作库和配套论文**。从相同版本的 `SpinA.zip` 中复制 `data` 目录下的 `distillation`、`literature`、`paper`、`replay` 及 `project-manifest.json` 至源码的 `data` 下，运行根目录的「首次配置.cmd」。
2. **还需要未入库论文与补充材料**。从 [spina-data-20261213](https://github.com/YitiAnz127/SpinA/releases/tag/spina-data-20261213) 下载全部分卷，按下方步骤操作。分卷的清单与项目包清单不同。

## 新安装

1. 在项目中新建 `release-assets` 目录，将 6 个 `SpinA-data-*.zip`、`manifest.json`、`SHA256SUMS.txt` 和 `README-data.md` 下载到该目录。GitHub 自动生成的 Source code ZIP 仅包含代码、桌面程序和演示库。
2. 关闭 SpinA，在新克隆的项目根目录执行以下 PowerShell 命令。已有工作库请先另行备份，并使用独立目录解压新数据。

```powershell
$ErrorActionPreference = 'Stop'
$bundle = (Resolve-Path -LiteralPath '.\release-assets').Path
$manifest = Join-Path $bundle 'manifest.json'
if (Test-Path -LiteralPath '.\data\distillation\spina.sqlite') { throw '已有工作库，请改用空白项目目录。' }
$expected = 'eed053d6709d6cc26d22368201d647d2ff803c8b4ec8e31b745ce00a20681cf1'
if ((Get-FileHash -LiteralPath $manifest -Algorithm SHA256).Hash -ne $expected) { throw '数据清单与本版本不符。' }
$archives = (Get-Content -LiteralPath $manifest -Raw -Encoding utf8 | ConvertFrom-Json).archives
if (-not $archives) { throw '缺少数据分卷清单。' }
foreach ($part in $archives) {
    if ($part.name -notmatch '^SpinA-data-\d+\.zip$') { throw '分卷名称无效。' }
    $zip = Join-Path $bundle $part.name
    if ((Get-FileHash -LiteralPath $zip -Algorithm SHA256 -ErrorAction Stop).Hash -ne $part.sha256) {
        throw "请重新下载 $($part.name)"
    }
}
foreach ($part in $archives) {
    Expand-Archive -LiteralPath (Join-Path $bundle $part.name) -DestinationPath . -ErrorAction Stop
}
npm ci
if ($LASTEXITCODE -ne 0) { throw '依赖安装未完成。' }
npm run setup:desktop -- --verify-data "$manifest"
```

3. 解压后应看到 `data/paper/`、`data/literature/` 和 `data/distillation/spina.sqlite`，避免出现 `data/data/` 两层目录。安装命令会逐文件校验大小和 SHA-256，再核对原页快照绑定的数据库摘要。通过后双击 `SpinA.exe`。

如果已有自己的工作库，日常只运行 `npm run setup:desktop -- --check`。开始蒸馏或发布审核修订后，工作库的 SHA-256 可能与发行清单不同。请在「科研工具 → 项目操作 → 文献与索引」中重建问答原页快照。缺失原件、未完成提取的页面和样品绑定不明的片段仍需独立核对。

## 目录约定

| 路径 | 用途 | 分发方式 |
| --- | --- | --- |
| `data/demo/spina.sqlite` | 只读演示快照，`npm run demo` 直接打开。 | Git |
| `data/distillation/spina.sqlite` | 桌面版和命令行共用的工作库，保存蒸馏、审核和批处理发布的结构化记录。 | Release |
| `data/paper/` | 论文正文、SI 和 DOI 映射。导入附件后的内容副本位于 `desktop/` 子目录。 | Release 中的原件和映射，用户新增副本留在本机 |
| `data/literature/selected-500.jsonl` | 原始候选题录，按行保存论文编号、DOI 和标题。 | Release |
| `data/literature/new-500/` | 新增清单及其全文与补充材料。 | Release |
| `data/literature/working-knowledge-pages.jsonl` | 按来源和物理页组织的页内文字，绑定工作库摘要。 | Release |
| `data/literature/local-pages.sqlite` | 单独建立的本地全文索引，仅覆盖已索引文档。 | Release |
| `data/replay/K2CO3-all.csv` | 历史实验回放输入，来源见 [README](../README.md#自主科研)。 | Release |
| `data/distillation/runs/`、`pages/`、`batch/` | 逐任务产物、页图缓存、批处理队列和锁。 | 本机生成 |
| `data/research/research.sqlite` | 课题、预测、研究证据、假设修订和测量结果。 | 本机生成 |
| `data/structures/` | 可选的 CIF、POSCAR 等计算输入。 | 自行提供 |

## 演示库与工作库

- `data/demo/spina.sqlite` 只读。`npm run demo`、`npm run doctor` 都只读取它，不会覆盖工作库。
- 发行工作库按论文编号去重并优先采用确认版，共 392 篇论文、1,560 个样品。演示库按相同口径有 391 篇论文、1,558 个样品。原件数、已经入库的论文数和有可读原页的论文数分别统计。
- 演示库的生成时间、计数来源与重建方式见 `data/demo/README.md`。

## 提醒

- 发行资产按版本提供。请遵守各来源的授权范围，勿将个人登录配置、抓取凭据、临时运行文件或本机新增资料混入数据包。
- 页图缓存位于 `data/distillation/pages/`，按来源路径与 PDF 内容摘要隔离，可从原 PDF 重新生成。
- 备份包写到 `backups/`，导出写到 `exports/`，两者都不进版本库。
