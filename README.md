# SpinA

**面向绿色燃料的尖晶石催化剂制备与自主科研智能体**

给定一项实验约束，SpinA 可以沿着样品和共用前驱体的制备步骤逐项筛选，再回到论文页码核对依据。你也可以选定一篇论文，建立课题、比较实验条件、登记预测和实测结果。

[下载项目文件夹 SpinA.zip](https://github.com/YitiAnz127/SpinA/releases/download/spina-project-20261214/SpinA.zip)　[版本与校验值](https://github.com/YitiAnz127/SpinA/releases/tag/spina-project-20261214)　[科研案例](docs/使用案例.md)　[命令行与开发指南](docs/命令行与开发指南.md)

## Windows 桌面版

首次体验推荐下载上方的 **SpinA.zip**。完整解压后只有一个 `SpinA` 文件夹，内含应用、源码、工作库、原页文字和与工作库匹配的论文原件。首次联网安装依赖后，下面三个示例都能在本机进行，无需账号或 API Key。

1. 准备 Windows x64、[Node.js 24 LTS x64](https://nodejs.org/en/download)、[.NET 10 Desktop Runtime x64](https://dotnet.microsoft.com/en-us/download/dotnet/10.0) 和 [WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/)。已安装的组件可跳过。请在 .NET 下载页选 **Desktop Runtime**。
2. 解压到有写入权限的短路径，例如 `D:\SpinA`。不要在压缩包内启动，也不要把 EXE 单独拖出文件夹。请预留约 3 GB 空间供下载、解压和安装。
3. 在解压后的文件夹双击 **首次配置.cmd**。看到 `Setup complete` 后，双击 **SpinA.exe**。以后直接打开 EXE 即可。

也可在包含 `package.json` 的目录打开 PowerShell，依次执行以下命令。每步成功后再继续。

```powershell
npm.cmd ci --ignore-scripts
npm.cmd run setup:desktop -- --verify-data data/project-manifest.json
.\SpinA.exe
```

`--verify-data` 用于首次安装时验证发布文件。以后已录入或审核过数据时，只需运行 `npm.cmd run setup:desktop -- --check`，避免把自己的修订误判为下载错误。

## 先试三个无需登录的操作

| 要验证什么 | 在哪里操作 | 可核对的结果 |
| --- | --- | --- |
| 工作库和样品 | 在左侧「文献库」搜索 `SPINA-0202`，进入论文，在「制备样品」选择 `NiCo2O4_i800` | 可查 800 ℃、4 h 的处理步骤与引文 |
| 设备温度限制 | 「科研工具 → 证据检索 → 整条路线」输入目标相 `NiCo2O4`、全程最高温度上限 `400`，其他保持默认，点击「检索工作库」 | 67 条记录中，明确超限 6 条、无法判定 61 条、确认满足 0 条 |
| 追溯具体读数 | 「科研工具 → 证据检索 → 研究问题」输入 `i800 454 mV`，限定论文 `SPINA-0202`，点击「检索工作库」。在正文第 8 页点击「读原页文字」，再点两次「继续阅读」 | 表 1 的 η₁₀ 列中，i600 为 430 mV，i800 为 454 mV。可对照 `data/paper/10.3390_ma13183918.pdf` 原件 |

整条路线会计入共用步骤。缺少温度时，系统保留“无法判定”，不能据此断言路线满足或违反温度上限。首页输入框用于模型对话，离线体验请从左侧「文献库」或「科研工具」进入。

## 需要进一步配置的功能

- **模型对话**。在「设置 → 模型与服务」连接 ChatGPT、OpenRouter 或其他支持的服务。用户自行授权，费用按所选服务计算。新增连接先做工具调用测试，通过并保存后才可在对话中调用工作库或分析选中的附件。切换服务商前可选择是否携带历史消息。
- **科研任务**。在论文详情选择「以本文开展研究」，填写问题、研究指标和篇数。可继续取证、核对对照条件、导出报告，也可在「科研工具 → 项目操作」进行历史回放。回放结果仅反映历史数据。
- **新 PDF 的表格与 OCR**。建议先安装 Python 3.13，再执行 `npm.cmd run setup:pdf`。需要联网下载组件。基础安装可以查工作库、原页文字快照和 PDF 文字层。重新提取表格、扫描页识别、页图渲染和重建快照所需的工具见[详细配置](docs/命令行与开发指南.md#前置条件)。
- **论文蒸馏和独立核验**。沿用独立的 DeepSeek 与 Pi 认证配置，普通对话登录不会自动启用。提交给模型的内容可能包含论文材料。请先确认授权范围、费用与数据去向。[配置和使用](docs/命令行与开发指南.md#源码配置)

## 代码与数据

- **项目包**含 392 篇论文的 1,560 条样品记录。原页快照覆盖 266 篇、3,355 页。随附 284 个 PDF 文件，按内容去重为 283 份，对应 285 组来源。另有 126 篇的历史记录缺少部分或全部原件，可查看库内引文，无法逐页核验的部分会标明。
- **源码下载**。GitHub 的 Code → Download ZIP、自动生成的 Source code 和 Git 克隆含源码、桌面宿主及只读演示库。可执行 `npm.cmd ci`、`npm.cmd run demo -- search --formula NiCo2O4 --limit 5`。若要启动桌面版，直接使用上面的项目包，或按[数据安装说明](data/README.md)给全新源码目录安装数据。
- **扩展研究资料**。尚未绑定工作库的论文、补充材料及完整采集数据另存于[六卷数据发行页](https://github.com/YitiAnz127/SpinA/releases/tag/spina-data-20261213)。项目包无需另下这六卷。请勿覆盖已有工作库。

| 路径 | 用途 |
| --- | --- |
| `首次配置.cmd`、`SpinA.exe` | 首次检查与日常启动。宿主依赖同目录 DLL 和配置文件 |
| `src/`、`resources/` | 领域工具、知识库处理、桌面交互与模型服务 |
| `data/` | 论文、题录、工作库、原页文字、全文索引和回放数据 |
| `docs/` | 使用案例、开发指南和研究方法 |
| `tests/`、`evals/` | 自动化测试和任务评测 |

## 常见问题

- **双击无反应**。先确认首次配置成功，在 PowerShell 执行 `npm.cmd run setup:desktop -- --check` 查看缺少的依赖。用 `dotnet --list-runtimes` 确认有 `Microsoft.WindowsDesktop.App 10.x`。窗口空白时检查 WebView2。
- **没有工作库或清单**。确认下载的是发行页中的 `SpinA.zip`，并打开解压后包含 `SpinA.exe` 和 `data` 的目录。
- **依赖安装被中断**。确认网络可访问 npm，在全新解压目录重新执行上述命令。请勿将 `.env`、个人账号、运行缓存或私有研究文件打包分享。

## 许可与范围

项目源码采用 [MIT License](LICENSE)。Windows 宿主以未签名的 `SpinA.exe` 与 `SpinA.dll` 提供，仓库不含其 C# 工程。安装脚本核对宿主及 WebView2 文件摘要。第三方组件、论文及补充材料保留各自的权利声明。参见 [前端组件声明](resources/web/vendor/NOTICES.txt) 和 [WebView2](https://www.nuget.org/packages/Microsoft.Web.WebView2/1.0.2535.41)。模型权重和账号不随项目分发。
