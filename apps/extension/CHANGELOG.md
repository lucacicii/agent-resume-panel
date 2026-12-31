# Changelog

Languages: [简体中文](#简体中文) | [English](#english)

本文件用于 Open VSX 发布说明，格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

This file is used for Open VSX release notes and follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## 简体中文

### [Unreleased]

### [2.56.1]

#### 修复

- **移除 Long Chat 阻塞式 `wait_task` 工具并自动迁移旧宿主与指令模板**：彻底移除 `wait_task` MCP 工具，避免协调器在派发后继续阻塞回合导致输入框无法继续发送消息；未传 `pipeline_id` 直接调用 `dispatch_task` 时自动创建并绑定管线（启动前落盘通知 `PipelineWatcher`，失败自动回滚），确保后台唤醒不漏不重；新增 `LONG_CHAT_PIPELINE_PROTOCOL_VERSION = 2` 检测，打开 Long Chat 时自动重启旧版 Herdr ACP 宿主以加载新版 MCP 工具集，并按精确哈希自动升级未手改的旧版 `~/.agent-resume-panel/long-chat/AGENTS.md`（保留用户自定义编辑）。

### [2.56.0]

#### 新增

- **Long Chat 多管线并发编排与任务路由**：新增三层调度模型（Long Chat → 多条管线 → 多个 Worker），同一 Long Chat 可同时监听并推进多条任务管线。新增 `create_pipeline` / `list_pipelines` / `update_pipeline` / `stop_pipeline` / `request_pipeline_route` MCP 工具并扩展 `dispatch_task` / `send_task` / `list_tasks`；协调器可通过动态管线上下文判断新消息归属，拿不准时生成内联路由决策卡片交由用户选择。面板新增管线标签条（支持钉选/筛选）、双层管线→Worker 抽屉（支持完成/释放、归档、worktree 运行与清理、消息重归属），以及后台独立运行的扩展级 `PipelineWatcher`（关页不中断、重开自动恢复、重启自动发现持久化管线，采用 Persist-Before-Ack 与发送仲裁保证事件不丢不重）。
- **同目录写冲突守卫与 Git Worktree 隔离**：同一仓库目录发生并发写冲突时，自动弹出冲突决策卡片，支持选择排队等待、`git worktree` 隔离运行（位于 `<panelHome>/worktrees/`）或强制并行；`done`/`archived` 管线与 `send_task` 重激活均走统一占用检测与安全退役流程，避免双写覆盖。

#### 修复

- **区分已停止 Worker 并加强退出校验**：`stop_task` 与对账逻辑现显式校验终端退出状态并防竞态覆盖。

### [2.55.0]

#### 新增

- **Long Chat 调度台**：侧边栏最顶部新增全局唯一的「Long Chat」置顶入口（带实时运行/警示 worker 徽标，列表筛选回归纯粹的 All / CLI / ACP），点击即打开/聚焦以 `omp` ACP 启动的 Long Chat 面板（多 VS Code 窗口自动故障转移共享；在对话标签栏中以专属琥珀色调始终钉选在所有对话最左侧）；面板顶部合并上下文增长预算与原地 `/compact` 按钮并支持分色 Worker 警示，输入框支持 `@` 双栏自动补全（左栏 Agents、右栏项目列表，当前工作区置顶，支持模糊子序列/首字母过滤与 `@~` / `@/` 路径直达，方向键 `←`/`→` 切栏、`↑`/`↓` 选中，缺省自动回退当前 VS Code 工作区并在话题切换时通过 `list_projects` / `search_agent_resume` 自动识别项目），对话流提供专属空态模板、原地压缩分割线与按需浮现的活跃 Worker 状态条；挂载专用 MCP 工具 `dispatch_task` / `list_tasks` / `wait_task` / `send_task` / `stop_task` / `read_task`，支持多 Agent 流水线（规划 → A 实现 → B Review → 发回 A 反审查），Workers 抽屉支持按活跃/已结束分组、通过 `terminal.read` 实时查看后台静默运行的 worker 屏幕（不再自动弹出终端标签抢焦点，可按需点击「打开终端」接管）、持久化保留已关闭终端的派发记录并支持一键「恢复会话」或「预览」、`outputFile` 交付物一键打开与引用到对话，并与 Artifact 抽屉互斥。
- **Long Chat 回忆工具 `recall_history` / `recall_get_message`**：Long Chat 专用 MCP 工具，按 IDF 加权关键词检索本 Long Chat 完整持久化历史（直接读取 ACP thread JSONL，不受当前模型上下文窗口与搜索索引同步延迟限制），支持 `offset` 分页与 `after`/`before` 时间过滤，并可通过 `recall_get_message` 读取被截断命中的完整原文；`scope: "all"` 时复用召回 Hook 的 `querySessionRecall` 额外检索其它已索引会话。`AGENTS.md` 已指导调度 Agent 在引用早前讨论或回答「不记得」前先调用。
- **召回 Hook 可选注入日志**：在面板设置文件 `settings.json` 中开启 `recallHookLog: true` 后，召回 Hook 会把每次注入事件以 JSONL 追加到 `recall-hook.log`（时间戳、提示词哈希、会话 ID、Hook 提供方、工作目录、命中会话），默认关闭且失败时静默。
- **Long Chat 长期记忆与单会话原地压缩**：全程复用同一个原生 `omp` 会话，不再按模型窗口比例等待或拆分多个原生会话：每 20 条消息或 8k 字符刷新一次结构化记忆（决策、偏好、待办、项目状态，带来源与时间），每轮自动检索与当前问题相关的早期摘录；当前会话增长达到 48k token（或 192k 字符）时，自动在同一 `omp` 会话内原地执行 `/compact`（保留活跃 `task_id`、`outputFile` 路径与关键决策）。记忆持久化到 `~/.agent-resume-panel/acp/long-chat/<chatId>.json` / `.md`，线程中显示压缩提示，仍支持手动压缩与 `recall_history` 按需查证。
- **Long Chat 仅调度模式**：Long Chat 的 `omp` 会话启动时附加 `--tools=` 与 `--only-mcp=agent-resume-panel`，移除全部内置 shell / 文件读写 / 搜索工具；MCP 保留 agent-resume-panel 的全部工具（含 `dispatch_*` 与 `recall_*` 调度工具）。未指定 agent 时 `dispatch_task` 默认启动已安装的第一个可派发 CLI（优先 `omp`），代码库问题也交由只读 worker 处理。已有旧版 Herdr ACP 宿主会因缺少 `dispatchOnly` 快照标记而自动重启。若本机未安装 `omp`，Long Chat 连接前会给出安装或配置绝对路径的明确提示；`dispatch_task` 启动前校验目标 provider CLI 是否可用，缺失时返回清晰错误。

### [2.54.0]

#### 新增

- **主动召回 Hook（Claude Code）**：新增命令「Configure Recall Hook…」，可注册 / 注销 Claude Code 的 `UserPromptSubmit` Hook；每次提交提示词前，Hook 只用本地搜索索引做一次只读 FTS 查询，仅在命中稀有词门槛时把最多 3 条早前会话指针（含 `provider:sessionId`、日期、标题、项目、轮数、正文长度与截断摘录，包裹在 `<agent-resume-recall>` 标签内）注入上下文，同项目会话优先，不调用模型、跳过 `/` 命令、查询失败时静默退出；要阅读或引用原文需调用 MCP `get_session`，注册 Hook 时若缺少对应 MCP 配置会自动补装。
  - 支持插件声明 Hook 客户端：插件 manifest 新增 `hook` 字段（`format: "json-claude-settings"`、`event`、`configPath`、`detectPaths`、`order`），外部插件注册后会自动出现在「Configure Recall Hook…」的客户端列表中，无需修改扩展代码；`create_agent_plugin` 也支持生成该字段。
  - 召回质量改进：中文按词切分并恢复「弹窗 / 间距 / 数据库」等复合词；`TMS-81510`、`MINIMAX_DATA_DIR` 等强标识符可单术语直通；多词查询在稀有词未命中时使用 FTS AND + 标题包含筛选；完全相同标题只保留排序最高的一条；ACP 会话纳入候选并按 `item_id` 排除当前会话。
  - 设置页「本地 MCP」新增「主动召回 Hook」状态与配置入口；并在 `docs/panel/mcp.md` 补充配置说明。

### [2.53.0]

#### 新增

- **GPU Webview 终端主屏跨页选中增强**：放大拖拽边缘自动滚动热区并支持按越界距离加速；支持 `Shift+Click` 扩展现有选区；修复 macOS / Chromium 下 `Shift + 鼠标滚轮` 横向转换导致的滚动失效；拖拽滚轮期间实时更新选区终点并按 `restty_scrollbar_total` 动态放开行号钳制；非全屏模式下新增 `Shift+PageUp` / `Shift+PageDown` / `Shift+Home` / `Shift+End` 本地翻页且不清空选区。
- **全屏 TUI 会话纯文本预览兜底**：Agent Terminal 右键菜单新增「打开会话纯文本预览」（未关联会话或 `preview: false` 的 provider 时保留并置灰），鼠标捕获提示条新增「预览」按钮并在全屏应用（Alternate Screen）下展示对应引导文案；Herdr 终端在缺少 `alma.session` / `argv` 时支持按 `provider + cwd + 标题`（仅精确匹配且跳过已被其他活跃终端占用的会话）回退关联。

#### 修复

- **修复自定义插件 Agent 会话预览与标题同步**：`loadSessionPreview`（及交接、搜索、摘要、重命名、报告等全部调用方）现优先调用插件 `hooks.search.loadTurns` 并支持读取 `catalog.db` 的 `transcript_refs`，不再要求文件名等于 `<sessionId>.jsonl`（修复如 `messages.jsonl` 类插件）；`loadAgy` 改读 `annotations/<id>.pbtxt` 作为原生标题；`loadClaude` 改为 `ai-title` 优先于首条用户消息；插件热重载或修改配置时同步重建 Herdr `runningSessionLookup` 并刷新预览可用性；`querySessionsByExactTitle` 对齐可见性查询条件。

### [2.52.1]

#### 新增

- **Webview 本地 PTY 终端退出时同步自动关闭标签页**：通过 Agent Terminal（本地 PTY 模式）启动或恢复的 Agent TUI 在 `Ctrl+C`、`/exit` 等方式退出后会直接结束壳层并自动关闭标签页（普通本地终端在 `exit` / `Ctrl+D` 退出后同样自动关闭，不再残留 `[已断开: exit 0]`）。

### [2.52.0]

#### 新增

- **Herdr 终端会话结束时自动关闭对应标签页**：在底部面板 Webview、编辑器侧边 Webview 或原生 VS Code 终端中通过 Herdr 打开 Agent TUI 时，用户通过 `Ctrl+C`、`/exit` 等方式结束会话后，将同步自动关闭对应标签页（效果与 `Cmd+W` 一致，含后台/休眠标签）；daemon 断连或重启时仍保留 detached 状态等待重连。

#### 变更

- **重命名改为插件专用名称，外部 Agent 原始记录 100% 只读**：所有第三方 Agent（OMP / Pi / Prime / Codex / Claude / Antigravity / Grok / OpenCode / Cursor / Alma 及自定义插件）的重命名与后台自动重命名现在仅写入插件 Catalog 数据库的 `user_title`，不再修改外部 Agent 原始文件或数据库；原始名称始终保留在 `sessions.title` 中，Tooltip 与预览页会在已重命名时展示原始名称并支持一键恢复（或重命名弹窗留空恢复），搜索（含全文搜索 FTS）同时支持按插件名和原始名命中，MCP `update_session_metadata` 亦支持传空字符串 / `null` 清除覆盖并回退到当前同步的 `sessions.title`（注：历史版本经旧原生改名器改写过的会话，恢复后将回到当时已写入原生记录的标题；插件自管的 ACP Chat 仍同步更新 `acp/sessions.jsonl`）。

#### 修复

- **保留损坏 OMP 会话头自动修复**：同步、预览与恢复前继续自动修复和规范化旧版本遗留的非 256 字节或截断的 OMP 会话头。

### [2.51.0]

#### 新增

- **ACP 对话支持作为 Agent Terminal Webview 标签页打开**：新增 `agentResume.acpChatLocation` 设置（默认 `webviewTab`，可切回独立面板 `editorPanel`）。ACP 对话会按 `terminalLocation` 打开到底部面板或编辑器侧边 Webview 中，按项目分组，并可与终端标签一起切换、新建与 `Cmd+W` 关闭；重复打开会激活已有标签，底部面板隐藏时保留连接与标签，编辑器面板关闭时释放会话。

### [2.50.0]

#### 新增

- **Agent Terminal 支持 `Cmd+←/→` 切换终端标签（macOS）**：在当前终端窗口按视觉顺序切换标签并首尾循环；仅一个标签时保持终端默认行为，输入框和搜索框内不拦截。

#### 修复

- **修复 `Cmd+Shift+F` 被终端搜索拦截的问题**：Agent Terminal 聚焦时 `Cmd+Shift+F` 现在交由 VS Code 全局搜索，`Cmd+F` 仍用于终端内查找。

### [2.49.0]

#### 新增

- **Agent Terminal 支持 `Cmd+T` / `Ctrl+T` 新建会话，`+` 按钮行为可配置**：新增设置 `agentResume.agentTerminalNewSession`，默认复用「编辑器新建会话提供商」启动默认 Agent（ACP 提供商打开 ACP 聊天面板，CLI 提供商沿用默认启动流程），也可切换为新建普通终端会话。

### [2.48.0]

#### 变更

- **恢复会话默认终端改为高性能 Webview**：`agentResume.resumeTerminal` 的默认值由 `vscode` 改为 `webview`（Herdr 的 `auto` 默认展示也会跟随为 Webview）；已显式保存过设置的用户不受影响，仍可在设置中切回原生终端或 Ghostty。

#### 新增

- **Agent Terminal（macOS）支持 `Cmd+W` 关闭当前会话**：终端聚焦时拦截系统关闭快捷键，改为关闭当前会话而非编辑器标签；首次触发会提示该快捷键行为，焦点移出终端后恢复默认 `Cmd+W`。
- **Agent Terminal 标签按项目分组并支持整组迁移**：终端标签按所属项目分组展示，未归属项目的标签归入「未分组」并排在最后；分组右键支持「打开文件夹并恢复」，标签右键可打开所属项目文件夹；「打开文件夹并恢复」只迁移当前项目分组的终端，并等待旧窗口关闭相关标签后再恢复新窗口中的终端。
- **「新功能」弹窗提示安装 Herdr 以保持 Agent 会话后台运行**：启用 Herdr 且未安装 `herdr-core` 或 Herdr Bridge 时，更新日志弹窗展示提醒与一键安装/了解更多按钮。

### [2.47.0]

#### 新增

- **MCP 报告工具**：新增 `list_reports`、`get_report` 与 `generate_report` 工具，可通过 MCP 列出现有日报/周报/月报、读取完整内容，并按面板中配置的 LLM 生成并保存指定周期的报告。

### [2.46.2]

#### 修复

- **修复扩展打包时丢失 `sponsor` 元数据的问题**：重新保留 Ko-fi 赞助入口，VS Code Marketplace 与 Open VSX 扩展页恢复显示 Sponsor。

### [2.46.1]

#### 变更

- **收藏项目不再显示子目录**：Favorites 区只列出显式收藏的项目并始终平铺，收藏父目录后不再扫描、监听或列出子目录；同时收藏父目录和子目录时，两者各占一行顶层条目。

### [2.46.0]

#### 新增

- **支持作者**：侧边栏工具栏在「设置」旁的分隔线后新增红色心形按钮（Sessions / GTD / Notes 标签页均显示），设置页页脚与「新功能」提示底部新增「支持作者」入口，`Agent Resume: Support the Author` 命令打开支持面板，提供 Ko-fi 与微信赞赏码；README 与 GitHub FUNDING 配置同步加入 Ko-fi 链接。

### [2.45.0]

#### 新增

- **Agent Terminal 面板支持新建终端**：底部「Agent Terminal」标签栏新增「+」按钮（位于后端标识前），可在当前工作区目录打开新的本地终端标签；没有打开标签时工具栏仍然可见，可直接新建。

#### 变更

- **「从终端打开」始终在底部面板打开**：项目右键与项目行悬浮按钮的「从终端打开」现在始终在底部 Panel 打开（原生终端与 Webview 终端一致），不再受 `agentResume.terminalLocation` 设置影响；恢复与新建会话的位置仍遵循该设置。

### [2.44.1]

#### 修复

- **Herdr 终端附着后无法滚动与调整宽度后输出错位**：修复 `hc` 帧连接在 `terminal.attach` / `events.subscribe` 响应与首帧数据同包到达时丢弃历史回放的问题，改为按频道缓冲并在监听器就绪后再投递与返还流控 credit；GPU Webview 终端在附着前先测量真实画布尺寸、切回焦点时同步当前行列尺寸，并在重连附着成功后清理旧回滚缓冲（`\x1b[3J`），避免重复与错位。

### [2.44.0]

#### 新增

- **ACP 会话支持预览**：ACP 会话行的悬浮操作与右键菜单提供「预览会话」，可在预览面板查看聊天内容。
- **键盘优先的快速会话切换与默认快捷键**：新增 `Agent Resume: Quick Switch Session`（`Cmd/Ctrl+Alt+R`），按最近使用列出会话并支持标题、项目、分支和 Agent 模糊搜索；回车默认恢复，`Alt+Enter` 预览，`Cmd/Ctrl+Enter` 选择恢复目标，`Alt/Option+左右方向键` 在全部会话与当前工作区之间切换。新增 `Resume Recent Session in Current Workspace`（`Cmd/Ctrl+Alt+Shift+R`）直接恢复当前工作区最近的会话；新建会话、搜索、发送选区和当前项目筛选也获得默认快捷键。

#### 变更

- **合并重复命令并精简命令面板**：新建 ACP/编辑器新建会话统一走 `New Session`，打开 ACP 会话统一走 `Resume Session`，删除两个仅用于跳转设置分区的命令；按具体 Agent 新建、排序等仅供菜单使用的命令不再出现在命令面板中。
- **菜单自定义设置合并并自动迁移**：`projectMenu.mainActions` / `itemOrder` 与 `sessionMenu.mainActions` / `itemOrder` 合并为 `projectMenu.actions` / `sessionMenu.actions`；旧值会在首次读取时按“主操作在前、其余按原顺序”迁移，保存后清除旧键。

### [2.43.1]

#### 变更

- **设置文本按 Herdr Core Bridge 风格整改**：设置页枚举标签由原始值（如 `pasteCommand`、`allowAll`）改为自明文案，多项说明补齐生效时机、默认值与取值范围；修正与实现不一致的表述（`catalog.stalePolicy` 的 purge 语义、后台自动重命名的时间窗、`handoff.maxBriefTokens` 默认值 2500→4000）；`uiLanguage` / `llm.outputLanguage` 枚举收敛为实际支持的 auto/en/zh-cn/ja；设置页页脚新增「在 VS Code 设置中打开」入口并注明设置保存位置；为通用、数据路径、会话筛选、恢复行为、终端分区补齐分区说明。

### [2.43.0]

#### 新增

- **向 Herdr Core Bridge 开放内置终端宿主**：扩展 API 新增 `windowHost`，提供 `canHostHerdrTerminal`、`openHerdrTerminalBuiltIn`、`focusHerdrTerminal`、`hasHerdrTerminal`、`getActiveHerdrTerminal`、`getOpenHerdrTerminals`、`prefillHerdrTerminal`、`restoreHerdrTerminals`、`closeHerdrTerminal` 以及窗口状态/输入事件，让内置 GPU Webview（编辑器/底部面板）与原生终端统一承接 Herdr Core Bridge 的终端打开、聚焦、预填与恢复。

#### 修复

- **内置终端窗口状态与预填**：按真实聚焦上报 Webview/原生 active 状态；原生预填在 PTY 未附着时排队，避免抢占焦点；底部面板尚未创建时保留 `preserveFocus`；同一终端不会在多个内置宿主间重复打开。

### [2.42.0]

#### 新增

- **GPU Webview 终端右键菜单与查找入口**：终端右键菜单提供复制、粘贴、查找；标签栏新增查找按钮（`Cmd/Ctrl+F` 同样可用），并支持本地化查找栏。终端应用开启鼠标上报时底部提示可用 `Shift` 拖拽选择文本、右键打开菜单，可关闭。

### [2.41.1]

#### 修复

- **GPU Webview 终端在同步输出期间调整尺寸或滚轮滚动时显示错乱/冻结**：构建期修补 `restty`，在 DEC 2026 同步输出进行中仍允许调整尺寸或滚动后的渲染立即重绘，并忽略零尺寸画布测量，避免隐藏时把网格与 PTY 压成 1×1；Herdr 附着完成后重新应用最新终端尺寸，防止附着期间尺寸变更丢失。

### [2.41.0]

#### 新增

- **高性能多标签 GPU Webview 终端（支持 Kitty 图像，Herdr 与非 Herdr 全打通）**：基于 `restty`（`libghostty-vt` WASM + WebGPU / WebGL2）内置多标签 GPU 终端，支持 Kitty Graphics 协议图片渲染（含本地文件传图实时重写与安全路径校验）、中文字体自动匹配与离线加载、编程连字、VS Code 主题实时同步、`Cmd/Ctrl+F` 终端搜索以及 `Cmd/Ctrl + = / - / 0` 快捷缩放。
- **Native 与高性能 Webview 共存可配**：`agentResume.resumeTerminal` 与 `agentResume.herdrResumeDisplay` 均新增 `webview` 选项（默认值保持不变）；支持一键「切到原生」与初始化失败自动回退原生终端。不使用 Herdr 时自动复用宿主内置 `node-pty`（POSIX 环境兜底轻量 `python3` PTY），零额外原生模块打包。
- **编辑区旁开与底部面板统一多标签体验**：`terminalLocation` 为 `editorBeside` 时在编辑器侧打开单个多标签 `Agent Terminal` 面板（支持重载恢复全部 Herdr 标签及原列/焦点）；设为 `panel` 时自动挂载到底部 `Agent Terminal` 视图面板，后台标签自动暂停 GPU 帧并在超限时休眠保活。
- **GPU Webview 终端专属配置分组**：设置页「终端」分区新增「高性能 GPU Webview 终端（restty）」卡片，支持配置字号（`0` 跟随 VS Code，采用 `em` 基准对齐原生尺寸）、字体族 / 本地字体路径、GPU 渲染后端（`auto` / `webgpu` / `webgl2`）、编程连字、字体微调（Hinting）以及最大回滚缓冲（MB），除缓冲外均支持即时热更新。

### [2.40.11]

#### 变更

- **设置项按依赖关系动态显隐**：设置页会根据当前选项隐藏暂不生效的配置——Herdr 专属选项仅在启用 Herdr 时显示，Ghostty 自动粘贴延迟仅在启动模式为 `pasteCommand` 时显示，后台自动重命名空闲时间仅在开启后台重命名时显示。
- **终端相关设置按功能分组**：「终端、Ghostty 与 Herdr」分区改为「终端与恢复」「Ghostty」「Herdr」三组卡片展示，相关配置集中在一起。

### [2.40.10]

#### 变更

- **`install:local` 改为安装到 VSCodium**：本地安装脚本固定使用 `--editors=codium --require-all`，找不到 `codium` CLI 时直接报错，并支持从 `/Applications/VSCodium.app` 兜底查找；Antigravity IDE 仍可用 `install:local-antigravity`。
- **恢复会话默认终端可选 Ghostty**：新增 `agentResume.resumeTerminal` 设置（默认 `vscode`，可选 `ghostty`）。点击会话、右键「恢复会话」、搜索/预览恢复按钮以及「打开文件夹并恢复」在进入终端路径时按该设置选择 VS Code 内置终端或 Ghostty；Claude/Codex 面板与 Herdr 自动恢复的优先级不变，「在 Ghostty 中打开」和「Resume with…」仍为显式选择。
- **Herdr 终端支持在 Ghostty 中附着**：`agentResume.herdrResumeDisplay` 新增 `ghostty` 选项（通过 `hc attach` 附着到 herdr-core 终端）；设为 `auto` 时若 `resumeTerminal` 为 `ghostty` 也会走 Ghostty，覆盖 Herdr 恢复会话、默认 Herdr 新建会话和 Handoff 启动。
- **设置页终端分区合并与 Ghostty 默认启动模式**：「Herdr 与 Ghostty」从「高级」移到「通用」并并入「终端」分区，标题改为「终端、Ghostty 与 Herdr」；Ghostty 启动模式默认值改为 `executeCommand`；修复选中高级分区时「高级」分组展开后无法折叠的问题。

### [2.40.9]

#### 新增

- **插件自检与 Plugins 设置页**：设置面板新增「Plugins」分区，可查看内置与外部插件列表并运行自检（manifest、入口与内容哈希、hooks、数据目录、CLI / ACP 可执行文件、只读同步与对话预览，以及插件自定义检查），默认忽略未启用的外部插件；命令面板同时提供 `Agent Resume: Check Agent Plugins`，异常时可直接跳转到该设置页。

#### 变更

- **设置页分组与高级折叠**：设置左侧导航分为「通用 / 高级」两组，高级分组默认收起，仅保留常用设置；Herdr / Ghostty、ACP、MCP、Plugins、会话目录、数据路径、会话筛选与交接入口收进高级分组。通用分区内的技术性字段（如 LLM 上下文长度、自动重命名、Codex 面板恢复实现版本）收进默认折叠的「高级选项」；通过命令或深链打开高级分区时自动展开并选中。

### [2.40.8]

#### 新增

- **更新后展示更新内容**：扩展升级后会在侧边栏弹出更新内容，完整展示 `CHANGELOG.md` 的全部版本历史，支持 Markdown 渲染与滚动浏览；也可随时通过命令 `Agent Resume: Show What's New` 手动打开。与扩展重载提示同时触发时会跳过本次，避免打断重载。
- **收藏项目目录树**：收藏项目中的子项目会按目录层级嵌套显示；收藏的父目录还会扫描并监听直接子目录，没有会话的空子目录也会显示，隐藏目录与 `node_modules` 会被忽略。
- **按目录嵌套项目设置**：新增 `agentResume.nestProjectsByDirectory`（默认开启）。关闭后 Favorites、当前项目与项目列表全部平铺显示，并停止收藏目录扫描与监听。

### [2.40.7]

#### 变更

- **工作报告包含已归档会话**：报告的日历日期标记、周期会话列表与 LLM 报告生成现在都会纳入已归档会话及归档项目下的会话；列表中会为已归档项显示「已归档」徽标（支持搜索过滤），并支持直接点击打开预览。

#### 修复

- **ACP 对话 Markdown 段落与列表间距过大**：修复 `.turn-card .text`（`white-space: pre-wrap`）选择器优先级高于 `.markdown-body`（`white-space: normal`），导致 HTML 块级标签间的源码换行符被渲染成额外空行的问题。

### [2.40.6]

#### 新增

- **项目右键「从终端打开」**：在项目上右键选择「从终端打开」，直接在该项目目录启动 VS Code 集成终端，位置遵循「终端打开位置」设置；也可在「自定义项目菜单」中调整位置或收进「显示更多」。
- **「项目」按名称筛选**：项目分组标题右侧新增漏斗按钮，打开后可按名称或路径实时模糊筛选。匹配在分页之前对全部活跃项目执行（收藏项目也包含在内）；无结果提示、× / Esc 清空，以及超过 200 条时的截断提示均已处理。

#### 变更

- **项目菜单设置分组**：项目菜单配置拆成「新建 Agent」和「其他操作」两组，组内拖动排序。「新建 Agent」的勾选控制是否出现在项目行悬浮按钮；「其他操作」同时控制主菜单与悬浮按钮。
- **「当前打开项目」默认置顶**：侧栏分组默认顺序改为「当前打开项目 → 最近会话 → 收藏 → 项目 → 归档」。未手动调整过分组顺序的用户升级后即生效；悬停分组标题仍可用 ↑ / ↓ 自定义顺序并记住。

#### 修复

- **「终端打开位置」设置对 Herdr 恢复生效**：`agentResume.terminalLocation`（`panel` / `editorBeside`）此前只决定 VS Code 原生终端与内置 Herdr PTY 的位置；走 Herdr Core Bridge（`herdrResumeDisplay` 为 `auto`）恢复或新建会话时，位置被桥接层吞掉，终端总开在编辑器侧。现在恢复与新建会话把位置透传给桥接扩展（需桥接支持位置能力；不支持的旧版桥接在请求 `panel` 时自动回退内置 Herdr PTY，在编辑器旁仍走旧桥接），桥接内部打开的终端也可用 `herdrBridge.terminalLocation` 单独设置。Webview 面板无法放进底部面板区，桥接层在请求 `panel` 时改用原生终端在底部面板打开。

### [2.40.5]

#### 修复

- **二级菜单不再压住一级菜单**：侧边栏较窄时，弹出的二级菜单（如「更多」「新建会话」）原先会盖在一级菜单上。现在优先展开到一级菜单左侧；两侧都放不下时把二级菜单收窄到可用宽度（文字自动省略），一级菜单保持原位。

### [2.40.4]

#### 新增

- **把选区投递到会话**：编辑器右键 `Agent Resume: Send Selection to Session...` 与终端右键 `Agent Resume: Send Terminal Selection to Session...`，优先选择当前项目中的 ACP 面板、VS Code 终端或 Herdr 终端。终端选区通过 VS Code 原生复制/粘贴命令读取和写入，多行文本按括号粘贴插入，不会逐行执行，也不会自动回车。
- **把笔记引用发送到会话**：笔记右键「发送笔记 (@path) 到会话」不再只投递到 Herdr 活动终端，而是优先选择笔记所在项目的 ACP 面板、VS Code 终端或 Herdr 终端；多个候选时弹出选择列表，并按项目记住上次选择。文本只插入、不回车，项目外的笔记使用绝对路径。
- **带选区新建智能体**：编辑器与终端菜单新增 `Agent Resume: New Agent with Selection...`；ACP 会话直接写入草稿，VS Code 终端等待启动后插入，Herdr 启动的 CLI 通过 herdr-bridge `prefillTerminal` 预填。

#### 修复

- **Herdr 新建智能体的选区投递**：启动后等待 1.2 秒再写入新终端，避免文本落到旧 shell；预填不可用时回退剪贴板并提示。

### [2.40.3]

#### 修复

- **恢复「Claude Code 恢复方式」与「Codex 恢复方式」**：重新提供 `agentResume.claudeResumeMode`（`panel` 默认 / `terminal`）与 `agentResume.codexResumeMode`（`terminal` 默认 / `panel` / `app`），点击会话、搜索、管理器与「打开文件夹并恢复」重新按设置选择 Claude Code 扩展面板、Codex IDE 面板、Codex App 或终端；终端仍由 `agentResume.terminalLocation` 决定位置。
- **Codex `panel` 模式不再触发 `codex://` 深链**：面板恢复只通过 `vscode://openai.chatgpt/local/{threadId}` 交给 Codex 扩展（首次会弹出一次 URI 授权确认）；`codex://threads/{id}` 与 `openai-codex://route/...` 属于桌面 App，未安装 Codex App 时不再弹出“没有对应的应用”。

### [2.40.2]

#### 变更

- **恢复会话统一在终端打开**：移除「Claude Code 恢复方式」`agentResume.claudeResumeMode` 与「Codex 恢复方式」`agentResume.codexResumeMode`。任何 agent 的会话恢复都直接打开终端，不再按 agent 选择 ACP 面板或应用；终端打开位置统一由「终端打开位置」`agentResume.terminalLocation`（默认 `editorBeside`，可选 `panel`）决定。
- 在 ACP 面板中打开 Claude Code / Codex 会话的独立命令保持不变。

### [2.40.1]

#### 变更

- **`install:local` 改为只安装 VS Code**：本地安装脚本固定使用 `--editors=code --require-all`，找不到 `code` CLI 时直接报错；移除冗余的 `install:local-vscode`。Antigravity IDE 仍可用 `install:local-antigravity`。

#### 修复

- **恢复 Herdr Core Bridge 配套扩展集成**：还原 `2.40.0` 中误删的 `Herdr Core Bridge` 配套扩展探测、桥接 API 同步、推荐提示以及 `herdrResumeDisplay` 的 `auto` 选项（旧版侧边栏 TreeView 仍保持移除）。

### [2.40.0]

#### 移除与精简

- **移除旧版 VS Code 侧边栏 TreeView 视图**：移除旧版 `Sessions`、`ACP Chats`、`GTD`、`Notes` 四个原生 TreeView、`sidebarViewMode` 设置以及仅用于 TreeView 的右键菜单声明，仅保留统一的 `Agent Resume` Webview 面板。
- **移除 Herdr Bridge 配套扩展集成**：移除 `Herdr Core Bridge` 配套扩展探测、推荐提示与 API 桥接逻辑；保留本地 `herdr-core`（`hc`）、`Herdr.app` 与内置 VS Code PTY 支持，`herdrResumeDisplay` 默认值调整为 `vscode`。

### [2.39.1]

#### 修复

- **帮助浮层文案**：明确说明任意已注册本地 MCP 服务的 Agent 均可管理对应区域，不限定特定客户端。

### [2.39.0]

#### 新增

- **分区帮助浮层**：会话的 Recent/Favorites/Projects/Archived、笔记的 Library/Projects/Sessions/Archived，以及 GTD 工具栏均新增 `?` 图标；悬停显示该分区的 MCP 用法，例如用 `list_projects` / `list_sessions` / `update_project` 整理项目与会话、用 `list_notes` / `create_note` / `move_note` 管理笔记、用 `set_*_gtd_status` 流转 GTD 状态。

### [2.38.0]

#### 新增

- **ACP Chat 完整 Markdown、表格/CSV Artifact、KaTeX 公式与代码高亮**：在 ACP 对话与 Artifact 中支持完整 GFM 与常用 HTML 扩展（标题 `h1`–`h6`、表格列对齐、任务列表、删除线、`<kbd>`、`<mark>`、`<details>`/`<summary>`、`<dl>`、图片等）、KaTeX 行内/块级数学公式与 Highlight.js 代码语法高亮；新增 `markdown`/`md` 文档 Artifact（支持卡片预览、右侧抽屉展开、Preview/Source 切换、导出 `.md` 及内部嵌套渲染 Mermaid/SVG/Chart/CSV）、`csv`/`tsv` 表格 Artifact，以及正文 Markdown 表格一键展开到右侧抽屉并导出 CSV/Markdown。

### [2.37.0]

#### 新增

- **恢复报告查看器并支持扩展内 AI 生成报告**：在侧边栏恢复报告查看器（`agentResume.openReport`），支持按日/周/月历视图查看历史报告与对应会话列表，并在扩展内直接调用已配置的 LLM 生成工作报告。
- **ACP Chat 内联与抽屉式图表/图形渲染**：支持在 ACP 对话中直接渲染 Mermaid 流程图、SVG 与 Chart.js 图表，并提供展开抽屉查看与交互缩放能力。

#### 修复与改进

- **报告查看器查询与列表载荷优化**：修复 `listSessionsInRange` 引用不存在的 `sessions.created_at_ms` 列导致的面板加载报错；修正旧版桌面端报告库路径（`.desktop/desktop.db`）；过滤已归档会话与隐藏项目；锁定生成触发时的目标周期并保留 LLM 错误提示；使用 UTC 日历日期计算 ISO 周标签；精简日历标记与会话列表查询载荷，并通过 `content-visibility: auto` 优化长列表渲染。

### [2.36.0]

#### 新增

- **统一所有 Agent 的子代理（Subagent）可见性配置**：新增 `showSubagentOmp`、`showSubagentPi`、`showSubagentPrime`、`showSubagentClaude`、`showSubagentOpenCode` 设置项，所有 Agent 的子代理会话均默认隐藏（`false`）；当开关关闭时，即使 `stalePolicy` 为 `off`，同步也会自动清理目录中已存在的子代理记录。

#### 修复与改进

- **后台自动重命名**：不再因不可靠的 `message_count` 漏掉候选会话，并新增可配置的空闲等待时间设置。

### [2.35.1]

#### 改进

- **增强本地 MCP 笔记时间筛选与项目目录移动体验**：`list_notes` 新增 `createdSince`/`createdUntil`、`updatedSince`/`updatedUntil` 时间过滤与 `sortBy`（`createdAt` / `updatedAt`）排序，所有笔记返回补充可读的 `createdAtIso`/`updatedAtIso`；`move_note`、`create_note`、`create_note_directory`、`import_notes` 与 `list_notes` 支持直接传 `projectId` 自动解析本地路径，且 `move_note` 目标项目或嵌套子目录不存在时自动初始化并创建。

#### 修复

- **修复后台自动重命名漏掉大部分会话**：候选查询不再依赖目录中的 `message_count`（Codex、Claude Code、Antigravity 等为 NULL，OMP 单轮对话计为 1），改为直接按转录正文判断消息数；消息不足的会话不再被永久跳过，后续增长仍可重命名。

#### 新增

- **失活后自动重命名**：新增 `agentResume.llm.autoRenameIdleMinutes`（默认 10 分钟），会话失活达到该时长后才在后台自动重命名；到期自动同步目录并触发重命名，仅处理失活 24 小时以内的会话。

### [2.35.0]

#### 新增

- **本地 MCP 新增 9 个非破坏性写入、更新与导入工具**：在保持不暴露物理删除、不修改原生 Agent 转录文件的安全边界下，新增 `create_note`、`create_task`、`update_note`（支持 `replace`/`append`/`patch`、任务 `task-knowledge` 区域追加及 `expectedUpdatedAtMs` 乐观并发校验）、`move_note`、`set_note_parent`、`import_notes`、`rename_note_directory`、`update_session_metadata` 与 `update_project`；所有写入复用 `@agent-resume/core` 并在落盘后实时同步搜索索引。

### [2.34.2]

#### 修复

- **修复从侧边栏状态栏打开已完成 ACP 对话提示「未找到 ACP 聊天会话」**：将 `AcpSessionHost` 的 `hc` 终端所有权改为仅在 `arp-acp` CLI 中显式启用，并在启动子 adapter 时剥离 `HC_TERMINAL_ID`，防止子进程或外部工具覆写宿主终端标签；同时扩展状态服务与 socket 发现优先从启动参数 `argv` 恢复权威的 `chatId`、`provider`、`socketPath` 与 `cwd`。
- **统一所有 ACP 对话默认使用 ACP View 打开并全量去重**：将原生会话去重从仅限 `codex` 泛化至所有 ACP provider（`omp`、`claude`、`pi`、`prime`、`opencode`、`grok`、`agy`、`codex`），在同步时自动清除对应的重复原生 CLI 会话记录；在 Herdr 终端匹配器中隔离 `arp-acp` 托管终端，并在侧边栏、会话管理器、会话搜索与预览面板等入口统一将 ACP 对话（含按原生 `acpSessionId` 回查）路由至 ACP View 打开。

### [2.34.1]

#### 改进与修复

- **统一 ACP 会话引擎与能力协商底座**：将非 Herdr 直连模式收敛至进程内 `AcpSessionHost`，与 Herdr 托管模式共用同一套事件、快照与终端执行管线，移除冗余双份状态机与旧 VS Code 终端桩实现；新增轻量 `providerHooks`，补全 `initialize` 能力声明（`boolean` 配置项、`plan` 等）并向前端下发标准化 `capabilities` 摘要。
- **ACP 协议细节与稳定性修复**：修复旧 `models` 切换错误回退到 `setMode` 的问题（改为回退 `session/set_model` 并保留原始错误）；修复 `session/load` 回放时机竞态并移除 3 秒阻塞等待；修复取消后迟到 `tool_call_update` 串入下一轮对话的问题；修复进程内模式丢弃工作区回退 `cwd` 与终端子进程在 `reconnect`/`dispose` 时泄漏的问题；支持 `plan_removed` 墓碑落盘持久化与 TUI 同步提示。

### [2.34.0]

#### 新增与改进

- **本地 `herdr-core`（`hc`）守护进程自动拉起与安装引导**：新增 `hcDaemon` 探测与跨平台可执行文件查找（支持 `HC_BIN`、`PATH` 与 `~/.local/bin` 等常见路径），在启用 `agentResume.herdrAutoStartDaemon`（默认开启）或执行新建/恢复/交接/ACP 宿主启动时自动尝试拉起本地 `hc` 守护进程；新增 `agentResume.startHerdrDaemon`（启动守护进程）与 `agentResume.installHerdrCore`（终端一键安装引导）命令及未安装/离线交互提示。
- **Herdr Core Bridge 伴随扩展推荐**：在用户实际通过 Herdr 启动或恢复会话后，提供一次性轻量的 `Herdr Core Bridge`（`lucacicii.herdr-core-bridge`）安装推荐并支持自动重连桥接。
- **商店元数据更新**：更新扩展描述与关键词，明确涵盖 `Herdr`、`Herdr Core` 与 `Herdr Core Bridge` 的实时 Agent 终端联动能力。

### [2.33.1]

#### 修复

- **加固首次安装与重装时的侧边栏 Webview 握手与恢复**：在 `SidebarWebviewProvider.resolveWebviewView` 赋值 HTML 前优先注册消息与生命周期监听，并在收到 `ready` 时重置静态载荷状态以确保完整下发 `uiStrings`/`menuConfig`；新增服务端看门狗自动重试加载与重载窗口提示，以及前端 `ready` 退避重试、初始 `Loading…` 占位与超时后的 `Retry` / `Reload Window` 恢复操作，消除首次安装后偶现的侧边栏空白问题。

### [2.33.0]

#### 性能优化与构建瘦身

- **Core / SQLite / 搜索全链路提速**：`sqlite.ts` 与 `search/db.ts` 复用同进程持久化 SQLite 连接与只读预编译语句缓存（带 inode/WAL 校验与跨进程 checkpoint 保护）；同步与对账（`sessionSync`、`projects`、`acpCatalog`、`notes/reconcile`）全面改用单事务批量写入；搜索索引新增 `idx_search_docs_sig` 覆盖索引并优化 FTS5 `CROSS JOIN` 执行计划；新增增量 JSONL 分块提取缓存（仅解析追加片段），热同步提速最高达 **75x+**。
- **Extension Host 异步化与增量更新**：将 `HerdrSessionTracker` / `runningSession` 的目录和 TTY 扫描异步并行化；对 `SessionStatusService`、`projectFilter`、`matcher`、`detectMcpClients` 与 `notesTree` 新增防抖或 TTL 记忆化缓存；`applySessionMenuContext` / `applyProjectMenuContext` 改为差量 `setContext`（Webview-only 模式跳过 0 IPC）；Sidebar 新增标签页按需构建、`statusPatch` 局部状态补丁与文件监听器/配置变更合并防抖。
- **Webview 渲染与流式传输优化**：`sidebarPanel.js` 实现基于 `data-key` + `data-sig` 的 DOM 节点就地复用与 `statusPatch` 局部更新；`acpChat.js` 改用同帧合并 `deltaText` 增量传输、700ms 节流 Markdown 解析与近 80 条窗口化历史懒加载；`sessionSearch.js` 引入单调 `requestId` 防止乱序渲染并复用结果卡片；`previewMarkdown.js` 基于 CSS Custom Highlight API 实现零 DOM 改动的预览页内查找与缓存切换。
- **esbuild 单包打包与 Manifest / VSIX 瘦身**：扩展主入口通过 `esbuild` 打包为单一 `out/extension.js` 并内联工作区依赖与 `zod`/`@agentclientprotocol/sdk`；清理 7 个废弃语种的残留菜单贡献（`package.json` 体积显著压缩）并移除 VSIX 中冗余包，打包产物体积降至 **2.44 MB（91 个文件）**。
- **MCP 服务背景预热**：`packages/mcp` 暖缓存命中 TTL 过期时改为后台异步刷新并立即返回当前索引，同时保障显式 `refresh: true` 与索引缺失场景同步等待重建。

### [2.32.1]

#### 改进

- **Grok Build / Grok Build Desktop (Cursor) 路径与品牌适配**：`defaultCursorIdeUserDataHome` 优先自动探测 `GrokBuild/User` 目录并在缺失时平滑回退至旧 `Cursor/User`；`grokHome` 与 Grok Build MCP 配置默认支持 `GROK_HOME` 环境变量；删除扩展内两处重复目录探测逻辑并统一收口至 `@agent-resume/core`。
- **展示名称与终端匹配统一**：将遗漏的 `Grok` 展示名统一为 `Grok Build`、`Cursor IDE` 更新为 `Grok Build Desktop (Cursor)`（保持内部 provider ID 与历史数据完全不变），并补齐 `grok` / `grokbuild` / `grok-build` 的 Herdr 终端匹配测试。

### [2.32.0]

#### 新增与改进

- **Herdr 终端托管 ACP Chat（`@agent-resume/acp-host`）**：新增无 VS Code 依赖的独立 ACP 会话宿主包与可执行文件 `arp-acp.cjs`，将 ACP 对话作为常驻进程运行在 `herdr-core`（`hc`）终端中并自动归入项目对应的 Herdr Space。关闭 VS Code 聊天面板后会话仍在后台持续运行，且可通过 OSC 7501 状态（`working` / `blocked` / `done` / `error`）在 `Herdr.app`、`herdr-bridge` 与 `hc` 中原生展示与提醒。
- **双通道 Unix Socket 附着与权限互斥审批**：VS Code `AcpChatPanel` 自动发现并附着已存活的 `arp-acp` Socket，实现终端 TUI 与富文本 Webview 实时同步消息流、配置切换及先到先得的权限审批；并新增独立开关 `agentResume.acp.herdrHost`（`auto` / `off`）以便按需切换。
- **单一 ACP 引擎收口与后台状态聚合**：扩展端 ACP 连接与配置归一化逻辑全面收口至 `@agent-resume/acp-host`；`SessionStatusService` 自动聚合后台 Herdr 托管 ACP 会话的实时状态，点击状态栏/活跃列表可直接重新打开并附着到活会话。

### [2.31.5]

#### 新增与改进

- **统一运行时状态监控与状态栏聚合**：新增 `SessionStatusService`、`AcpStatusTracker` 与 `StatusBarMonitor`，整合 Herdr 终端与 ACP Chat 的实时运行状态（`needs_input` / `error` / `working` / `done` / `idle`）及未读完成提示，并在状态栏、侧边栏、Sessions 树、ACP Chat 树与聊天面板中一致呈现。

### [2.31.4]

#### 文档

- **补充 Herdr Core Bridge 联动说明**：在仓库与扩展中英文 `README.md` 及 `docs/panel/resume-and-targets.md` 中完善与 `Herdr Core Bridge` 的互补分工、动态会话标题同步、终端右键快捷操作（预览 / 笔记 / GTD）、手动关联解绑与定位以及恢复目标说明。

### [2.31.3]

#### 改进

- **市场元数据与文档 SEO 优化**：优化扩展 `description`、30 项高相关性 `keywords`、`qna` 与深色 `galleryBanner`，并在中英文 README 补齐 Marketplace / Open VSX 徽章、安装入口及常见 FAQ。

### [2.31.2]

#### 改进

- **移除 `maxItems` 条数上限，全量索引本地会话**：移除 `maxItems`、`catalog.syncMaxItems` 与 `catalog.sidebarMode` 截断配置及查询上限，全量同步所有本地历史会话并按分页加载展示。
- **基于 `source_sig` 的增量会话同步**：在 `catalog.db` `sessions` 表新增 `source_sig` 签名列，通过文件元数据签名与并发 I/O 跳过未变化会话的读取与写库，仅对变更记录增量落库（Cursor CLI 改为先枚举路径再按需读取元数据）。
- **ACP Chat 流式输出与工具调用增量更新**：流式输出思考过程与正文时仅追加新增后缀而非重置整块 DOM；正文/思考分片跳过发送不变的 `toolCalls`，工具调用条目按值签名就地局部更新，避免整组重建。

### [2.31.1]

#### 改进

- **收紧子序列模糊匹配，消除长文与 URL 散字母误召回**：Pass 3 模糊子序列匹配不再扫描长篇 `summary`，改为逐个匹配短标识字段（标题、文件名、分支名、项目目录名）并增加跨度与连续/词边界密度校验；`queries[]` 多同义词检索在已有精准命中时不再注入噪声模糊结果。
- **MCP `search_agent_resume` 默认 `merged` 混排与 8KB 体积硬预算**：默认返回按相关度统一混排的 `merged` Top-K 列表（默认 `limit=8`），移除 `snippet`/`summary`/`snippets` 重复冗余，并通过自适应裁剪将单次响应稳定控制在 **7.8KB** 以内，避免客户端触发落盘截断。
- **MCP `get_session` 与 `list_projects` 体积瘦身**：`get_session` 默认仅返回格式化后的 `transcript` 与 `transcriptMeta`（默认 `maxChars=5500`，按需传 `includeTurns: true` 获取结构化数组）；`list_projects` 新增 `search` 关键词过滤与 `limit`（默认 `50`）。
- **强化 MCP 工具意图触发描述**：优化 `search_agent_resume` 与 `get_session` 的 `description`，显式引导客户端 Agent 在回忆跨工具历史任务、项目归属与进度结论时优先检索会话与笔记。

### [2.31.0]

#### 新增

- **搜索引擎 v2（BM25 + 中文 2-gram + 多词 RRF 融合）**：`search_index.db` 升级至 Schema v2（版本变更自动重建），引入 FTS5 原生 `bm25()` 字段加权排序、去重中文 2-gram 倒排虚表（2 字中文词直达毫秒级倒排索引，不再全表 `LIKE`）、多词 AND 优先自动降级 OR 召回，以及多同义词 `queries[]` RRF 融合与多段高密度 `snippets` 抽取。
- **搜索结果附带结尾结论与可读时间**：建索引时统一解析对话轮次，自动提取每条会话最后一条 `assistant` 回复精简结论（`lastAssistantSnippet`）、总轮次（`turnCount`）及 `updatedAtIso`，便于快速判断任务完成状态与时间线索。
- **MCP `search_agent_resume` 离线自动同步与增强筛选**：脱离 VS Code 时按 TTL 自动增量同步各 Agent 会话与索引（强制 `stalePolicy: "off"` 并在检测到 `catalog.db` 刚更新时避让），新增 `queries`、`providers`、`since`/`until`（支持 `24h`/`7d`/ISO）、`archiveScope`、`mode: "merged"` 跨类型混排、`snippetChars`/`maxSnippets`、`refresh` 参数，支持项目别名/worktree 联动解析，并切换为紧凑 JSON 节省 Token。
- **MCP `get_session` 结构化轮次切片读取**：默认保持 `view: "head"`，新增 `tail`（直达收尾结论不截断最后回复）、`around` + `aroundQuery`（按关键词定位前后轮次）与 `range`（`fromTurn`～`toTurn`）模式，输出带 `[Turn #N | ISO时间 | role]` 的结构化对话与 `transcriptMeta`。

#### 改进与修复

- **复用 SQLite 只读连接与参数化查询**：为 `search_index.db` 增加带 `inode` 校验和空闲自动释放的只读连接池，并将查询 SQL 全部改为参数化绑定。
- **修复 `gtdStatus: "any-tagged"` 与 AGY 会话读取 Bug**：修复 `search_agent_resume` 传入 `any-tagged` 时返回 0 条的过滤错误；修复 `get_session` 读取 `agy` 会话时因 `transcript_refs` 指向 `history.jsonl` 而跳过 `brain/.../transcript_full.jsonl` 导致丢失 assistant 回复与时间戳的问题。

### [2.30.0]

#### 新增

- **ACP 对话支持 GTD 状态与 AI 自动重命名**：ACP 对话（`provider === "chat"`）现已支持在悬停按钮与右键菜单中设置 GTD 状态及手动/后台 AI 自动重命名，并支持从 GTD 视图直接点击打开对应 ACP Chat 面板。

#### 改进

- **后台自动重命名时间窗口调整为 10 分钟**：`agentResume.llm.autoRenameBackground` 后台扫描范围由最近 24 小时调整为最近 10 分钟，并同步更新中/英/日文设置说明文案。

### [2.29.0]

#### 新增

- **GTD Tab 统一展示已打标笔记与会话**：GTD 侧边栏（Webview 与原生 Tree 视图）现已同时聚合显示未归档的 GTD 笔记与 CLI 会话，按更新时间倒序混排并支持「仅当前项目」过滤，且支持直接在 GTD 视图打开或右键管理笔记。
- **`@完成` 一键清除 GTD 状态**：在 `@完成`（`done`）分组行悬停操作与右键菜单新增「清除 `@完成` GTD 状态」，带二次确认弹窗（不删除会话或笔记本身），一键清理当前范围下所有 `@完成` 会话与笔记。
- **本地 MCP GTD 读写工具**：新增 `set_session_gtd_status`、`clear_session_gtd_status`、`set_note_gtd_status`、`clear_note_gtd_status` 4 个工具，支持单条/批量设置与清除 GTD 状态（含按 `status` 如 `done` 批量清理），并自动同步 `search_index.db`。

#### 改进

- **GTD 状态全语言翻译补全**：为简体中文（`@收集箱` / `@下一步` / `@等待中` / `@以后再说` / `@参考资料` / `@完成`）与日文（`@インボックス` / `@次の行動` / `@待機中` / `@いつかやる` / `@参考資料` / `@完了`）补全全部 GTD 状态标签翻译。

### [2.28.0]

#### 改进

- **「会话」Tab 一站式整合 ACP 与 CLI 对话**：将统一侧边栏收口为 **`会话 | GTD | 笔记`** 3 个 Tab，在「会话」Tab 内新增 **`全部 / CLI / ACP`** 快速筛选胶囊（自动记忆上次筛选并平滑迁移旧 `ACP 对话` Tab 状态），无需切换 Tab 即可筛选查看、创建或管理 ACP 对话。
- **当前工作区置顶与父子目录嵌套**：在「收藏项目」上方直接置顶当前打开的工作区项目（附 **`当前`** 徽标），按路径包含关系自动嵌套展示子仓库，并在 `ACP` / `CLI` 筛选下保留全部已知子目录（无该类会话时显示 `0`），方便就地直接新建首条对话。
- **项目行 hover 随筛选动态切换 & 精简工具栏**：移除工具栏冗余的全局新建按钮，统一由项目行 hover / 右键直接按筛选发起会话——`全部` 模式额外附带「新建 ACP 对话」入口，`CLI` 模式仅保留 CLI 创建项，`ACP` 模式将支持 ACP 的代理一键映射为对应 ACP 对话直达。
- **ACP 实时同步与右键菜单闭环**：新建、更新或重命名 ACP 对话时即时同步刷新「会话」列表；支持在「会话」Tab 内直接重命名 ACP 对话并隐藏仅限 CLI 的菜单项。

### [2.27.0]

#### 新增

- **笔记自定义嵌套子目录**：支持在 **笔记库 / 项目 / 会话** 视图下新建、重命名、删除自定义嵌套子目录，并支持跨目录移动笔记，按层级分类整理 Markdown 笔记。
- **笔记与目录非破坏性归档**：支持对单篇笔记、项目/会话目录及自定义子目录执行归档与取消归档（不删除磁盘上的 Markdown 文件）；向已归档目录中新建或恢复笔记时会自动恢复该目录，同时保留原有已归档条目。
- **本地 MCP 笔记目录与归档工具**：新增 `list_note_directories`、`create_note_directory`、`archive_note`、`unarchive_note`、`archive_note_directory`、`unarchive_note_directory` 6 个工具，并为 `list_notes` 增加 `relDir` 与 `archiveScope` 筛选参数。

#### 改进

- **ACP 与 Notes 侧边栏一键全部折叠**：为 **ACP Chats** 与 **Notes** 视图工具栏补充「全部折叠」按钮，折叠所有展开的项目与自定义子目录分组。

### [2.26.2]

#### 文档

- **修正 Open VSX 商店名称与安装链接**：将仓库根 [README.md](../../README.md) 中的 Open VSX 扩展标识从错误的 `agent-resume-panel-v2` 修正为 `agent-resume-panel`（`wuzhengzhe.agent-resume-panel`），并补充 Open VSX 直达链接（VS Code Marketplace 仍为 `lucacicii.agent-resume-panel-v2`）。

### [2.26.1]

#### 改进

- **项目「打开文件夹」支持自定义菜单与行内悬停**：将 Project 的「打开文件夹」（`openFolder`）纳入「自定义项目菜单」（`projectMenu.mainActions` / `projectMenu.itemOrder`），默认选中且位于第一位，支持与其他项目操作一样拖动排序、配置到项目行上 hover 显示，或取消勾选后收纳进「显示更多」（已归档项目仍保留在右键菜单顶部）。

### [2.26.0]

#### 新增

- **会话管理器分页**：将会话管理器由滚动无限加载升级为标准分页视图，支持首页/上一页/页码/下一页/末页跳转、每页条数切换（`20 / 50 / 100 / 200`，默认 `50`）、跨页保留已勾选会话，以及在 Resync / 切换归档范围 / 归档操作后保留当前搜索词、筛选条件与页码。
- **ACP 对话文件链接导航**：支持在 ACP Chat 回复与工具调用记录中点击文件、行号、列号或行范围直接跳转到编辑器对应位置（工作区外路径在系统文件管理器中定位）。
- **本地 MCP 归档与恢复工具**：新增 `archive_session`、`unarchive_session`、`archive_project`、`unarchive_project` 4 个可逆归档工具，为 `list_sessions` 与 `list_projects` 增加 `archiveScope` 参数，并监听 `catalog.db` 外部归档变更以自动刷新面板。

#### 改进

- **「搜索会话」秒开优化**：打开「搜索会话」时不再在创建 Webview 前同步阻塞全量 `refresh`，改为立即弹出面板并并行预热首屏数据，后台异步执行 catalog 刷新与索引同步。

### [2.25.0]

#### 新增

- **会话与项目归档（Archived 分区）**：将「从面板移除」升级为可逆的归档机制，新增侧边栏 **已归档** 分区与项目/会话归档、取消归档操作（原生历史记录始终保留；同一目录下产生新会话时已归档项目会自动取消归档），并在 **Session Manager** 与 **Search** 中补充归档状态筛选与批量归档/恢复支持。

#### 改进

- **Webview 右键 Popover 菜单折叠收纳**：
  - **Session 右键菜单**：结合 `sessionMenu.mainActions` 与 `sessionMenu.itemOrder` 将未勾选项归入 **`显示更多 ▸`** 子菜单（已归档会话保留「取消归档会话」在一级菜单），并将 Herdr 与 ChatGPT / Codex IDE / Claude Code 面板等外部入口统一收拢至 **`外部打开与 Herdr ▸`** 子菜单。
  - **Project 右键菜单**：将 11 个新建会话动作统一折叠至 **`新建会话 ▸`** 子菜单，其余项目操作依据 `projectMenu.mainActions` 收纳进 **`显示更多 ▸`** 子菜单。
  - **子菜单高亮与视觉优化**：展开子菜单时高亮当前激活的父级菜单项并增强子菜单层叠阴影。

### [2.24.1]

#### 新增

- **本地 MCP 服务推广说明与使用引导**：
  - 在仓库根目录 [README.md](../../README.md)、商店 [apps/extension/README.md](README.md) 与 [MCP 使用文档](../../docs/panel/mcp.md) 中补充本地 stdio MCP（12 款客户端一键配置、零云端、关闭 VS Code 仍可用）亮点说明与典型提问示例，并补齐 Alma 客户端文档。
  - 在侧边栏底部新增可关闭的本地 MCP 引导横幅（仅在尚未注册任何 MCP 客户端且未关闭时展示），支持「一键配置」「了解详情（直达设置页本地 MCP 分栏）」与状态自动联动刷新。
  - 在「Agent Resume 设置 → 本地 MCP」新增「启用后你可以这样问 AI」场景卡片与一键复制示例提示词。

### [2.24.0]

#### 新增

- **统一侧边栏 Webview 面板（`agentResume.panel`）**：新增集成 **Sessions / ACP 对话 / GTD / 笔记 Notes** 四合一标签页的侧边栏 Webview 视图，默认启用并支持通过设置项 `agentResume.sidebarViewMode`（`webview` / `tree` / `both`）与旧版原生 TreeView 平滑切换或并存对比。
- **动态上下文菜单与即时悬停操作**：复用现有 `projectMenu.*` / `sessionMenu.*` 配置动态渲染行内悬停快捷按钮与 `⋯` / 右键浮层菜单（支持官方 Agent 图标、Handoff 与排序子菜单、即时 Tooltip 提示及分区上下移动），无需等待静态菜单模板重载，同时保留原生 `InputBox` / `QuickPick` / `Modal` 二次交互。

### [2.23.0]

#### 新增

- **Alma 会话与客户端集成**：支持只读同步 Alma 本地数据库（`chat_threads.db`）的会话记录与全文检索索引，并通过设置开关按需显示无痕对话（`showIncognitoAlma`）、子代理对话（`showSubagentAlma`）和临时工作区（`showTempWorkspaceAlma`）。
- **预览、导出与原生重命名**：支持 Alma 对话正文与 `reasoning` 思考过程预览、JSON Transcript 导出，以及优先通过 Alma API（`PUT /api/threads/:id` + `skipUpdatedAt: true`）或离线 SQLite 回退保持时间排序不变的原生重命名。
- **无 UI 模拟恢复、新建与 Handoff**：通过 Alma REST API（`POST /api/refs/open` 直跳 `alma://thread/<id>`、`/api/workspaces` + `POST /api/threads` 新建绑定项目工作区的对话、`/api/threads/:id/send` 投递 Handoff Brief）完成恢复、新建会话与双向 Handoff，同时支持在「本地 MCP」中一键向 `~/.config/alma/mcp.json` 注册 `agent-resume` MCP 服务并配备官方图标。

### [2.22.0]

#### 新增

- **内置本地 stdio MCP 服务（`@agent-resume/mcp`）**：将 `packages/mcp` 打包为零依赖单文件运行时并随扩展内置分发（`out/mcp-server.cjs`），提供 6 个本地只读查询工具（`search_agent_resume`、`list_notes`、`read_note`、`list_sessions`、`get_session`、`list_projects`），注册后释放至 `~/.agent-resume-panel/bin/agent-resume-mcp.cjs`，关闭 VS Code 后仍可独立使用并在扩展升级时自动同步。
- **全支持 Agent 一键配置与自主安装提示词**：在命令面板（`Agent Resume: Configure Local MCP Server…`）和「Agent Resume 设置 → 本地 MCP」中支持一键写入/注销 **Claude Code、Codex CLI、Antigravity、Cursor、OpenCode、Grok Build、Pi、Prime Agent、OMP、VS Code、Gemini CLI** 的本地 MCP 配置，并提供「复制 Agent 安装提示词」功能让任意 Agent 自主完成配置与校验。
- **MCP 服务说明与连通性检测**：设置页内置「本地 MCP」分区展示全部 6 个 MCP 工具说明与各客户端实时注册状态，支持一键执行真实的 stdio JSON-RPC `initialize` / `tools/list` 握手检测。

### [2.21.0]

#### 新增

- **Session / ACP / Notes 三列并行全文模糊搜索**：重构「搜索会话」面板为始终三列并行布局（Sessions | ACP 对话 | 笔记 Notes），各列独立计数、滚动与分页；在 `panelHome/search_index.db` 中基于 SQLite FTS5 `trigram` 索引增量抽取所有本地对话纯文本（覆盖 JSONL 会话、Antigravity `brain` 日志、OpenCode SQLite、ACP 对话与 Notes Markdown 正文），支持中英文子串、多词 `AND`、`<3` 字符短词回退、标题/元数据子序列模糊匹配以及正文命中片段高亮；搜索框右侧提供圆形索引刷新按钮。
- **项目快捷方式 + 关键字筛选下拉**：保留「全部项目」、收藏与最近项目快捷 Chips，同时新增支持关键字模糊过滤与键盘导航的项目下拉选择器。
- **预览页面关键字查找（`Ctrl+F` / `Cmd+F`）**：在独立预览页面与搜索预览弹窗头部新增查询图标按钮及 `Ctrl+F` / `Cmd+F` 快捷键，支持 Markdown 与 Raw 双模式下的即时高亮、命中计数与上下跳转。

#### 优化

- **点击搜索结果保留搜索面板并在新视图中打开**：点击 Session、ACP 或 Notes 搜索结果后不再关闭「搜索会话」面板；Notes 与会话/ACP 对话均在旁侧新分栏视图（`ViewColumn.Beside`）中打开。

### [2.20.0]

#### 新增

- **Herdr 终端关联、解绑与定位及扩展 API**：在会话菜单新增「关联 Herdr 终端」「取消关联 Herdr 终端」「在 Herdr 终端中显示」命令（支持 `en`/`zh-cn`/`ja`）；`AgentResumePanelApi` v1 新增 `linkSessionToTerminal` 与 `unlinkSessionFromTerminal` 供 `Herdr Core Bridge` 复用相同的安全校验与语义，`listSessions` 附带 `updatedAt` 并按最近时间倒序返回；解绑时写入 `alma.session.unlinked` 墓碑标记以防带恢复参数的终端被重新自动关联，重新关联或接管时自动清除并写入规范的三段式标签。

#### 修复

- **Herdr 实时会话解析与空闲状态徽标**：每次匹配重新读取终端 `tty` 记录，避免同一 PTY 执行 `/new` 后仍沿用旧会话标签；仅自动接管确实正在运行目标会话的实时终端，拒绝关联运行其他会话的终端；解绑时清除所有指向该会话的终端标签，并为 `idle` 状态实时终端显示区分未匹配会话的 `Herdr 空闲` 徽标。
- **重命名会话保留原有时间戳**：重命名写入任务/索引/摘要文件时保留原 `mtime` 与会话 `updatedAt`；`sessionSync` 计算最后活跃时间时忽略标题与 `session_info` 记录，并将文本缓存键同时绑定 `ctime` 与 `mtime`。
- **Handoff 摘要请求失败容错**：`chatCompletion` 自动重试瞬时传输错误并保留底层 `cause` 详情，支持 `llm.requestTimeoutMs`（5s–600s）；请求失败时回退为包含失败原因与更长原文尾部的确定性摘要并发出提示，不再直接中止 Handoff，同时补充空会话错误翻译。
- **ACP Chat 思考过程块自动滚动**：流式生成思考过程时自动滚动到最新内容。

### [2.19.1]

#### 修复

- **扩展商店 README 文档链接失效**：将 `apps/extension/README.md` 中的相对路径文档链接（如 Antigravity ACP 合规说明、扩展文档与更新日志）改为完整的 GitHub `blob/develop` 链接，避免经 `vsce package` 打包后在 VS Code Marketplace / Open VSX 详情页解析为 404，并同步更新 README 中的版本标注。

### [2.19.0]

#### 新增

- **后台自动重命名（带去重保护）**：支持通过 `agentResume.llm.autoRenameBackground` 在刷新后或 Herdr 会话变为空闲时，自动在后台为最近 24 小时内未重命名的会话生成标题，并对已处理会话进行去重。
- **Herdr 新建会话自动创建 Space**：在本地 `herdr-core` 运行时，`agentResume.herdrNewSessionMode` 为 `auto` 也会直接通过 Herdr 启动 New Session；若项目路径尚无匹配的 Herdr Space，则自动创建以目录名命名的 Space 并移入终端。

#### 修复

- **Herdr New Session 终端重名回退**：启动新建会话前对 live 终端名称自动去重（如 `pi-new-2`）并在名称冲突时回退无名创建，避免同一 Agent 启动第二个会话时回退到普通 VS Code 终端。

### [2.18.0]

#### 新增

- **「仅看当前项目」全局快速筛选（Toggle）**：在 Sessions、ACP Chats、GTD、Notes 四个侧边栏视图标题栏新增联动开关（`$(folder)` / `$(folder-active)`）及 `agentResume.toggleCurrentProjectFilter` 命令，按当前打开工作区路径（含子目录、符号链接与多根工作区）过滤会话、ACP 对话、GTD 分组计数及 Notes（含关联当前项目的 Library 任务笔记），并在视图副标题展示当前筛选范围。

### [2.17.0]

#### 新增

- **Antigravity (`agy`) ACP 支持**：新增 `agy` 作为 ACP Chat 代理（默认启动命令 `agy acp`），支持在 ACP 对话面板、设置项（`agentResume.acp.agents.agy.*`）、编辑器标题栏新建会话（`acp:agy`）与会话目录中使用，同时支持 en/zh-cn/ja 多语言。
- **Antigravity ACP 合规边界与文档说明**：保持纯薄客户端直连未修改的官方 `agy acp`，不触碰或代理 OAuth 凭证、不启用向 `agy` 的 ACP Handoff，并在 README 与 ACP Chat 文档中补充政策与合规说明。

### [2.16.0]

#### 新增

- **ACP 对话页面全面重构**：对齐主流编码助手交互体验，支持居中阅读列布局、明暗主题自适应 Agent 图标、可折叠思考过程块、结构化工具调用时间线（点击路径跳转源码）、原地更新的执行计划卡片、`/` 斜杠命令自动补全、代码块复制与消息复制、图片拖拽上传及点击放大灯箱、IME 组词保护与智能自动滚动。
- **多 Agent 统一配置控件**：归一化各 ACP Agent 的标准 `configOptions`（Model / Mode / 推理强度 / Boolean 开关）与旧版 `modes` / `models` 字段，支持按类别排序与切换，消除重复选项。
- **编辑器标题栏新建会话支持 ACP**：在设置 `agentResume.editorNewSessionProvider` 中新增 `acp`（每次选择代理）及 `acp:codex`、`acp:claude`、`acp:grok`、`acp:opencode`、`acp:pi`、`acp:prime`、`acp:omp` 直连选项。

#### 修复

- **Pi ACP 启动路径与失效工作目录容错**：显式解析并注入 `PI_ACP_PI_COMMAND`，在历史会话的 `projectPath` 已移动或删除时自动回退到匹配的工作区或主目录，避免 `pi-acp` 误报 `executable not found`。
- **Pi ACP 重复 Thinking 下拉框**：当响应已返回标准 `configOptions` 时不再从兼容字段 `modes` / `models` 额外合成下拉框。

### [2.15.1]

#### 优化

- **会话管理器与搜索会话页面美化**：统一卡片化布局与圆角胶囊筛选样式，接入官方 Agent SVG 图标（支持浅色/深色主题自动切换），优化列表层级、滚动条与窄屏适配。

#### 修复

- **搜索会话自动重命名后未刷新标题**：`titleUpdated` 消息附带会话标识，自动重命名成功后同步更新搜索列表与预览弹窗标题。

### [2.15.0]

#### 新增

- **Agent 官方图标**：为 Codex、Claude、Antigravity、Grok、OpenCode、Pi、Prime Agent、OMP 与 Cursor 接入官方 SVG 图标，并为单色图标提供浅色/深色主题双版本，覆盖会话树、GTD 树、ACP 对话树、ACP 面板标签页及 QuickPick 选择器。
- **会话预览 Markdown/原文切换**：支持在会话预览面板中切换渲染后的 Markdown 与原始文本视图，并优化预览排版布局。
- **Antigravity IDE 本地安装脚本**：新增 `pnpm run install:local-antigravity`，并让 `install:local` 自动识别 Antigravity IDE CLI。

### [2.14.2]

#### 修复

- **Reload 后 Herdr 终端无法在 TUI 中输入**：为内置 Herdr Pseudoterminal 启用 `isTransient: true` 防止 IDE 恢复只读幽灵终端；恢复阶段仅重新附着仍在运行的 `live` 终端；附着完成后主动上报焦点并补发连接前缓存的按键输入。

### [2.14.1]

#### 修复

- **右键项目新建会话无反应**：规范化传入 `herdr-core`（`hc`）的终端名称，避免中英文标题触发 `hc` 参数校验失败，并在 Herdr 启动异常时自动回退至内置终端。
- **OMP / Prime 中文与日文菜单命令缺失**：补齐 `zh-cn` 与 `ja` 语言下 `newOmpSession` 与 `newPrimeSession` 的命令清单定义。

### [2.14.0]

#### 新增

- **Herdr 集成与双向联动**：侧边栏实时展示 Herdr 会话运行状态徽标（`working` / `blocked` / `done` / `idle`），支持自动在 Herdr 中恢复会话、通过 Herdr 新建会话与 Handoff、自动同步 Space 名称，并与 **Herdr Core Bridge** 深度联动（会话标题与状态互通）。
- **LLM Assist 自动获取模型列表**：在设置面板支持手动点击拉取 OpenAI 兼容 `/models` 接口可用模型列表，并在打开 LLM 设置或修改 Base URL 时自动静默刷新模型候选。
- **Reload Window 窗口恢复**：为 Settings、Session Manager、Search Sessions、Session Preview 和 ACP Chat 面板注册 `WebviewPanelSerializer`，并在工作区状态中持久化已打开的内置 Herdr 终端，在 Reload Window 后自动恢复。

### [2.13.0]

#### 变更

- **聚焦 VS Code 扩展**：移除已退役的 Desktop 桌面端及相关代码、文档与核心依赖，`@agent-resume/core` 收敛为零第三方运行时依赖，显著减小扩展体积与维护复杂度。

#### 移除

- **只读 Reports 日历面板**：移除原依赖 Desktop 日报数据库的 `Reports (read-only)` 命令与面板。

### [2.12.0]

#### 新增

- **OMP Agent 支持**：同步 `~/.omp/agent/sessions/**/*.jsonl`（自动过滤带 `parentSession` 的子代理会话与解析首行 `title`），支持原生 `omp -r` 终端恢复、`omp acp` ACP 可视化对话、CLI 新建会话、Handoff 与备份。
- **全链路 SQL 按需分页加载**：侧边栏树视图（Recent Sessions、Projects 列表、每个 Project 内会话、GTD 状态分组、Notes 关联会话）、Search Sessions 面板与 Session Manager 面板全部改为 SQL 按需分页与聚合查询，不再一次性拉取全部会话，彻底消除大量会话时的卡顿。
### [2.11.2]

#### 修复

- **SQLite 并发锁冲突**：接入 core 统一的 SQLite 执行引擎，配置 `-cmd ".timeout 15000"`、标准输入管道、WAL 模式 (`PRAGMA journal_mode=WAL;`) 以及指数退避重试机制，彻底解决并发读写或打开搜索时报错 `Error: in prepare, database is locked (5)` 的问题。
- **启动自动同步**：优化插件激活流程中的 Schema 迁移，合并并发迁移任务与缓存已验证数据库路径；并在初始化链路上添加异常恢复机制，确保插件启动时会话自动同步至侧边栏。

### [2.11.1]

#### 变更

- **许可证**：项目改为 GNU Affero General Public License v3.0（`AGPL-3.0-only`）。
- **文档与反馈**：用户文档与 Issue 迁入主仓库 `docs/panel/`；扩展 `homepage` / `bugs` 指向 [lucacicii/agent-resume-panel](https://github.com/lucacicii/agent-resume-panel)。

### [2.11.0]

#### 新增

- **Prime Agent 集成完善**：MCP 工具（`session_search` / `session_list` / `session_read` / `session_read_transcript` / `session_set_gtd` / `session_resume` / `session_move` 及会话级笔记工具）的 `provider` 现接受 `prime`，可在 Claude Code 中检索、读取与迁移 Prime Agent 会话；`New Prime Agent Session` 命令现正确纳入命令面板。
- **MCP 项目整理与会话迁移**：新增 project tidy（项目整理）与 session move（会话迁移至目录）工具。
- **链路图工具收敛到 core/MCP**：`link_graph_trace` 等链路图工具在项目限定下可通过 MCP 调用。

#### 改进

- **ACP 命令解析**：GUI 启动的 VS Code（PATH 缺少 Homebrew / fnm / nvm 等常见位置）现在也能定位 `prime-agent` 等 ACP 命令；找不到命令时立即给出明确错误，不再等待 60 秒超时。
- **Claude 会话归属**：会话归属取会话起始目录，避免 `cd` 漂移到子目录后归属错乱。

#### 修复

- **Prime 会话识别**：修复 MCP provider 枚举遗漏 `prime`，导致 Claude Code 中无法检索 Prime Agent 会话的问题。
- **Handoff 文件引用**：手递文件路径含空格时不再因引号剥离生成损坏命令。

### [2.10.0]

#### 新增

- **笔记 GTD 状态**：Notes 右键菜单支持设置 / 清除笔记 GTD 状态，Notes 树直接显示状态标签；状态写入共享 catalog 的 `note_gtd` 表，不再依赖笔记正文中的 `:::gtd` 块。
- **共享笔记关联存储**：catalog 新增 `note_links` 表，为项目笔记父子关联提供一致存储与迁移基础。
- **Prime Agent 支持**：同步 `~/.prime/agent/sessions/*.jsonl`，支持原生 `prime-agent --resume` 恢复、`prime-agent --mode acp` ACP 聊天、CLI 新会话 / 自主模式、Handoff 与备份。

#### 改进

- **LLM 推理模型兼容性**：提高 Summarize、Auto Rename、Handoff 与连接测试的默认 token 预算；当推理模型因 `reasoning_content` 或 `finish_reason=length` 耗尽输出预算时，给出明确错误提示，而不是笼统的 empty response。
- **Handoff 默认摘要长度**：`handoff.maxBriefTokens` 默认值从 2500 提高到 4000。

#### 变更

- **Notes GTD 数据模型**：扩展与共享 core 统一使用 `note_gtd` 表管理笔记 GTD 状态。

### [2.9.0]

#### 新增

- **ACP 会话纳入 catalog 索引**：ACP 聊天会话现写入共享 catalog，可在 Sessions 与搜索中按元数据检索，并支持 transcript 预览、自动重命名与自动向量化（此前 ACP 会话被排除在这些流程之外）。
- **与 Agent Resume Desktop 共享 ACP 存储**：扩展通过共享 core 存储读写 ACP 会话，并监听 `panelHome/acp` 下的 `.jsonl` 变更，桌面端新建或更新会话后侧栏自动刷新；切换 `panelHome` 时自动重建监听。
- **LLM 连接测试**：设置页可校验模型配置与连接是否可用（共享 core 的 `testConnection`）。

#### 变更

- **Codex ACP 默认适配器**：切换为官方包 `@agentclientprotocol/codex-acp`（原 `@zed-industries/codex-acp`），可在 ACP 启动参数中覆盖。

#### 修复

- **ACP 会话识别**：ACP 仅由 `chat` provider 判定，避免 Codex 等 CLI 会话被误识别为 ACP。

### [2.8.1]

#### 修复

- **Marketplace 包缺少 Notes 视图**：`lucacicii.agent-resume-panel-v2` 的 `contributes.views` 未声明 `agentResume.notes`，VS Code 激活时报 *No view is registered with id: agentResume.notes*，且侧栏无 Notes。现与 Open VSX 包对齐（含 `onView:agentResume.notes`）。

### [2.8.0]

#### 新增

- **Reports 只读查看器**：命令 **Agent Resume: Reports (read-only)**，以及 Sessions 标题栏日历入口；三栏布局（日历 · 时段会话 · Digest Markdown）查看 Desktop 已生成的日/周/月报告。
- 可从时段会话列表打开已有 **Session Preview**；顶部说明生成 / 重生成 / 编辑 / 删除与定时向量化仅在 **Agent Resume Desktop** 完成。
- 无 `desktop.db` 或尚无 digests 时给出空状态提示，扩展端不会创建或写入报告库。

#### 文档

- README 补充 Reports 只读能力与 Desktop 维护边界说明。

### [2.7.0]

#### 新增

- **Cursor CLI**：同步 `~/.cursor` 中的会话、读取本地 transcript 预览，并通过 `cursor-agent --workspace <cwd> --resume <sessionId>` 在集成终端恢复；支持新建会话与右键复制恢复命令。
- **Cursor IDE**：索引本机 Composer 会话头信息与关联项目；点击会在 Cursor 中打开该项目。Cursor 未提供可用的会话命令恢复接口，因此不显示恢复命令菜单。
- **Cursor 标识**：Cursor CLI / IDE 会话在 Sessions 与 GTD 树使用 Cursor 图标。

### [2.6.13]

#### 新增

- **GTD Done 状态**：Sessions / GTD 右键菜单可标记完成；GTD 树新增默认折叠的完成分组。
- **搜索与管理筛选**：Search Sessions 与 Session Manager 可按 Done 筛选，并显示完成标签。

#### 变更

- Done 为人工完成归档；清除状态仍表示未分流，报告 AI 与 MCP 写入不会自动设置 Done。

### [2.6.12]

#### 变更

- **移除 Alma Provider 支持**：不再同步 / 预览 / 恢复 Alma 会话；设置中的 Alma 目录与过滤项已删除。
- **清理 catalog 中的 Alma 数据**：同步时硬删除 Alma `sessions` 及相关行，并删除仅含 Alma 会话的 projects；混合项目保留。
- 请与 **Agent Resume Desktop ≥ 0.2.3** 共用同一 `panelHome`（共享 core 已去掉 Alma 同步）。

### [2.6.11]

#### 修复

- **共享 catalog projects schema**：与 Desktop 0.2.2 对齐，读取 `project_id` / `portable_key` 模型；启动时自动迁移旧 `projects(project_path)` 表并 reconcile session 归属。
- **项目树分组**：按逻辑项目（`projectId` / portable key）合并节点，避免同一仓库因绝对路径差异拆成多项。
- **项目别名与收藏**：别名按 portable key 解析；收藏夹按逻辑项目去重匹配。

#### 变更

- **Max Sessions 默认改为 10000**（上限 50000），侧栏 Projects 聚合可覆盖更多历史 session。
- 使用含本版本的扩展时，请与 **Agent Resume Desktop ≥ 0.2.2** 共用同一 `panelHome`。旧扩展无法读取已迁移的 projects 表（会报 `no such column: project_path`），请升级并 **Reload Window**。

### [2.6.10]

#### 新增

- **Discord 社区**：README 文档与反馈区增加 [Discord 邀请链接](https://discord.gg/CG2esx7K7)。

### [2.6.9]

#### 修复

- **扩展详情页 README/Changelog**：VSIX 重新打包 `apps/extension/README.md` 与 `CHANGELOG.md`，已安装扩展的 **Details** / **Changelog** 标签恢复显示。
- **本地安装**：修复 `npm run install:local` 在 VS Code 任务中 `tsc: command not found`；新增 `scripts/run-tsc.mjs`，根目录安装流程先 `compile` 再打包。
- **VSIX 打包**：staging 目录隔离 workspace 安装，修复 `vsce` 依赖缺失与 secretlint 模块解析问题。

#### 变更

- **文档归属**：扩展 README / Changelog 迁至 `apps/extension/`；发版前仅更新该目录内文件。

### [2.6.8]

#### 改进

- **i18n 补全**：英文、简体中文、日文界面文案以中文为基准校对并补全。
- **自动重命名**：优化 LLM 自动 session 重命名提示词，避免模型回答 transcript 中的问题而非生成标题；新增后处理剥离 `Title:` 等前缀。

#### 变更

- **UI 语言精简**：**UI Language** 仅保留 English、简体中文、日本語；移除韩语、西班牙语、法语、德语、葡萄牙语、意大利语、俄语 locale。
- **扩展 locale 独立**：扩展语言包与 Agent Resume Desktop 分离，仅包含扩展 UI 键；清理无用 i18n 键并加强 `i18n:check` 校验。

### [2.6.7]

#### 修复

- **扩展无法激活**：修复 VSIX 未正确打包共享 `@agent-resume/core` workspace 依赖及残留开发期相对路径的问题。安装后的扩展现在可正常激活并注册全部命令，不再出现 `agentResume.refresh` 等命令 `not found`。
- **扩展运行时依赖隔离**：新增仅供 VS Code 扩展使用的轻量 Core 入口，避免加载 Desktop 专用的 MCP 依赖链。
- **Open VSX 构建**：依赖同步阶段不再执行 Desktop workspace 的 Electron lifecycle script，同时显式恢复所有 workspace 编译依赖，避免 `build:openvsx` 因 Electron postinstall 或缺少 `@types/node` 失败。

### [2.6.6]

#### 修复

- **同步误隐藏 session**：移除 `catalog.stalePolicy` 的 **hide** 选项（默认改为 **off**）；同步不再将本次未刷新的 session 批量标为隐藏。**Remove from Panel** 的手动隐藏不受影响。仍可选 **purge** 从 catalog 删除过期行；旧配置中的 `hide` 会按 **off** 处理。
- **重复打开恢复终端**：再次恢复同一会话时聚焦已有集成终端，不再重复新建标签。

#### 新增

- **文档与反馈**：**Agent Resume Settings** 页脚增加**用户文档**与 **Report Issue** 链接；扩展 `homepage` / `bugs` 指向独立文档仓库 [agent-resume-panel-doc](https://github.com/lucacicii/agent-resume-panel-doc)。

#### 变更

- **LLM 配置共享**：扩展 LLM Assist（Base URL、Model、API Key）与 `panelHome/settings.json` 对齐，便于与 Agent Resume Desktop 共用一份配置。
- **LLM 输出语言**：**LLM Assist → Output Language** 新增 **Auto**（跟随 **UI Language**），与 Desktop 一致。

#### 文档

- 主仓库 README 精简；完整用户说明见文档仓库。

### [2.6.5]

#### 变更

- **Codex 恢复方式**：右键 **在 ChatGPT 中恢复**、**Resume with… → ChatGPT** 与 **新建 ChatGPT 会话** 改为通过 `codex://threads/{id}` / `codex://threads/new?path=` 深链打开 ChatGPT 桌面应用，替代原先的终端 / app 启动方式。
- **Codex IDE 面板恢复**：实验性面板恢复优先尝试 ChatGPT 深链。
- **文案**：菜单与提示由「Codex App」统一为 **ChatGPT**（含 10 种 UI 语言）。

### [2.6.4]

#### 变更

- **Notes 标题栏**：筛选 / 清除筛选 / 新建 / 导入 / 刷新 / 打开文件夹 改为与 Sessions 一致——默认只显示图标，鼠标悬停显示本地化文案（保留 UI Language 多语言）。

### [2.6.3]

- 无功能更新。

### [2.6.2]

#### 新增

- **批量导入 Markdown 笔记**：Notes 视图标题栏与项目/会话节点支持 **Import Markdown…**；可多选 `.md` 或选择文件夹（导入顶层全部 `.md`）。
- 导入为拷贝到本机 `panelHome/notes/...`；文件名冲突自动 `-2` / `-3`；若源旁存在 `{stem}.assets/` 会一并复制并尽量改写正文相对路径。

### [2.6.1]

#### 新增

- **Notes 菜单 i18n**：Notes 视图右键（打开 / 重命名 / 删除 / 在文件管理器中显示 / 复制路径 / 新建）与标题栏相关命令随 **UI Language** 显示本地化标题（与 Sessions 菜单同一套 locale 机制）。

#### 文档

- **README 重排**：按当前四视图与 Notes 磁盘模型重写中英文说明。
- **无云端 · 纯本机存储**：明确本插件**无自有云端、账号与远程数据库**；默认数据目录 `~/.agent-resume-panel`（`catalog.db` / `notes/` / `acp/`），CLI 正文仍在各 Agent 本机原生存储。

### [2.6.0]

#### 新增

- **Notes 视图**：活动栏 **Agent Resume** 下新增 **Notes** 标签页，按 **Projects** / **Sessions** 分组浏览全部笔记；支持筛选、刷新、新建、在系统文件管理器中打开笔记目录。
- **多条笔记**：同一 session 或 project 可保存多条 Markdown 笔记；新建文件名按本地日期与当日序号命名，如 `2026-07-08-01.md`、`2026-07-08-02.md`。
- **磁盘权威 + Catalog 索引**：笔记正文与附件落在 `{panelHome}/notes/` 真实文件树；`catalog.db` 的 `notes` 表仅存关联、路径与预览索引。可用 Finder / Obsidian 等直接打开 md。
- **一等资源**：每篇笔记旁可有 `{stem}.assets/` 目录；命令 **Insert Image into Note** 将图片写入 assets 并插入相对路径链接，Markdown 预览可正常显示。
- **Notes 操作**：打开、**重命名**（同步 md、assets 目录与文内相对路径）、删除单条笔记（含 assets）、Reveal in OS、复制路径、打开 Notes 文件夹。
- **自动迁移**：从 2.5.x 的 `session_notes` / `project_notes` 单条笔记一次性迁出为磁盘 md 并写入索引；旧表保留不删；升级后首次加载自动完成。

#### 变更

- **Open Note…** / **Open Project Note…**：无笔记时创建并打开；仅一条时直接打开；多条时 QuickPick 选择。
- **Delete Notes** / **Delete Project Notes**：确认后删除该 session 或 project 下全部笔记（含 assets）。
- 侧栏 **Note** 标记表示「至少有一条笔记」；完整列表在 **Notes** 视图。
- 废弃虚拟 URI `agentresume-note:`；编辑改为真实 `file:` 路径。

#### 说明

- 备份请包含整个 `panelHome`（`catalog.db` + `notes/`）。仅备份 db 不再包含正文。
- 升级前若编辑器仍打开旧虚拟笔记标签页，需从 **Notes** 或右键重新打开。

### [2.5.0]

#### 新增

- **Session / Project 笔记**：每个 CLI session、ACP Chat session 与项目文件夹各可保存一条 `note.md` 正文，通过右键 **Open Note** / **Open Project Note** 在 VS Code 原生 Markdown 编辑器中打开与保存（支持预览、`Cmd+S`、自动保存）。
- **菜单入口**：**Sessions**、**GTD** 与 **ACP Chats** 视图中右键 session → **Open Note** / **Delete Note**；右键项目 → **Open Project Note** / **Delete Project Note**（默认在 **Show More** 中，可在 **Agent Resume Settings → Session Menu / Project Menu** 拖到主菜单）。
- **Catalog 持久化**：笔记写入 `catalog.db` 的 `session_notes` 与 `project_notes` 表，与 agent 原生存储独立；备份 `panelHome` 即可保留。
- **状态提示**：有内容的 session / project 在侧边栏 description 与 tooltip 显示 **Note** 标记。


### [2.4.0]

#### 新增

- **GTD 视图**：侧边栏新增独立 **GTD** 标签页，按 `@inbox` / `@next` / `@waiting` / `@someday` / `@reference` 五个互斥状态分组展示已打标的 CLI sessions。
- **设置 GTD 状态**：在 **Sessions** 或 **GTD** 视图中右键 session → **显示更多** → **设置 GTD 状态…**（QuickPick 单选；可选清除状态）。每个 session 同时只属于一个 GTD 桶。
- **Catalog 持久化**：GTD 状态写入 `catalog.db` 的 `session_gtd` 表（`provider` + `session_id` 主键），与 agent sync 独立；主 Sessions 树 tooltip 显示当前 GTD 状态。
- **Search / Manager**：**Search Sessions** 与 **Session Manager** 支持按 GTD 状态筛选（全部 / 未打标 / 各状态桶），列表行显示 GTD 标签，文本搜索可匹配 GTD 状态。
- **ACP 说明**：不支持 ACP Chat session 打标（数据不在 catalog）。

### [2.3.2]

#### 新增

- **项目别名（Project Alias）**：在 **Sessions** 侧边栏对 **Projects / Favorite Projects** 下的项目文件夹右键 → **显示更多** → **设置项目别名…**（默认在 Show More 中，与新建 Claude 会话等项相同；可在 **Agent Resume Settings → Project Menu** 拖到主菜单）。别名以 `文件夹名 · 别名` 显示在树节点标题后，session 数量仍在右侧 description；完整路径与别名显示在 tooltip。留空并确认可清除别名。
- **别名同步展示**：Recent Sessions、Search Sessions、Session Manager 与 **ACP Chats** 树中的项目名均使用同一别名格式；搜索可按别名匹配。
- **持久化**：别名保存在 catalog SQLite（`projects` 表，默认 `~/.agent-resume-panel/catalog.db`），按 `projectPath` 索引；首次升级自动从旧版 `globalState` 迁移，不影响各 Agent 原生存储。

### [2.3.1]

#### 修复

- **就地升级后设置无法保存**：扩展就地升级后若未重新加载窗口，VS Code Extension Host 仍使用旧版 `package.json` 贡献点，保存界面语言等设置会报 *not a registered configuration*。现于打开设置页或保存失败时检测并弹出提示（重装扩展会隐式重启宿主，故表现正常）。

#### 如何重新加载窗口（Reload Window）

扩展就地升级后，**必须**重新加载当前 VS Code / Cursor 窗口一次，新的 `package.json` 配置项（如 `agentResume.uiLanguage`）才会生效：

1. 按 **`Cmd+Shift+P`**（macOS）或 **`Ctrl+Shift+P`**（Windows / Linux）打开**命令面板**（Command Palette）。
2. 输入 **`Reload Window`** 或 **`Developer: Reload Window`**（VS Code 中文界面可能显示为 **开发人员: 重新加载窗口**），选中并回车。
3. 若扩展弹出黄色提示，也可直接点击 **重新加载窗口** 按钮，效果与上述命令相同。

> 说明：扩展侧栏的 **Refresh** 只刷新会话数据，**不能**替代 Reload Window；修改菜单、命令、配置项等 `package.json` 贡献点后都需要 Reload Window。

### [2.3.0]

#### 新增

- **界面语言（UI Language）**：**Agent Resume Settings → General** 可单独选择扩展界面语言（`auto` 跟随 VS Code，或 10 种语言之一），与 VS Code 显示语言及 **LLM Assist → Output Language** 独立。
- **多语言 UI**：覆盖 Extension Host 通知与对话框、侧边栏 Sessions / ACP Chats 树、Session / Project 右键菜单，以及 Settings、Session Preview、Search Sessions、Session Manager、ACP Chat 等 Webview（`en`、`zh-cn`、`ja`、`ko`、`es`、`fr`、`de`、`pt-br`、`it`、`ru`）。
- **语言自称**：界面语言下拉中各语言选项固定显示自称（如 **English**、**简体中文**），「自动」选项仍随当前界面翻译，便于误选后找回。

#### 修复

- **`agentResume.uiLanguage`**：在 `package.json` 注册配置项，修复保存界面语言时报错 *not a registered configuration*。

#### 说明

- 命令面板与 VS Code 原生 Settings 中的扩展配置描述仍为英文（manifest 在扩展激活前加载，暂无法随 UI Language 动态切换）。

### [2.2.1]

#### 新增

- **LLM 未配置提示**：Session Preview 与 Search Sessions 预览在未配置 LLM API Key 时显示说明横幅与 **Open LLM Settings** 按钮；Summarize / Auto Rename / Hand Off 以弱化样式可见（不再完全隐藏），点击可直达 **LLM Assist** 设置分区。
- **API Key 显示切换**：**Agent Resume Settings → LLM Assist** 的 API Key 输入框增加显示/隐藏密码按钮（WeUI 眼睛图标）。

#### 变更

- 配置 LLM API Key 或 `agentResume.llm` 设置后，已打开的预览面板会自动刷新按钮与提示状态。

### [2.2.0]

#### 新增

- **转交给其他 Agent（Handoff）**：在 **Sessions** 与 **ACP Chats** 右键菜单中提供 **Hand Off to Another Agent** 子菜单，可直接选择目标 Agent（Codex、Claude、Antigravity CLI、Grok Build、OpenCode、Pi）；当前 Agent 自动隐藏。
- **Handoff Brief**：基于 **Agent Resume Settings → LLM Assist** 生成结构化交接文档（目标、已完成项、关键决策、涉及文件、约束、阻塞点、下一步），供下一个 Agent 接续工作。
- **按来源投递**：CLI session 转交通过 **CLI 终端**（启动命令携带初始 prompt，较短时内联全文，较长时引用 `panelHome/handoffs/` 下的文件）；ACP Chat 转交通过 **ACP Chat**（新建会话并自动发送 handoff 首条消息）。
- **Preview / Search**：在预览面板中增加 **Hand Off to…** 按钮（QuickPick 选择目标 Agent）。

#### 设置

- **Agent Resume Settings → Handoff**：`handoff.attachRecentVerbatim`（附加最近原文轮数）、`handoff.maxBriefTokens`（Brief 输出 token 上限）。

### [2.1.3]

#### 新增

- **Session Manager 列表摘要**：会话列表 **Title / Summary** 列始终在标题下显示一行副标题；优先显示 LLM Summarize（Catalog 中任意语言），没有摘要时回退为 branch / model / 消息数 / 项目路径；过长内容在本列内省略，悬停可看全文。
- **Search Sessions 列表摘要**：仅在存在 LLM 摘要时在标题下额外显示摘要行；原有 project / branch 副标题保持在摘要下方；支持按摘要搜索；在预览内 Summarize 后列表即时更新。

#### 变更

- Session Manager / Search Sessions 加载列表摘要时不再依赖 LLM API Key（直接读取 `agentResume.llm.outputLanguage` 并按 Catalog 任意语言摘要加载）；并与侧边栏树中的内存摘要合并。

#### 修复

- **Session Manager**：未配置 LLM API Key 时加载列表可能失败、摘要无法显示的问题。

### [2.1.1]

#### 新增

- **Summarize 持久化到 Catalog**：LLM 生成的会话摘要写入 Session Catalog SQLite（`sessions` 表字段 `session_summary`、`session_summary_language`、`session_summary_at_ms`），与 `user_title` 同为面板侧字段，同步刷新不会覆盖。
- **侧边栏 Hover 显示摘要**：在 **Sessions** 列表中悬停某条会话时，若存在与当前 `agentResume.llm.outputLanguage` 匹配的摘要，会在 tooltip 中展示 **Summary** 区块。
- **旧版摘要迁移**：首次启动时自动将此前保存在 VS Code `globalState` 中的 Summarize 缓存一次性迁入 Catalog。

#### 变更

- Summarize 缓存由 `globalState` 改为 Catalog DB；备份 `catalog.db` 即可保留摘要，重装扩展后仍可读取（需语言一致）。
- 执行 Summarize 后侧边栏 tooltip 立即更新，无需手动 Refresh。

### [2.1.0]

#### 新增

- **Session Catalog（SQLite）**：CLI 会话目录与面板状态默认写入本地 SQLite（`~/.agent-resume-panel/catalog.db`，可配置 `agentResume.catalog.dbPath`）；对话正文仍保留在各 Agent 原生存储，Catalog 存元数据与 transcript **引用**，预览/导出时按需读取原生文件。
- **Session Manager**：**Sessions** 标题栏入口，浏览与筛选大量会话；**Export** 仅在此提供（含元数据 + 导出时读取的完整对话）。
- **Search Sessions** 每行 **Remove**：与侧边栏 **Remove from Panel** 一致，仅在 Catalog 中隐藏。
- **Session Menu** 设置页与可配置会话右键菜单（含 **Remove from Panel**）；项目/会话右键 **Sort Sessions**（按项目记忆排序）。

#### 变更

- 刷新时 UPSERT 同步各 Agent 会话至 Catalog；「从面板移除」的 `hidden` 状态不会因同步被自动恢复显示。
- 移除 **Sessions** 标题栏 **Export Catalog**（导出仅保留在 Session Manager）。

#### 移除

- 项目/会话右键 **Collapse Project**。

### [2.0.2]

#### 修复

- Codex ACP 重连：优先 `session/load`，`Resource not found` 时回退新建会话，避免 `Failed to connect to codex agent: Resource not found`。
- ACP Chat 在 session ID 变更后重新订阅 `session/update`，修复 Codex 回复被丢弃导致的 `Agent returned an empty response`。

### [2.0.1]

#### 修复

- 发布构建移除 `vsce package --no-dependencies`，确保 VSIX 包含 `@agentclientprotocol/sdk` 等 ACP 运行时依赖，修复安装后 `Cannot find package '@agentclientprotocol/sdk'` 导致无法连接 Agent 的问题。

### [2.0.0]

#### 新增

- **ACP Chat**：基于 [Agent Client Protocol (ACP)](https://agentclientprotocol.com) 重写聊天面板，在编辑器旁直接与 Agent 对话；移除旧 handoff 栈。
- **ACP Chats** 独立侧边栏视图：与 **Sessions**（CLI 历史）分离，各自刷新与管理。
- 支持 Agent：Codex、Claude、Grok Build、OpenCode、Pi；可在 **Agent Resume Settings → ACP Chat** 配置启动命令与权限。
- **图片上传**：Codex、Claude、OpenCode、Pi 支持附件按钮与 Ctrl/Cmd+V 粘贴（每条最多 4 张、单张 5 MB）。
- Grok ACP 默认使用本机 `grok agent stdio` CLI。

#### 变更

- **Sessions** 与搜索面板不再混入 ACP 聊天条目；新建聊天出现在 **ACP Chats**。
- ACP 数据目录、权限与各 Agent 启动参数集中在 **ACP Chat** 设置分区。


### [1.2.1]

#### 新增

- **Project Menu** 设置分区：在 **Agent Resume Settings** 中勾选主菜单项，并通过**拖动**调整顺序；保存后项目右键菜单按该顺序显示。
- 设置项 `agentResume.projectMenu.itemOrder`：保存全部可配置项的显示顺序（含 **Show More** 子菜单中的未勾选项）。

#### 变更

- **Customize Project Menu** 命令改为打开 **Agent Resume Settings → Project Menu**，不再使用 QuickPick 弹窗。
- 项目右键主菜单与 **Show More** 子菜单顺序与 Settings 中保存的配置一致（**Open Folder** 始终固定在顶部）。

#### 修复

- 恢复 **Session** 右键菜单（Preview、Rename、Resume 等）；项目菜单排序改动不再影响会话项。
- 项目菜单 `when` 条件增加 `viewItem =~ /agentResume\.project/`，避免项目操作出现在 Session 右键菜单中。

### [1.2.0]

#### 新增

- **Agent Resume Settings** Webview：Sessions 标题栏齿轮入口，分区管理扩展设置（Data Paths、Resume、Terminal、LLM Assist 等）。
- **LLM Assist**：接入 OpenAI 兼容 API（Base URL、Model、API Key），API Key 在设置页内联输入并安全存储。
  - Preview Session：**Summarize** 总结当前会话（显示在对话上方；按 session 与输出语言缓存）。
  - Preview Session：**Auto Rename** 由 AI 生成标题并写回原生存储。
  - Sessions 树右键：**Auto Rename Session**（无需手动输入）。
  - Search Sessions 预览 overlay 同步支持 Summarize / Auto Rename。
- 设置项 `agentResume.llm.outputLanguage`（默认 English）：Summarize 与 Auto Rename 输出语言，支持 Chinese、Japanese、Korean 等 10 种语言。
- **Test Connection** 使用表单当前值测试连通性（无需先 Save）；失败时错误信息包含实际请求 endpoint。

#### 变更

- LLM Assist 设置页增加提示：请尽可能使用快速、便宜的模型（如 gpt-4o-mini、deepseek-chat）。

### [1.1.20]

#### 新增

- 设置项 `agentResume.showSubagentCodex`（默认 `false`）：控制是否在面板中显示 Codex subagent 会话（`source` 字段含 `subagent`）。

#### 变更

- **Grok Build**：默认隐藏无标题且最多 1 条消息的空壳子进程会话，避免大量 subagent 占满 `maxItems` 显示配额；`session_kind: subagent` 仍由 `agentResume.showSubagentGrok` 控制。
- **Grok Build**：刷新时按文件 mtime 缓存 `summary.json` 并并行读取，二次刷新明显更快。
- **Codex**：默认过滤 subagent 线程（`source` 含 `subagent`），可通过 `agentResume.showSubagentCodex` 开启显示。
- **Claude Code**：无首条 user 消息标题时，从 `ai-title` 条目的 `aiTitle` 字段提取会话标题。

### [1.1.90]

无更新。

### [1.1.18]

#### 新增

- **Resume in Codex IDE Panel (Experimental)**：尝试在 Codex VS Code 插件面板中恢复会话。
- 设置项 `agentResume.codexResumeMode`：`terminal`（默认）/ `panel` / `app`。
- 实验性开关 `agentResume.codexIdePanelResume.enabled`：可一键禁用面板恢复。
- 实现版本号 `agentResume.codexIdePanelResume.implementationVersion`：与内置集成版本不一致时自动阻止面板恢复，便于 Codex 更新后快速修复。
- **Resume with…** 在开关开启时为 Codex 会话提供 **Codex IDE Panel (Experimental)** 选项。

### [1.1.17]

#### 新增

- **Resume in Claude Code Panel**：Claude 会话可在 Claude Code 插件面板中恢复，而不只是集成终端。
- 可在设置中选择 Claude 默认恢复方式：插件面板或集成终端（默认面板）。
- **Resume with…** 中 Claude 会话新增 **Claude Code Panel** 选项。

### [1.1.16]

#### 新增

- Preview Session 面板右上角新增 **Resume** 与 **Resume with…** 按钮（树预览面板与 Search Sessions 预览 overlay 均支持）。
  - **Resume**：在 VS Code 集成终端恢复（Alma 走 Alma 客户端恢复）。
  - **Resume with…**：可选择 VS Code 集成终端、Ghostty；Codex 会话还可选 Codex App。
- Sessions 树右键菜单顺序调整：Copy Resume Command → Open Folder and Resume → Open in Ghostty → Preview Session → Rename Session。

#### 变更

- 从预览面板恢复会话后，预览面板保持打开，可继续浏览对话。

### [1.1.15]

#### 新增

- Preview Session 面板右上角新增 **Rename** 按钮（侧边栏树预览面板与 Search Sessions 预览 overlay 均支持）。

#### 变更

- 从预览面板重命名后，预览标题与侧边栏 Sessions 树会同步更新，无需关闭面板。

### [1.1.14]

#### 新增

- **Preview Session**：只读浏览 User/Assistant 对话，不恢复会话。
  - Sessions 树右键菜单：**Preview Session**，在编辑器旁打开独立预览面板。
  - Search Sessions：每行 **Preview** 按钮，面板内全屏预览 overlay。
  - 支持 Codex、Claude、Antigravity CLI、Grok Build、OpenCode、Pi、Alma（Antigravity 支持有限）。
- **Search Sessions** 专用 Webview 面板：顶部项目筛选 chip，下方独立会话列表。
- **Rename Session**：会话标题写回各 Agent 原生存储（Codex、Claude、Antigravity、Grok、OpenCode、Pi、Alma）。
  - 树右键菜单与 Search Sessions 行级 **Rename** 均可用；其他终端 resume 时也会看到新名称。

#### 变更

- 更新 README 与扩展描述，涵盖搜索、重命名、预览功能。

## English

### [Unreleased]

### [2.56.1]

#### Fixed

- **Remove blocking `wait_task` from Long Chat and auto-migrate legacy hosts and `AGENTS.md`**: removed the blocking `wait_task` MCP tool so the coordinator always releases the turn immediately after dispatching instead of locking the composer; `dispatch_task` without `pipeline_id` now auto-creates and binds a pipeline (persisted and tracked before launch, rolled back on launch error) so `PipelineWatcher` reliably wakes the coordinator without duplicates; added `LONG_CHAT_PIPELINE_PROTOCOL_VERSION = 2` to automatically restart stale Herdr ACP hosts onto the new MCP toolset, and exact-hash auto-upgrade for unedited legacy `~/.agent-resume-panel/long-chat/AGENTS.md` templates while preserving custom user edits.

### [2.56.0]

#### Added

- **Long Chat multi-pipeline orchestration and message routing**: added a three-tier orchestration model (Long Chat → multiple pipelines → multiple workers) so one Long Chat can monitor and drive several task pipelines concurrently. Added MCP tools `create_pipeline` / `list_pipelines` / `update_pipeline` / `stop_pipeline` / `request_pipeline_route` and extended `dispatch_task` / `send_task` / `list_tasks`; dynamic pipeline context helps the coordinator route new messages or present an inline routing decision card when uncertain. The panel adds pipeline chips (pin/filter), a two-level Pipeline → Workers drawer (Done/Release, Archive, Run in worktree, cleanup, message reassignment), and an extension-level `PipelineWatcher` that keeps running when the panel is closed, restores state on reopen, auto-discovers persisted pipelines on restart, and uses Persist-Before-Ack plus a send arbiter to avoid lost or duplicate wakeups.
- **Same-directory write conflict guard and Git worktree isolation**: concurrent writes targeting the same repository trigger an inline conflict decision card offering queue, isolated `git worktree` (`<panelHome>/worktrees/`), or force-parallel execution; unified occupancy checks and safe old-worker retirement protect `done`/`archived` transitions and `send_task` reactivations.

#### Fixed

- **Stopped worker distinction and exit verification**: `stop_task` and reconciliation now verify terminal exit state and prevent race-condition overwrites.

### [2.55.0]

#### Added

- **Long Chat dispatcher**: added a pinned global **Long Chat** entry at the top of the sidebar (with live running/attention worker badges, keeping session filters strictly All / CLI / ACP) that opens/reveals the singleton `omp` ACP Long Chat panel with multi-window failover (pinned permanently at the far left of all conversation tabs with a distinct amber accent). The header merges growth-budget telemetry and in-place `/compact` into one status-aware pill with separate worker attention badges; the composer provides a two-column `@` autocomplete popover (Agents on the left, workspace-first Projects on the right, with fuzzy subsequence/acronym filtering, `@~`/`@/` path shortcuts, and `←`/`→` column switching + `↑`/`↓` selection, falling back to the active VS Code workspace folder and using `list_projects`/`search_agent_resume` to detect cross-project topic shifts); the thread adds Long Chat starter prompts, in-place compaction dividers, and an on-demand active worker strip. Dedicated MCP tools (`dispatch_task` / `list_tasks` / `wait_task` / `send_task` / `stop_task` / `read_task`) drive Plan → Implement → Review → Counter-review pipelines, while the Workers drawer groups active vs. completed tasks, launches workers silently in the background (with live `terminal.read` screen preview and on-demand **Open terminal** attach), persists closed worker sessions so you can one-click **Resume session** or **Preview**, lets you open or cite `outputFile` deliverables, and stays mutually exclusive with the Artifact drawer.
- **Long Chat recall tools `recall_history` / `recall_get_message`**: Long Chat-only MCP tools that search this Long Chat's full persisted history (reading the ACP thread JSONL directly, unaffected by the current context window or search-index sync lag) with IDF-weighted keywords, `offset` pagination, and `after`/`before` time bounds, plus `recall_get_message` to read any truncated hit in full. With `scope: "all"` it reuses the recall hook's `querySessionRecall` to also search other indexed sessions. The Long Chat `AGENTS.md` now tells the dispatcher to call them before claiming it does not remember earlier details.
- **Opt-in recall hook injection log**: when `recallHookLog: true` is set in the panel `settings.json`, the recall hook appends each injection event as JSONL to `recall-hook.log` (timestamp, prompt hash, session ID, hook provider, working directory, hit sessions). Off by default and silent on failure.
- **Long Chat long-term memory with single-session in-place compaction**: Long Chat stays on a single persistent native `omp` session instead of splitting into multiple sessions. Structured facts (decisions, preferences, TODOs, project state, with source and timestamp) are refreshed every 20 messages or 8k characters, and each turn automatically retrieves excerpts relevant to the current question from earlier compacted history. When the session grows by 48k tokens (or 192k characters), the panel runs an in-place `/compact` on the same `omp` session (preserving active `task_id`s, `outputFile` paths, and key decisions). Memory persists to `~/.agent-resume-panel/acp/long-chat/<chatId>.json` / `.md`, a compaction notice is added to the thread, and manual compaction plus `recall_history` remain available.
- **Long Chat dispatch-only mode**: Long Chat launches its `omp` session with `--tools=` and `--only-mcp=agent-resume-panel`, removing all built-in shell, file read/write, and search tools while keeping every agent-resume-panel MCP tool (including `dispatch_*` and `recall_*`). With no agent specified, `dispatch_task` picks the first installed dispatchable CLI (preferring `omp`); codebase questions are also delegated to read-only workers. Existing older Herdr ACP hosts relaunch automatically because they lack the new `dispatchOnly` snapshot flag. If `omp` is missing, Long Chat now fails fast with an actionable install/configure-path message, and `dispatch_task` validates the target provider CLI before launching, returning a clear error when it is unavailable.

### [2.54.0]

#### Added

- **Proactive recall hook for Claude Code**: added the **Configure Recall Hook…** command to register or unregister a Claude Code `UserPromptSubmit` hook. Before each prompt, the hook runs one read-only FTS query against the local search index; only when a rarity gate matches does it inject up to 3 pointers to earlier sessions (`provider:sessionId`, date, title, project, turn count, body size, and truncated snippet wrapped in an `<agent-resume-recall>` tag), prioritizing the same project. It makes no model calls, skips `/` commands, and exits silently on failures. Reading or citing original content still requires the MCP `get_session` tool; registering the hook also auto-installs the matching MCP config when missing.
  - Hook clients are now plugin-declared: plugin manifests can add a `hook` field (`format: "json-claude-settings"`, `event`, `configPath`, `detectPaths`, `order`). Once an external plugin is approved/loaded, it appears in **Configure Recall Hook…** automatically with no extension code changes; `create_agent_plugin` can also generate the field.
  - Recall quality improvements: Chinese prompts are word-segmented with compound recovery (e.g. 弹窗 / 间距 / 数据库); strong identifiers such as `TMS-81510` and `MINIMAX_DATA_DIR` pass as a single term; multi-term queries fall back to FTS AND with title-containment filtering when no rare-term candidate exists; identical titles keep only the highest-ranked hit; ACP sessions are included as candidates and the current ACP session is excluded by `item_id`.
  - The Local MCP settings section now shows recall hook status with a configure entry; setup details are documented in `docs/panel/mcp.md`.

### [2.53.0]

#### Added

- **Enhanced primary-screen cross-page selection in GPU Webview terminals**: widened the drag auto-scroll edge zone with distance-based acceleration, added `Shift+Click` selection extension, fixed `Shift+Wheel` horizontal conversion (`deltaX` fallback) on macOS/Chromium, refreshed drag focus immediately on wheel scroll, scaled row bounds to `restty_scrollbar_total`, and added local `Shift+PageUp` / `Shift+PageDown` / `Shift+Home` / `Shift+End` paging outside alternate screen without clearing selections.
- **Session Preview fallback for full-screen TUIs**: added **Open Session Preview** to the Agent Terminal context menu (kept visible and disabled when unmapped or when the provider sets `capabilities.preview: false`), added a quick **Preview** button and alternate-screen guidance to the mouse-capture hint bar, and added exact-title Herdr fallback matching (`provider + cwd + exact title`, skipping sessions claimed by other live terminals) when `alma.session` / `argv` IDs are absent.

#### Fixed

- **Custom plugin preview loading and native title sync**: `loadSessionPreview` (across preview, handoff, search, summarize, rename, and reports) now invokes `plugin.hooks.search.loadTurns` and supports `transcript_refs` paths from `catalog.db` instead of requiring `<sessionId>.jsonl` filenames (fixing plugins such as `messages.jsonl`-based layouts); `loadAgy` reads `annotations/<id>.pbtxt` for native titles; `loadClaude` prefers `ai-title` over the first user prompt; plugin reloads and config changes rebuild Herdr `runningSessionLookup` and refresh preview availability; and `querySessionsByExactTitle` aligns with catalog visibility filtering.

### [2.52.1]

#### Added

- **Auto-close local Webview PTY terminal tabs on exit**: Agent TUI sessions launched or resumed in local Webview PTY tabs now exit the shell and close the tab immediately upon `Ctrl+C` / `/exit`, and plain local shell tabs also close automatically on `exit` / `Ctrl+D` instead of staying open in a `[Detached: exit 0]` state.

### [2.52.0]

#### Added

- **Auto-close Herdr terminal tabs when the session exits**: when an Agent TUI opened via Herdr exits (e.g. `Ctrl+C`, `/exit`, or external termination), its tab now automatically closes across the bottom-panel Webview, editor-beside Webview, and native VS Code Herdr terminal (matching `Cmd+W`, including background/hibernated tabs), while daemon disconnects or restarts stay detached for reconnection.

#### Changed

- **Panel-only session rename (100% read-only on external agent stores)**: manual and background auto-renames for all external agents (OMP / Pi / Prime / Codex / Claude / Antigravity / Grok / OpenCode / Cursor / Alma and custom plugins) now write only to `sessions.user_title` in the panel catalog database without modifying any native agent files or databases. The original title is always preserved in `sessions.title`, shown in tooltips and the session preview header with a one-click Restore option (or by submitting an empty rename prompt), searchable alongside the panel title in both list and FTS search, and resettable via MCP `update_session_metadata` (`userTitle: ""` / `null`) to fall back to the synced `sessions.title` (note: sessions previously renamed natively before this change restore to their last persisted native title; panel-owned ACP chats continue to update `acp/sessions.jsonl`).

#### Fixed

- **Keep automatic repair for previously damaged OMP headers**: sync, preview, and pre-resume checks continue to repair and normalize legacy non-256-byte or truncated OMP session headers.

### [2.51.0]

#### Added

- **ACP chats can open as Agent Terminal Webview tabs**: new `agentResume.acpChatLocation` setting (defaults to `webviewTab`, with standalone `editorPanel` still selectable). ACP chats open in the bottom panel or editor-side Webview according to `terminalLocation`, join project groups, and share tab switching, new-session and `Cmd+W` close behavior with terminal tabs; reopening activates the existing tab, hiding the bottom panel keeps the connection and tab, and closing the editor panel disposes the session.

### [2.50.0]

#### Added

- **Agent Terminal tab switching with `Cmd+←/→` (macOS)**: cycles tabs in visual order with wrap-around in the current terminal window; single-tab terminals keep default behavior, and inputs/search boxes are not intercepted.

#### Fixed

- **`Cmd+Shift+F` is no longer captured by terminal search**: while Agent Terminal is focused, `Cmd+Shift+F` now reaches VS Code Find in Files, while `Cmd+F` still opens in-terminal search.

### [2.49.0]

#### Added

- **Agent Terminal `Cmd+T` / `Ctrl+T` creates a new session, with configurable `+` button behavior**: new `agentResume.agentTerminalNewSession` setting defaults to the default agent from Editor New Session Provider (ACP providers open the ACP chat panel; CLI providers keep the default launch flow), with a plain terminal session still selectable.

### [2.48.0]

#### Changed

- **Default resume terminal is now the high-performance Webview**: `agentResume.resumeTerminal` now defaults to `webview` instead of `vscode` (Herdr's `auto` display follows it and therefore becomes Webview by default). Explicitly saved user settings are unchanged, and native terminal or Ghostty remain selectable in Settings.

#### Added

- **Agent Terminal (macOS) closes the active session on `Cmd+W`**: while the terminal is focused, the shortcut closes the active terminal session instead of the editor tab; a one-time notice explains the behavior, and default `Cmd+W` resumes when focus leaves the terminal.
- **Agent Terminal tabs grouped by project with scoped transfer**: open terminal tabs are grouped by project in the tab bar, with ungrouped tabs shown last; right-click a group to "Open Folder and Resume", or a tab to open its project folder; Open Folder and Resume transfers only that project group's terminals and waits for the old tabs to close before restoring sessions in the new window.
- **What's New popup recommends Herdr for keeping agent sessions alive**: when Herdr is enabled and `herdr-core` or Herdr Bridge is not installed, the changelog popup shows an alert with install and learn-more actions.

### [2.47.0]

#### Added

- **MCP report tools**: added `list_reports`, `get_report`, and `generate_report` tools to list stored daily/weekly/monthly reports over MCP, read their full content, and generate and store a report for a given period using the LLM configured in the panel.

### [2.46.2]

#### Fixed

- **Preserve the `sponsor` manifest field when packaging the extension**, restoring the Ko-fi sponsor link on the VS Code Marketplace and Open VSX pages.

### [2.46.1]

#### Changed

- **Favorites no longer show subdirectories**: the Favorites section lists only explicitly favorited projects and is always flat. Favoriting a parent directory no longer scans, watches, or lists its subdirectories, and a favorited parent and child appear as separate top-level rows.

### [2.46.0]

#### Added

- **Support the author**: a red heart button in the sidebar toolbar after a separator beside Settings (on Sessions, GTD, and Notes tabs), Support the Author links in the Settings footer and What's New footer, and the `Agent Resume: Support the Author` command open a support panel with Ko-fi and the WeChat tip QR code; the README and GitHub FUNDING configuration now include Ko-fi.

### [2.45.0]

#### Added

- **New Terminal in the Agent Terminal panel**: the bottom Agent Terminal tabbar now has a **+** button before the backend badge that opens a local shell tab in the active workspace folder (or the first workspace folder); the toolbar stays visible with no open tabs so a terminal can be created directly.

#### Changed

- **Open in Terminal always opens in the bottom panel**: the project context menu and hover action now always open the terminal (native or webview) in the bottom panel, ignoring `agentResume.terminalLocation`; resumed and new-session terminals still follow that setting.

### [2.44.1]

#### Fixed

- **Unscrollable Herdr terminal and misaligned output after resizing**: fixed a framing race where initial history paint frames arriving in the same socket chunk as the `terminal.attach` / `events.subscribe` RPC reply were dropped; frames are now buffered per channel and flow-control credits are deferred until listeners attach. The GPU Webview terminal also measures its actual canvas size before connecting, re-syncs dimensions when regaining focus, and clears stale scrollback (`\x1b[3J`) after attach succeeds to prevent duplicated or misaligned TUI output.

### [2.44.0]

#### Added

- **ACP session preview**: ACP session rows now offer Preview Session in hover actions and the context menu, opening the chat in the preview panel.
- **Keyboard-first quick session switching and default keybindings**: new `Agent Resume: Quick Switch Session` (`Cmd/Ctrl+Alt+R`) lists recent sessions with fuzzy matching over title, project, branch, and agent; Enter resumes with the default target, `Alt+Enter` previews, `Cmd/Ctrl+Enter` picks a resume target, and `Alt/Option+Left/Right` switches between all sessions and the current workspace. `Resume Recent Session in Current Workspace` (`Cmd/Ctrl+Alt+Shift+R`) resumes the latest session for the current workspace directly; new session, search, send-selection, and current-project filter also gained default keybindings.

#### Changed

- **Merged duplicate commands and trimmed the Command Palette**: new ACP/editor sessions now go through `New Session`, opening ACP sessions through `Resume Session`, and the two settings-section shortcut commands were removed; per-agent new-session and sort commands used only by menus no longer appear in the Command Palette.
- **Merged menu customization settings with automatic migration**: `projectMenu.mainActions` / `itemOrder` and `sessionMenu.mainActions` / `itemOrder` are now `projectMenu.actions` / `sessionMenu.actions`; legacy values migrate on first read with main actions first and the rest in their previous order, and are cleared after the next save.

### [2.43.1]

#### Changed

- **Settings copy aligned with Herdr Core Bridge style**: settings-page enum labels now describe themselves instead of showing raw values (e.g. `pasteCommand`, `allowAll`), and descriptions state when they take effect, their defaults, and ranges. Wording that disagreed with the implementation was corrected (`catalog.stalePolicy` purge semantics, the background auto-rename window, and the `handoff.maxBriefTokens` default 2500→4000); the `uiLanguage` / `llm.outputLanguage` enums now list only the supported auto/en/zh-cn/ja values; the settings footer gained an "Open in VS Code Settings" entry and states where settings are saved; and the General, Data Paths, Session Filters, Resume Behavior, and Terminal sections gained scope descriptions.

### [2.43.0]

#### Added

- **Built-in terminal host API for Herdr Core Bridge**: the extension API now exposes `windowHost` with `canHostHerdrTerminal`, `openHerdrTerminalBuiltIn`, `focusHerdrTerminal`, `hasHerdrTerminal`, `getActiveHerdrTerminal`, `getOpenHerdrTerminals`, `prefillHerdrTerminal`, `restoreHerdrTerminals`, `closeHerdrTerminal`, plus window-state and terminal-input events, letting the built-in GPU Webview (editor/panel) and native terminals host Herdr Core Bridge terminal open, focus, prefill and restore flows.

#### Fixed

- **Built-in terminal window state and prefill**: Webview/native active state now follows real focus; native prefill queues until the PTY attaches instead of stealing focus; `preserveFocus` is honored while the bottom panel is not yet created; and the same terminal can no longer open in multiple built-in hosts.

### [2.42.0]

#### Added

- **Context menu and find entry in the GPU Webview terminal**: right-click menu with Copy, Paste, and Find; tab bar Find button (also `Cmd/Ctrl+F`) with a localized find bar. When a terminal app enables mouse reporting, a dismissible hint explains Shift-drag text selection and the right-click menu.

### [2.41.1]

#### Fixed

- **Squashed/frozen layout in the GPU Webview terminal during synchronized output on resize or wheel scroll**: patch `restty` at build time so resizes and wheel scrolls repaint during DEC 2026 synchronized output and zero-sized canvas measurements are ignored (preventing hidden views from collapsing the grid and PTY to 1×1); re-apply the latest dims after Herdr attach resolves so resizes during attach are not dropped.

### [2.41.0]

#### Added

- **High-performance multi-tab GPU Webview terminal (Kitty graphics, with or without Herdr)**: Built-in multi-tab terminal powered by `restty` (`libghostty-vt` WASM + WebGPU with WebGL2 fallback), featuring Kitty Graphics Protocol image rendering (with safe local file-media rewriting), offline local monospace & CJK font discovery, programming ligatures, live VS Code theme sync, `Cmd/Ctrl+F` search, and `Cmd/Ctrl + = / - / 0` zoom.
- **Configurable coexistence with Native terminals**: Added `webview` to both `agentResume.resumeTerminal` and `agentResume.herdrResumeDisplay` (existing defaults unchanged), with one-click "Switch to Native" and automatic fallback to native VS Code terminals on failure. Non-Herdr sessions reuse the host editor's bundled `node-pty` (with a lightweight POSIX `python3` PTY fallback) without shipping native addons.
- **Unified multi-tab experience across `editorBeside` and `panel`**: `editorBeside` opens a single multi-tab `Agent Terminal` editor panel (restoring persisted Herdr tabs with original column/focus across reloads); `panel` mounts into a dedicated bottom `Agent Terminal` panel view with background GPU pausing and bounded-context tab hibernation.
- **Dedicated GPU Webview Terminal settings group**: Added a "GPU Webview Terminal (restty)" card under Terminal settings for Font Size (`0` follows VS Code with `em` sizing), Font Family / local font file path, GPU Renderer (`auto` / `webgpu` / `webgl2`), Font Ligatures, Font Hinting, and Max Scrollback (MB) — with live hot-reload for font, size, renderer, ligatures, and hinting.

### [2.40.11]

#### Changed

- **Settings fields now show or hide based on dependencies**: Herdr-only options appear only while Herdr is enabled, the Ghostty auto-paste delay appears only for `pasteCommand`, and background auto-rename idle minutes appear only when background auto-rename is enabled.
- **Terminal settings grouped by feature**: Terminal, Ghostty & Herdr now uses separate Terminal & Resume, Ghostty, and Herdr cards so related options stay together.

### [2.40.10]

#### Changed

- **`install:local` now installs into VSCodium**: the local install script always uses `--editors=codium --require-all`, fails when the `codium` CLI is missing, and falls back to `/Applications/VSCodium.app`; Antigravity IDE remains available via `install:local-antigravity`.
- **Ghostty as the default resume terminal**: new `agentResume.resumeTerminal` setting (`vscode` by default, or `ghostty`). Clicking a session, Resume Session, resume buttons in search/preview, and Open Folder and Resume use it when they reach the terminal path; Claude/Codex panel and Herdr auto-resume precedence is unchanged, and Open in Ghostty / Resume with… remain explicit choices.
- **Herdr terminals can attach in Ghostty**: `agentResume.herdrResumeDisplay` gains a `ghostty` option (attaches to herdr-core terminals via `hc attach`); with `auto`, setting `resumeTerminal` to `ghostty` also uses Ghostty for Herdr resume, default Herdr new sessions, and handoff launches.
- **Terminal settings merge and Ghostty launch mode default**: Herdr & Ghostty moves from Advanced to General and merges into the Terminal section as Terminal, Ghostty & Herdr; the Ghostty Launch Mode default is now `executeCommand`; and the Advanced group can now collapse even when an Advanced section is selected.

### [2.40.9]

#### Added

- **Plugin self-check and Plugins settings page**: A new Plugins section in Settings lists built-in and external plugins and runs self-checks (manifest, entry and content hash, hooks, data directory, CLI / ACP executables, read-only sync and conversation preview, plus plugin-defined checks), skipping disabled external plugins by default. The command palette also provides `Agent Resume: Check Agent Plugins`, which opens the Plugins settings page when issues are found.

#### Changed

- **Grouped settings with collapsed Advanced section**: The Settings sidebar now splits into General and Advanced groups, with Advanced collapsed by default so only common settings are shown. Herdr / Ghostty, ACP, MCP, Plugins, session catalog, data paths, session filters, and handoff move under Advanced. Technical fields within General sections (LLM context size, automatic renaming, Codex panel-resume implementation version) fold into a collapsed Advanced options block. Commands or deep links targeting an Advanced section expand the group and select the section automatically.

### [2.40.8]

#### Added

- **What's New after updates**: after upgrading, the extension shows an update notice in the sidebar with the full release history from `CHANGELOG.md`, rendered as Markdown with scrolling. Run `Agent Resume: Show What's New` anytime to open it manually. If the extension reload prompt is shown, the update notice waits until the next activation.
- **Nested favorite project directories**: child projects under favorites are nested by directory hierarchy. Favorite container directories are also scanned and watched so empty direct subdirectories without sessions are shown, skipping hidden directories and `node_modules`.
- **Nest projects by directory setting**: added `agentResume.nestProjectsByDirectory` (enabled by default). Disable it to show Favorites, Current Projects, and Projects flat and stop favorite-directory scanning and watching.

### [2.40.7]

#### Changed

- **Work Reports include archived sessions**: the report calendar markers, period session list, and LLM report generation now include archived sessions and sessions under archived projects. Archived entries show an **Archived** badge in the list (searchable via the filter box) and open normally in the preview panel.

#### Fixed

- **Excessive spacing between ACP chat Markdown paragraphs and lists**: raised the specificity of `.markdown-body` over `.turn-card .text` (`white-space: pre-wrap`) so `white-space: normal` applies to Markdown turns and raw HTML newlines between block elements no longer render as extra blank lines.

### [2.40.6]

#### Added

- **Open project in terminal**: right-click a project and choose **Open in Terminal** to start a VS Code integrated terminal in that project directory. The terminal position follows the **Terminal Location** setting, and the action can be reordered or moved under **Show More** in **Customize Project Menu**.
- **Filter Projects by name**: a funnel button next to the Projects section header opens a live name/path fuzzy filter. Matching runs over every active project before the page cut (favorites included); empty results, clearing with × / Esc, and a truncation hint beyond 200 matches are handled.

#### Changed

- **Grouped project menu settings**: the project menu editor now separates **New Agent** and **Other Actions**, with drag reordering scoped to each group. The New Agent checkbox controls hover icons on project rows; Other Actions controls both the main menu and hover icons.
- **Current Project section now sits on top**: the default sidebar section order is now Current Project → Recent Sessions → Favorites → Projects → Archived. Users who never reordered sections see it after upgrading; the hover ↑/↓ buttons still reorder sections and persist the choice.

#### Fixed

- **`terminalLocation` now applies to Herdr resumes**: `agentResume.terminalLocation` (`panel` / `editorBeside`) previously only decided where VS Code native terminals and the built-in Herdr PTY open; resuming or starting a new session through Herdr Core Bridge (`herdrResumeDisplay` = `auto`) swallowed the setting and always opened beside the editor. Resume and new-session launches now pass the location to the bridge extension (older bridges without location support fall back to the built-in Herdr PTY when `panel` is requested, and stay on the bridge for `editorBeside`), and terminals the bridge itself opens can be placed with `herdrBridge.terminalLocation`. Webview panels cannot live in the bottom panel area, so the bridge opens a `panel` request with a native terminal in the bottom panel instead.

### [2.40.5]

#### Fixed

- **Submenus no longer overlap their parent menu**: in a narrow sidebar, pop-up submenus (Show More, New Session) used to be drawn on top of the menu they came from. Submenus now open to the left of the parent menu when the right side is full; when neither side fits, the submenu narrows to the available width (labels ellipsize) and the parent menu stays put.

### [2.40.4]

#### Added

- **Send selections to sessions**: the editor context menu's `Agent Resume: Send Selection to Session...` and the terminal context menu's `Agent Resume: Send Terminal Selection to Session...` target ACP panels, VS Code terminals, or Herdr terminals in the current project. Terminal selections are read and written through VS Code's native copy/paste commands, so multi-line text is inserted as a bracketed paste instead of being executed line by line, and nothing is submitted.
- **Send note references to sessions**: the notes context menu's Send Note (@path) to Session action no longer targets only the active Herdr terminal. It prefers sessions in the note's project across ACP panels, VS Code terminals, and Herdr terminals, shows a picker when several match, and remembers the last target per project. Text is inserted without submitting; notes outside the project use an absolute path.
- **New agent with the selection**: `Agent Resume: New Agent with Selection...` is available from the editor and terminal menus. ACP sessions receive the text as a draft, VS Code terminals are prefilled after launch, and Herdr-launched CLIs are prefilled through herdr-bridge's `prefillTerminal`.

#### Fixed

- **New Agent selection handoff in Herdr**: wait 1.2 s after launch before writing into the new terminal so text does not land in the previous shell; fall back to the clipboard with a notification when prefill is unavailable.

### [2.40.3]

#### Fixed

- **Restored the Claude Code / Codex resume mode settings**: `agentResume.claudeResumeMode` (`panel` by default, or `terminal`) and `agentResume.codexResumeMode` (`terminal` by default, `panel`, or `app`) are available again. Clicking a session, search, the manager, and Open Folder and Resume honor them again to pick the Claude Code extension panel, the Codex IDE panel, the Codex app, or a terminal; the terminal position still comes from `agentResume.terminalLocation`.
- **Codex `panel` mode no longer fires `codex://` deep links**: panel resume goes only through `vscode://openai.chatgpt/local/{threadId}` into the Codex extension (one URI-consent prompt on first use); `codex://threads/{id}` and `openai-codex://route/...` belong to the desktop app, so macOS no longer reports "no application set to open the URL" when the Codex app is absent.

### [2.40.2]

#### Changed

- **Sessions always resume in a terminal**: Removed the per-agent resume mode settings `agentResume.claudeResumeMode` and `agentResume.codexResumeMode`. Resuming any session now opens a terminal instead of choosing between the ACP panel, the Codex app, or a terminal per agent; where the terminal opens is governed by `agentResume.terminalLocation` (`editorBeside` by default, or `panel`).
- The separate commands that open Claude Code / Codex sessions in the ACP panel are unchanged.

### [2.40.1]

#### Changed

- **`install:local` now installs into VS Code only**: The local install script always uses `--editors=code --require-all` and fails when the `code` CLI is missing; the redundant `install:local-vscode` was removed. Antigravity IDE remains available via `install:local-antigravity`.

#### Fixed

- **Restored Herdr Core Bridge companion integration**: Restored `Herdr Core Bridge` extension detection, bridge API sync, recommendation prompt, and the `auto` option for `herdrResumeDisplay` that were inadvertently removed in `2.40.0` (legacy sidebar TreeViews remain removed).

### [2.40.0]

#### Removed

- **Legacy VS Code sidebar TreeViews**: Removed the legacy `Sessions`, `ACP Chats`, `GTD`, and `Notes` TreeViews, the `sidebarViewMode` setting, and TreeView-only context menu contributions, keeping only the unified `Agent Resume` Webview panel.
- **Herdr Bridge companion extension integration**: Removed `Herdr Core Bridge` extension detection, recommendation prompts, and bridge API delegation; direct `herdr-core` (`hc`), `Herdr.app`, and built-in VS Code PTY support remain, with `herdrResumeDisplay` now defaulting to `vscode`.

### [2.39.1]

#### Fixed

- **Help tooltips**: Clarified that any agent with the local MCP server registered can manage the section, regardless of client.

### [2.39.0]

#### Added

- **Per-Section Help Tooltips**: The Sessions sections (Recent/Favorites/Projects/Archived), Notes sections (Library/Projects/Sessions/Archived), and the GTD toolbar now have `?` icons; hover to see the MCP usage for that section—for example, `list_projects` / `list_sessions` / `update_project` to organize projects and sessions, `list_notes` / `create_note` / `move_note` for notes, and `set_*_gtd_status` to move GTD statuses.

### [2.38.0]

#### Added

- **Full Markdown, Table/CSV Artifacts, KaTeX Math, and Syntax Highlighting in ACP Chat**: Added full GFM and common HTML extension rendering (headings `h1`–`h6`, table column alignment, task lists, strikethrough, `<kbd>`, `<mark>`, `<details>`/`<summary>`, `<dl>`, images), inline/block LaTeX math via KaTeX, and Highlight.js syntax highlighting across ACP Chat and Artifacts; introduced `markdown`/`md` document Artifacts (with inline preview, drawer expand, Preview/Source toggle, `.md` export, and nested Mermaid/SVG/Chart/CSV rendering), `csv`/`tsv` table Artifacts, and one-click drawer expand with CSV/Markdown export for inline Markdown tables.

### [2.37.0]

#### Added

- **Restored Report Viewer with In-Extension AI Report Generation**: Restored the Report Viewer (`agentResume.openReport`) with calendar-based daily/weekly/monthly navigation, period session lists, and in-extension AI report generation powered by the configured LLM.
- **Inline & Drawer Artifact Rendering in ACP Chat**: Added rendering for Mermaid diagrams, SVG graphics, and Chart.js charts directly in ACP Chat messages with an expandable drawer view.

#### Fixed & Improved

- **Report Viewer Queries & List Payloads**: Removed the non-existent `sessions.created_at_ms` column from `listSessionsInRange` (fixing panel load failures), pointed `legacyDesktopDbPath` to `.desktop/desktop.db`, excluded archived sessions and hidden projects, captured the focused period before generation, preserved LLM error messages after `generating: false`, fixed ISO week labels on UTC dates, trimmed calendar marker and session list projections, and added `content-visibility: auto` for off-screen rows.

### [2.36.0]

#### Added

- **Unified Subagent Visibility Settings Across All Agents**: Added `showSubagentOmp`, `showSubagentPi`, `showSubagentPrime`, `showSubagentClaude`, and `showSubagentOpenCode` settings, with all agent subagent sessions hidden by default (`false`). Disabling any subagent toggle now also cleans up previously synced subagent rows from `catalog.db` even when `stalePolicy` is `off`.

#### Fixed & Improved

- **Background Auto-Rename**: Included sessions with unreliable `message_count` as rename candidates and added a configurable idle window setting.

### [2.35.1]

#### Improved

- **Enhanced Local MCP Note Time Filtering & Project Move Ergonomics**: Added `createdSince`/`createdUntil`, `updatedSince`/`updatedUntil`, and `sortBy` (`createdAt` / `updatedAt`) to `list_notes`, with human-readable `createdAtIso`/`updatedAtIso` timestamps on all note responses; added direct `projectId` resolution to `move_note`, `create_note`, `create_note_directory`, `import_notes`, and `list_notes`, and ensured `move_note` automatically initializes missing target project directories and nested `subPath` folders.

#### Fixed

- **Background Auto-Rename Skipped Most Sessions**: Candidate lookup no longer depends on catalog `message_count` (NULL for Codex, Claude Code, Antigravity, and others; 1 for single-turn OMP sessions); the transcript is now the message gate, and too-short sessions are no longer permanently skipped as they grow.

#### Added

- **Auto Rename After Inactivity**: Added `agentResume.llm.autoRenameIdleMinutes` (default 10). Sessions are renamed in the background only after being inactive for that long; the catalog is re-synced automatically when the threshold is reached, and only sessions inactive for less than 24 hours are renamed.

### [2.35.0]

#### Added

- **9 Non-Destructive Write, Update & Import Tools for Local MCP**: Added `create_note`, `create_task`, `update_note` (supporting `replace`/`append`/`patch`, task `task-knowledge` region appends, and `expectedUpdatedAtMs` optimistic concurrency checks), `move_note`, `set_note_parent`, `import_notes`, `rename_note_directory`, `update_session_metadata`, and `update_project` — keeping hard deletes out of scope, never modifying native agent transcripts, and syncing the search index immediately after writes.

### [2.34.2]

#### Fixed

- **Fixed "ACP chat not found" When Opening Completed Herdr-Hosted ACP Chats**: Made `hc` terminal ownership opt-in (`useHc: true` only in the `arp-acp` CLI host) and stripped `HC_TERMINAL_ID` when spawning child ACP adapters so child processes cannot overwrite host terminal labels; updated status tracking and socket discovery to prioritize authoritative `argv` launch flags (`chatId`, `provider`, `socketPath`, `cwd`) over mutable `hc` labels.
- **Deduplicated All ACP Providers & Defaulted ACP Sessions to ACP View**: Generalized ACP native session deduplication from `codex`-only to all syncable providers (`omp`, `claude`, `pi`, `prime`, `opencode`, `grok`, `agy`, `codex`) and purged duplicate native rows from `catalog.db`; isolated `arp-acp` terminals from CLI Herdr matching and routed all open/resume entry points (sidebar, Session Manager, Search, Preview) to open ACP-backed sessions in ACP View by default.

### [2.34.1]

#### Improved & Fixed

- **Unified ACP Session Engine & Capability Negotiation**: Consolidated non-Herdr ACP sessions onto an in-process `AcpSessionHost` sharing the exact event, snapshot, and terminal execution pipeline as Herdr-hosted sessions, removing the duplicated direct-mode state machine and stub terminal handlers; added lightweight `providerHooks`, expanded `initialize` client capabilities (`boolean` config options, `plan`), and surfaced normalized agent `capabilities` to the webview.
- **ACP Protocol & Stability Fixes**: Fixed legacy `models` switching to fall back to `session/set_model` (preserving primary `set_config_option` errors) instead of `session/set_mode`; fixed `session/load` replay timing and removed the artificial 3-second wait; routed late post-cancel `tool_call_update` events back to the cancelled turn without leaking into the next turn; fixed in-process fallback `cwd` forwarding and terminal subprocess cleanup on `reconnect()`/`dispose()`; added tombstone persistence for `plan_removed` and synced TUI `messageUpdate`/`messageRemove` output.

### [2.34.0]

#### Added & Improved

- **Auto-Start Local `herdr-core` (`hc`) Daemon & Install Guide**: Added `hc` binary discovery (supporting `HC_BIN`, `PATH`, and common locations such as `~/.local/bin`) and single-flight daemon auto-start when `agentResume.herdrAutoStartDaemon` (enabled by default) is active or when launching/resuming sessions, handoffs, or Herdr-hosted ACP chats; added `agentResume.startHerdrDaemon` and `agentResume.installHerdrCore` commands along with interactive install/start prompts when `hc` is missing or offline.
- **One-Time Herdr Core Bridge Companion Recommendation**: Added a non-intrusive, one-time prompt recommending `Herdr Core Bridge` (`lucacicii.herdr-core-bridge`) after the user launches or resumes a session in local `herdr-core`, with automatic bridge reattachment upon install.
- **Marketplace & Open VSX Metadata**: Updated extension description and keywords to highlight `Herdr`, `Herdr Core`, and `Herdr Core Bridge` live agent terminal integration.

### [2.33.1]

#### Fixed

- **Harden Sidebar Webview Handshake & First-Install Recovery**: Register `onDidReceiveMessage` and lifecycle listeners before assigning HTML in `SidebarWebviewProvider.resolveWebviewView`, and reset static payload state on `ready` so `uiStrings` and `menuConfig` are always delivered even if an early `postState()` ran first; add a server-side ready watchdog with cache-busted HTML reload and reload prompt, plus webview `ready` backoff retries, an initial `Loading…` placeholder, and a `Retry` / `Reload Window` fallback UI to prevent blank sidebars after install or reinstall.

### [2.33.0]

#### Performance & Packaging Optimization

- **Core / SQLite / Search Engine Speedups**: Added persistent `node:sqlite` connection pooling and prepared-statement caching with `(ino, dev, mtimeNs, ctimeNs, size)` and WAL-intact multi-process guards; batched catalog sync, project reconciliation, ACP catalog sync, and notes reconciliation into single SQLite transactions; added covering index `idx_search_docs_sig` and `CROSS JOIN` FTS5 query plans; added incremental JSONL artifact extraction caching so warm search indexing runs **75x+ faster**.
- **Extension Host Async & Memoization**: Parallelized async `HerdrSessionTracker` / `runningSession` TTY & directory warming; added memoized/TTL caches across `SessionStatusService`, `projectFilter`, `matcher`, `detectMcpClients`, and `notesTree`; diffed `setContext` menu updates (0 IPC in webview-only mode); added per-tab dirty caching, `statusPatch` delta updates, single-flight refresh coalescing, and debounced watcher/config handling.
- **Webview Reconciliation, Delta Streaming & Virtualized History**: Added key-based DOM reconciliation (`data-key` / `data-sig`) and `statusPatch` merging in `sidebarPanel.js`; added same-frame `deltaText` coalescing, 700ms throttled Markdown parsing, and 80-message windowed history with lazy chunk loading in `acpChat.js`; added monotonic `requestId` stale-response dropping and card reuse in `sessionSearch.js`; switched find-in-preview to the CSS Custom Highlight API with `(message, mode)` render caching in `previewMarkdown.js` / `sessionPreview.js`.
- **esbuild Single-Bundle Entry & Manifest / VSIX Slimming**: Bundled `out/extension.js` via `esbuild` (inlining `@agent-resume/core`, `@agent-resume/acp-host`, `@agentclientprotocol/sdk`, and `zod`), pruned dead menu entries from 7 removed locales, and excluded inlined packages from VSIX staging—reducing the packaged VSIX to **2.44 MB (91 files)**.
- **Non-Blocking MCP Warm-Cache Sync**: `packages/mcp` now refreshes expired TTL caches in the background while serving warm results immediately, while waiting inline for cold starts, missing index files, and explicit `refresh: true` requests.

### [2.32.1]

#### Improved

- **Grok Build & Grok Build Desktop (Cursor) Path & Brand Compatibility**: `defaultCursorIdeUserDataHome` now prefers `GrokBuild/User` and falls back smoothly to legacy `Cursor/User`; `grokHome` and Grok Build MCP config detection now honor `$GROK_HOME` by default; consolidated duplicate path helpers into `@agent-resume/core`.
- **Unified Display Labels & Terminal Matching**: Standardized remaining `Grok` labels to `Grok Build` and updated `Cursor IDE` display labels to `Grok Build Desktop (Cursor)` (preserving all internal provider IDs and existing catalog data), with unit tests covering `grok`, `grokbuild`, and `grok-build` terminal matching.

### [2.32.0]

#### Added & Improved

- **Herdr-Hosted ACP Chat (`@agent-resume/acp-host`)**: Added a standalone, VS Code-free ACP session host package and bundled executable (`arp-acp.cjs`) that runs ACP sessions inside persistent `herdr-core` (`hc`) terminals under the project's Herdr Space, reporting native OSC 7501 states (`working` / `blocked` / `done` / `error`) so sessions survive Webview closes and integrate seamlessly with `Herdr.app`, `herdr-bridge`, and `hc`.
- **Dual-Channel Unix Socket Attach & Race-Safe Permissions**: `AcpChatPanel` automatically attaches to live `arp-acp` sockets for real-time bidirectional sync between the terminal TUI and VS Code Webview, including race-safe permission resolution; added an independent `agentResume.acp.herdrHost` (`auto` / `off`) setting.
- **Single Shared ACP Engine & Background Observability**: Consolidated duplicated extension ACP modules onto `@agent-resume/acp-host` and updated `SessionStatusService` to surface live background Herdr-hosted ACP statuses and one-click re-attach from the status bar and sidebar.

### [2.31.5]

#### Added & Improved

- **Unified Runtime Status Monitoring & Status Bar Aggregation**: Added `SessionStatusService`, `AcpStatusTracker`, and `StatusBarMonitor` to unify live runtime states (`needs_input`, `error`, `working`, `done`, `idle`) and unread-completion tracking across Herdr terminals and ACP Chats in the status bar, sidebar, tree views, and chat panels.

### [2.31.4]

#### Documentation

- **Document Herdr Core Bridge Integration**: Updated the bilingual root and extension `README.md` files and `docs/panel/resume-and-targets.md` with complementary role details, live status badges, dynamic session title sync, Herdr terminal context actions (Preview / Notes / GTD), manual link/unlink & reveal, and resume target documentation.

### [2.31.3]

#### Improved

- **Marketplace Metadata & README SEO**: Refined extension `description`, 30 targeted `keywords`, `qna`, and dark `galleryBanner`, and added Marketplace / Open VSX badges, install links, and FAQ to README.

### [2.31.2]

#### Improved

- **Remove `maxItems` Caps for Complete Local Session Indexing**: Removed `maxItems`, `catalog.syncMaxItems`, and `catalog.sidebarMode` truncation settings and query limits so all local sessions are synced and paginated cleanly.
- **Incremental `source_sig` Session Sync**: Added a `source_sig` column to the `sessions` table in `catalog.db` with concurrent file-signature checks to skip re-reading and re-writing unchanged session files (with metadata path enumeration before reading for Cursor CLI).
- **Incremental ACP Chat Text & Tool-Call Streaming**: Append only new thinking/text suffixes per delta instead of resetting the block DOM, skip unchanged `toolCalls` payloads during text/thinking deltas, and patch tool-call items by value signature rather than rebuilding the group.

### [2.31.1]

#### Improved

- **Tighter Fuzzy Subsequence Matching**: Excluded long `summary` bodies from Pass 3 fuzzy subsequence scanning, matching per short identifier field (`title`, `filename`, `branch`, project directory) with span and contiguity/boundary density thresholds; `queries[]` RRF fusion skips noisy fuzzy expansion when exact/FTS hits already exist.
- **Default `merged` Mode & 8KB Response Budget for `search_agent_resume`**: Switched the default layout to relevance-ranked `merged` (`limit=8`), removed duplicate `snippet`/`summary` text, and added adaptive compaction capping payloads under **7.8KB** so results stay inline without client truncation.
- **Slimmer `get_session` & Filterable `list_projects`**: `get_session` omits duplicate `turns` array by default (`includeTurns: true` to opt in, default `maxChars=5500`), and `list_projects` adds `search` and `limit` (default `50`).
- **Clearer Intent-Driven MCP Tool Descriptions**: Sharpened `search_agent_resume` and `get_session` descriptions so coding agents prioritize history/note lookup on recall prompts before scanning the filesystem.

### [2.31.0]

#### Added

- **Search Engine v2 (BM25 + CJK 2-gram + Multi-Query RRF)**: Upgraded `search_index.db` to schema v2 (automatic rebuild on schema mismatch) with FTS5 native `bm25()` weighted ranking, deduplicated CJK 2-gram FTS inverted indexing (eliminating full-table `LIKE` scans for 2-char Chinese terms), AND-first with automatic OR fallback for multi-term queries, multi-synonym `queries[]` RRF fusion, and multi-window dense `snippets`.
- **Completion Conclusions & ISO Timestamps in Search Hits**: Unified per-turn transcript extraction now indexes each session's `lastAssistantSnippet`, `turnCount`, `createdAt`, and `updatedAtIso` so callers can assess task outcome and timing directly from search results.
- **MCP `search_agent_resume` Offline Auto-Sync & Richer Filters**: Added TTL-based incremental catalog + search sync (`stalePolicy: "off"` with `catalog.db` mtime avoidance when VS Code is active), `queries`, `providers`, `since`/`until` (`24h`/`7d`/ISO), `archiveScope`, `mode: "merged"`, `snippetChars`/`maxSnippets`, `refresh`, project alias/worktree scope resolution, and compact JSON output.
- **MCP `get_session` Structured Turn Slicing**: Keeps `view: "head"` as default and adds `tail` (preserves closing turns within character budget), `around` + `aroundQuery`, and `range` (`fromTurn`..`toTurn`) modes with `[Turn #N | ISO | role]` formatting, `transcriptMeta`, and `turns`.

#### Improved & Fixed

- **SQLite Read Connection Reuse & Parameterized Queries**: Added inode-checked, idle-expiring read-only SQLite connection caching for `search_index.db` and converted search queries to bound SQL parameters.
- **Fixed `gtdStatus: "any-tagged"` & Antigravity Transcript Reading**: Fixed `any-tagged` GTD filtering returning zero hits in unified search, and fixed `get_session` skipping Antigravity `brain/.../transcript_full.jsonl` logs when `transcript_refs` pointed to `history.jsonl`.

### [2.30.0]

#### Added

- **GTD Status & AI Auto-Rename for ACP Chats**: ACP conversations (`provider === "chat"`) now support **Set GTD Status…** and **Auto Rename Session** (both inline hover / context menu and silent background auto-rename), and clicking an ACP chat from the GTD tab opens its ACP Chat panel directly.

#### Improved

- **10-Minute Window for Background Auto-Rename**: Narrowed the `agentResume.llm.autoRenameBackground` scan window from the last 24 hours to the last 10 minutes, and updated the localized setting descriptions (EN / ZH-CN / JA).

### [2.29.0]

#### Added

- **Unified GTD Sessions & Notes View**: The **GTD** sidebar tab (both Webview and native TreeView) now displays active GTD-tagged Markdown notes alongside CLI sessions, sorted together by last updated timestamp, respecting the **Current Project** filter, and supporting direct note opening and context-menu actions.
- **One-Click Clear `@done` GTD Status**: Added a **Clear `@done` GTD Status** action (inline hover button + context menu) on the `@done` bucket with a modal confirmation, clearing `@done` tags across both sessions and notes in the active scope without deleting any files or transcripts.
- **Local MCP GTD Mutation Tools**: Added `set_session_gtd_status`, `clear_session_gtd_status`, `set_note_gtd_status`, and `clear_note_gtd_status` (supporting single, batched, and bulk-by-status clearing such as `status="done"`, with automatic `search_index.db` sync).

#### Improved

- **Complete GTD Status Translations**: Added Simplified Chinese and Japanese translations for all GTD status labels (`@inbox`, `@next`, `@waiting`, `@someday`, `@reference`, and `@done`).

### [2.28.0]

#### Improved

- **Unified ACP & CLI Workflow in Sessions Tab**: Streamlined the unified sidebar to **Sessions | GTD | Notes** and added a persisted **All / CLI / ACP** filter bar inside **Sessions** (automatically migrating saved legacy ACP tab state), so you can browse, create, and manage ACP chats without switching tabs.
- **Pinned Current Workspace & Nested Sub-Repositories**: Pinned open workspace project(s) directly above **Favorite Projects** with a **Current** badge, nesting child repositories under their parent folder and keeping known workspace sub-directories visible with `0` count under **CLI / ACP** filters for instant session creation.
- **Filter-Aware Project Hover Actions & Cleaner Toolbar**: Removed redundant global New Session / New ACP toolbar buttons in favor of direct project-row hover and context-menu actions — showing a **New ACP Chat** shortcut alongside CLI actions in **All** mode, CLI-only actions in **CLI** mode, and one-click agent-specific ACP chat launch buttons in **ACP** mode.
- **Live ACP Sync & Context-Menu Cleanup**: ACP chat creation, updates, and renames now immediately refresh the **Sessions** tree; ACP rows in **Sessions** support inline rename and hide CLI-only menu actions.

### [2.27.0]

#### Added

- **Custom Nested Note Subdirectories**: Create, rename, and delete custom nested subdirectories under **Library**, **Projects**, and **Sessions**, and move notes across folders for hierarchical Markdown note organization.
- **Non-Destructive Note & Directory Archiving**: Archive and unarchive individual notes, project/session folders, and custom subdirectories without deleting Markdown files on disk; creating or restoring a note inside an archived directory automatically unarchives the folder while keeping older archived items archived.
- **Local MCP Note Directory & Archive Tools**: Added `list_note_directories`, `create_note_directory`, `archive_note`, `unarchive_note`, `archive_note_directory`, and `unarchive_note_directory`, plus `relDir` and `archiveScope` filtering on `list_notes`.

#### Improved

- **Collapse All in ACP & Notes Sidebar Tabs**: Added a **Collapse All** toolbar button to the **ACP Chats** and **Notes** tabs to collapse expanded project groups and nested note subdirectories in one click.

### [2.26.2]

#### Documentation

- **Fix Open VSX Extension ID & Install Link**: Corrected the Open VSX Registry instructions in the root [README.md](../../README.md) from `agent-resume-panel-v2` to `agent-resume-panel` (`wuzhengzhe.agent-resume-panel`) with a direct Open VSX link, matching the actual registry identifiers (VS Code Marketplace remains `lucacicii.agent-resume-panel-v2`).

### [2.26.1]

#### Improved

- **Customizable Project "Open Folder" & Inline Hover Action**: Added `openFolder` to the **Customize Project Menu** (`projectMenu.mainActions` / `projectMenu.itemOrder`), checked by default and ordered first so it can be reordered, toggled for project-row hover quick actions, or folded into **Show More** when unchecked (archived projects still keep **Open Folder** at the top of their context menu).

### [2.26.0]

#### Added

- **Session Manager Pagination**: Upgraded Session Manager from infinite scroll to classic pagination with first/prev/page-number/next/last navigation, configurable page size (`20 / 50 / 100 / 200`, default `50`), cross-page selection persistence, and preservation of active search/filter/page state across resync, archive-scope switches, and archive actions.
- **ACP Chat File Navigation**: Click file paths (including line, column, and line-range references) in ACP Chat messages and tool-call locations to jump directly to the target line in the editor (or reveal in OS file explorer when outside the workspace).
- **Local MCP Archive/Unarchive Tools**: Added reversible `archive_session`, `unarchive_session`, `archive_project`, and `unarchive_project` MCP tools, `archiveScope` filtering on `list_sessions` and `list_projects`, and automatic UI refresh when external `catalog.db` archive changes occur.

#### Improved

- **Faster "Search Sessions" Panel Startup**: Removed blocking full `refresh` before creating the Search Sessions Webview and preloaded the initial search payload in parallel while the Webview boots, deferring catalog refresh to the background.

### [2.25.0]

#### Added

- **Session & Project Archiving (`Archived` Section)**: Replaced panel removal with reversible archiving for both sessions and projects, adding an **Archived** sidebar section and unarchive actions (native history is preserved, and archived projects automatically unarchive when a new session starts in the same directory), along with archive filtering and bulk archive/unarchive in **Session Manager** and **Search**.

#### Improved

- **Webview Context Popover Menu Folding**:
  - **Session context menu**: Respects `sessionMenu.mainActions` and `sessionMenu.itemOrder` by folding unchecked items into a **`Show More ▸`** submenu (while keeping **Unarchive Session** at top level for archived sessions), and groups Herdr / ChatGPT / Codex IDE / Claude Code panel entries into an **`Open in / Herdr ▸`** submenu.
  - **Project context menu**: Groups all 11 `new*Session` actions under a **`New Session ▸`** submenu and folds unchecked project actions into **`Show More ▸`** based on `projectMenu.mainActions`.
  - **Submenu polish**: Highlights the active parent menu item while its submenu is open and strengthens submenu shadow separation.

### [2.24.1]

#### Added

- **Local MCP Server Promotion & Onboarding**:
  - Highlighted the built-in local stdio MCP server across root [README.md](../../README.md), Marketplace/Open VSX [apps/extension/README.md](README.md), and [MCP docs](../../docs/panel/mcp.md) with concrete example prompts, zero-cloud/offline benefits, and full 12-client coverage (including Alma).
  - Added a compact, dismissible Local MCP onboarding banner to the bottom of the unified sidebar when no MCP clients are registered yet, with **Set Up MCP…**, **Details** (deep-linking to **Settings → Local MCP**), and automatic hiding once a client is registered.
  - Added a **"What You Can Ask Your Agent"** example prompts section with one-click copy buttons inside **Agent Resume Settings → Local MCP**.

### [2.24.0]

#### Added

- **Unified Sidebar Webview Panel (`agentResume.panel`)**: Added a unified tabbed WebviewView covering **Sessions / ACP Chats / GTD / Notes** at the top of the Agent Resume sidebar, enabled by default with `agentResume.sidebarViewMode` (`webview` / `tree` / `both`) to switch between or compare alongside legacy TreeViews.
- **Dynamic Context Menus & Instant Hover Actions**: Replaced static menu-slot expansion inside the Webview with dynamic inline hover buttons and custom `⋯` / right-click popover menus driven by existing `projectMenu.*` / `sessionMenu.*` settings—featuring official provider icons, Handoff and Sort submenus, instant hover tooltips, and section reordering while retaining native `InputBox` / `QuickPick` / `Modal` prompts.

### [2.23.0]

#### Added

- **Alma Session Provider & Search**: Added read-only sync of Alma `chat_threads.db` into the catalog and SQLite FTS5 unified search index, with settings toggles for incognito threads (`showIncognitoAlma`), subagent threads (`showSubagentAlma`), and temporary workspaces (`showTempWorkspaceAlma`), plus configurable `almaHome`.
- **Preview, Export & Native Rename**: Added Alma transcript preview (including `reasoning` thinking blocks), `alma-thread-*.json` export, and timestamp-preserving rename via `PUT /api/threads/:id` (`skipUpdatedAt: true`) with offline SQLite fallback.
- **API-Driven Resume, New Chat & Handoff**: Added UI-simulation-free Alma resume (`POST /api/refs/open` with `alma://thread/<id>`), workspace-bound new chat creation (`POST /api/workspaces` + `POST /api/threads`), bidirectional Handoff delivery (`POST /api/threads/:id/send`), official Alma icon, and `~/.config/alma/mcp.json` registration in Local MCP setup.

### [2.22.0]

#### Added

- **Built-in Local Stdio MCP Server (`@agent-resume/mcp`)**: Bundled `packages/mcp` as a zero-dependency single-file runtime (`out/mcp-server.cjs`) inside the extension, exposing 6 read-only local query tools (`search_agent_resume`, `list_notes`, `read_note`, `list_sessions`, `get_session`, `list_projects`). Installed to `~/.agent-resume-panel/bin/agent-resume-mcp.cjs` on registration so it keeps working even when VS Code is closed and stays in sync across extension upgrades.
- **One-Click Multi-Agent MCP Setup & Agent Self-Install Prompt**: Added `Agent Resume: Configure Local MCP Server…` and a dedicated **Local MCP** section in Agent Resume Settings to register or unregister `agent-resume` across **Claude Code, Codex CLI, Antigravity, Cursor, OpenCode, Grok Build, Pi, Prime Agent, OMP, VS Code, and Gemini CLI**, plus a one-click **Copy Agent Install Prompt** action so any agent can configure itself.
- **MCP Service Catalog & Live Handshake Verification**: Added tool descriptions, per-client registration badges, and a **Verify MCP Registration** check in Settings that validates registered client configs and runs a live stdio JSON-RPC `initialize` / `tools/list` handshake.

### [2.21.0]

#### Added

- **Parallel 3-Column Full-Text Fuzzy Search (Sessions / ACP / Notes)**: Redesigned the Search panel into a persistent 3-column layout (Sessions | ACP Chats | Notes) with independent counts, scrolling, and pagination; added an incremental SQLite FTS5 `trigram` index (`search_index.db`) extracting pure user/assistant conversation text across JSONL providers, Antigravity `brain` logs, OpenCode SQLite, ACP threads, and Notes Markdown bodies, supporting CJK/English substring search, multi-term queries, `<3`-char fallback, metadata subsequence fuzzy matching, and highlighted body snippets, alongside a circular index-refresh button.
- **Project Shortcuts & Keyword-Filterable Dropdown**: Kept quick shortcut chips for All / favorited / recent projects and added a searchable project dropdown with keyword filtering and keyboard navigation.
- **In-Preview Keyword Find (`Ctrl+F` / `Cmd+F`)**: Added a search icon button and `Ctrl+F` / `Cmd+F` find bar to both the standalone Session Preview panel and the Search panel's preview modal, supporting match highlighting, counts, and next/previous navigation across Markdown and Raw modes.

#### Improved

- **Keep Search Panel Open & Open Results Beside**: Clicking a search result no longer closes the Search panel, and Notes now open in `ViewColumn.Beside` alongside Sessions and ACP chats.

### [2.20.0]

#### Added

- **Herdr Terminal Link/Unlink/Reveal Commands & Extension API**: Added `linkHerdrTerminal`, `unlinkHerdrTerminal`, and `revealInHerdrTerminal` session menu commands with `en`/`zh-cn`/`ja` localization; extended `AgentResumePanelApi` v1 with `linkSessionToTerminal` and `unlinkSessionFromTerminal` (sharing the runs-other-session guard and `forgetSession` semantics with `Herdr Core Bridge`), plus `updatedAt` on session summaries sorted most-recent-first; unlinking now writes an `alma.session.unlinked` tombstone to prevent resume-flag argv from resurrecting a removed link, while linking or live adoption clears it and writes the canonical 3-part `<provider>:id:<id>` label.

#### Fixed

- **Herdr Live Session Resolution & Idle Badge**: Re-reads the terminal's `tty` record on every match so `/new` in the same PTY no longer keeps the ended session's label; only adopts live terminals demonstrably running the session and refuses to link terminals running another session; clears all labels naming a session on unlink and renders a distinct `Herdr Idle` badge for idle live matches.
- **Preserve Session Timestamps on Rename**: Preserves file `mtime` and stamps rewritten summary/index/task metadata with the session's `updatedAt` instead of `Date.now()`; excludes title and `session_info` entries from last-activity timestamps in `sessionSync` and keys its text cache on both `ctime` and `mtime`.
- **Handoff Brief Resilience & Timeouts**: Retries transient transport failures in `chatCompletion` while preserving the underlying `cause`, honors `llm.requestTimeoutMs` (clamped 5s–600s), falls back to a deterministic brief containing the failure reason and a longer verbatim tail instead of aborting handoff, and translates empty-session errors.
- **ACP Chat Thinking Block Auto-Scroll**: Automatically scrolls the thinking block to keep the latest streamed content visible.

### [2.19.1]

#### Fixed

- **Broken README Doc Links on Extension Marketplaces**: Replaced relative doc and changelog links in `apps/extension/README.md` (including the Antigravity ACP policy & compliance section) with full GitHub `blob/develop` URLs so `vsce package` no longer rewrites them into 404 links on VS Code Marketplace / Open VSX, and updated the extension version badge in the README.

### [2.19.0]

#### Added

- **Background Auto-Rename with Deduplication**: Added `agentResume.llm.autoRenameBackground` to automatically rename unnamed sessions from the last 24 hours in the background after refresh or when a Herdr session becomes idle, with deduplication.
- **Auto-Create Herdr Space on New Session**: In `auto` mode, New Session commands now start in Herdr whenever local `herdr-core` is running; if no Space matches the project folder, a Space named after the folder is automatically created and attached.

#### Fixed

- **Herdr New Session Name Collisions**: Deduplicates live terminal names (e.g. `pi-new-2`) and retries without an explicit name on conflict so launching a second session for the same provider stays in Herdr instead of falling back to a plain VS Code terminal.

### [2.18.0]

#### Added

- **Global Current Project Filter Toggle**: Added a synchronized `Filter: Current Project` toggle button (`$(folder)` / `$(folder-active)`) across the Sessions, ACP Chats, GTD, and Notes view title bars (plus `agentResume.toggleCurrentProjectFilter`). Filters SQLite catalog queries and tree data by the open workspace folders (including nested subdirectories, symlinks, multi-root workspaces, and project-linked Library task notes) with live view description indicators and `en`/`zh-cn`/`ja` localization.

### [2.17.0]

#### Added

- **Antigravity (`agy`) ACP Support**: Added `agy` as an ACP Chat provider (default launch `agy acp`) across the ACP Chat panel, settings (`agentResume.acp.agents.agy.*`), editor title-bar new session (`acp:agy`), session catalog, and `en`/`zh-cn`/`ja` locales.
- **Antigravity ACP Policy & Compliance**: Keeps integration strictly within the thin-client boundary (unmodified `agy acp` over standard stdio, no OAuth extraction/proxying, ACP Handoff excluded for `agy`) and documents policy & compliance details in README and ACP Chat docs.

### [2.16.0]

#### Added

- **ACP Chat UI/UX Redesign**: Aligned with mainstream coding-agent chat workflows — centered thread layout, theme-aware official agent icons, collapsible Thinking/Reasoning block, structured Tool Calls timeline with clickable file locations, in-place Plan checklist updates, `/` slash-command autocomplete, code block & turn copy buttons, drag-and-drop image uploads with lightbox zoom, IME-safe composer, and smart auto-scroll.
- **Unified Multi-Agent Config Controls**: Normalized ACP `configOptions` (Model / Mode / Reasoning effort / Boolean toggles) alongside legacy `modes` / `models` without duplicating controls.
- **ACP Support in Editor New Session Provider**: Added `acp` (prompt for ACP agent) and direct `acp:codex`, `acp:claude`, `acp:grok`, `acp:opencode`, `acp:pi`, `acp:prime`, `acp:omp` choices to `agentResume.editorNewSessionProvider`.

#### Fixed

- **Pi ACP executable resolution & missing workspace fallback**: Resolve and pass `PI_ACP_PI_COMMAND`, validate working directories before spawn, and fall back gracefully to the matching workspace folder or home directory when a historical `projectPath` no longer exists.
- **Duplicate Thinking dropdown in Pi ACP**: Do not synthesize extra selectors from legacy `modes` / `models` shims when the agent already returns standard `configOptions`.

### [2.15.1]

#### Changed

- **Refined Session Manager & Search Sessions UI**: Unified card-based layout, rounded pill filters, theme-aware official agent SVG icons, improved list hierarchy, thin scrollbars, and responsive widths.

#### Fixed

- **Search Sessions title not refreshing after Auto Rename**: Include session `provider`/`id` in `titleUpdated` and update both the Search Sessions list state and preview modal title in place.

### [2.15.0]

#### Added

- **Official agent SVG icons**: Replaced placeholder codicons with official brand SVGs for Codex, Claude, Antigravity, Grok, OpenCode, Pi, Prime Agent, OMP, and Cursor (with light/dark theme pairs for monochrome marks) across Session, GTD, and ACP trees, ACP Chat panel tabs, and QuickPick menus.
- **Session preview Markdown/Raw toggle**: Added a Markdown/raw source view toggle in the session preview panel with refined preview layout.
- **Antigravity IDE local install script**: Added `pnpm run install:local-antigravity` and auto-detection of Antigravity IDE in `install:local`.

### [2.14.2]

#### Fixed

- **Herdr TUI input unresponsive after Reload**: Mark built-in Herdr Pseudoterminals as `isTransient: true` to prevent stale IDE ghost terminals, filter auto-restore to `state === "live"` terminals only, notify focus upon attach, and flush buffered early keystrokes.

### [2.14.1]

#### Fixed

- **New agent session from project context menu**: Sanitized terminal names passed to `herdr-core` (`hc`) so localized titles no longer fail RPC validation, and added automatic fallback to the integrated terminal if Herdr launch errors.
- **Localized OMP / Prime menu commands**: Added missing `zh-cn` and `ja` command declarations for `newOmpSession` and `newPrimeSession`.

### [2.14.0]

#### Added

- **Herdr integration & two-way bridge**: Live Herdr session status badges (`working` / `blocked` / `done` / `idle`), auto-resume in Herdr, new session & handoff via Herdr, Space name sync, and deep integration with **Herdr Core Bridge**.
- **LLM Assist auto fetch models**: Fetch available models from OpenAI-compatible `/models` endpoints in Settings (both on-demand button and automatic silent refresh when opening LLM settings or updating Base URL).
- **Window restoration on Reload**: Register `WebviewPanelSerializer` for Settings, Session Manager, Search Sessions, Session Preview, and ACP Chat panels, plus workspace-state persistence to reopen built-in Herdr terminals after VS Code Reload Window.

### [2.13.0]

#### Changed

- **VS Code extension focus**: Removed the retired Desktop client, its docs, and Desktop-only core modules; `@agent-resume/core` now has zero third-party runtime dependencies, reducing extension bundle size and complexity.

#### Removed

- **Read-only Reports calendar panel**: Removed the `Reports (read-only)` command and viewer panel that previously depended on the Desktop report database.

### [2.12.0]

#### Added

- **OMP Agent support**: sync `~/.omp/agent/sessions/**/*.jsonl` (filtering `parentSession` subagents and reading leading `title` entries), native `omp -r` terminal resume, ACP Chat via `omp acp`, CLI new session, handoff, and backup.
- **End-to-end SQL pagination**: sidebar tree views (Recent Sessions, Projects list, per-project sessions, GTD status groups, and Notes session lookup), Search Sessions, and Session Manager now load on demand via SQL `LIMIT / OFFSET` and aggregate queries instead of loading the entire catalog at once.
### [2.11.2]

#### Fixed

- **SQLite concurrent lock contention**: switched to the unified core SQLite execution engine with `-cmd ".timeout 15000"`, stdin piping, WAL mode (`PRAGMA journal_mode=WAL;`), and exponential backoff retries, resolving `Error: in prepare, database is locked (5)` during concurrent operations or Search Sessions.
- **Startup auto-sync**: deduplicated concurrent schema migrations and cached verified database paths during extension activation; added error recovery to ensure sessions always synchronize automatically on startup.

### [2.11.1]

#### Changed

- **License**: the project is now licensed under the GNU Affero General Public License v3.0 (`AGPL-3.0-only`).
- **Docs and feedback**: user docs and issues now live in the main repo under `docs/panel/`; extension `homepage` / `bugs` point at [lucacicii/agent-resume-panel](https://github.com/lucacicii/agent-resume-panel).

### [2.11.0]

#### Added

- **Prime Agent integration**: MCP tools (`session_search` / `session_list` / `session_read` / `session_read_transcript` / `session_set_gtd` / `session_resume` / `session_move` and session-scoped note tools) now accept `prime` as `provider`, so Prime Agent sessions can be searched, read, and migrated from Claude Code. The `New Prime Agent Session` command is now correctly wired into the command palette.
- **MCP project tidy & session move tools**: new project tidy and session move-to-folder tools.
- **Link-graph tools in core/MCP**: `link_graph_trace` and related tools are available via MCP within a project scope.

#### Improved

- **ACP command resolution**: GUI-launched VS Code (whose PATH lacks Homebrew / fnm / nvm etc.) now finds ACP commands such as `prime-agent`; a missing command fails fast with a clear error instead of a 60s timeout.
- **Claude session ownership**: sessions are attributed to the directory where they started, so `cd` into a subdirectory no longer misattributes ownership.

#### Fixed

- **Prime session recognition**: the MCP provider enum omitted `prime`, so Prime Agent sessions could not be retrieved from Claude Code; now fixed.
- **Handoff @file quoting**: handoff file paths containing spaces no longer produce a broken command.

### [2.10.0]

#### Added

- **Note GTD status**: set or clear GTD status from the Notes context menu; status labels now appear in the Notes tree and persist in the shared `note_gtd` catalog table instead of relying on `:::gtd` blocks inside note content.
- **Shared note-link storage**: catalog adds the `note_links` table as the storage base for parent/child project-note relationships.
- **Prime Agent support**: sync `~/.prime/agent/sessions/*.jsonl`, native `prime-agent --resume`, ACP Chat via `prime-agent --mode acp`, CLI new session / autonomous mode, handoff, and backup.

#### Improved

- **Reasoning-model LLM handling**: raised default token budgets for Summarize, Auto Rename, Handoff, and connection tests; explicit errors now surface when a reasoning model exhausts the budget via `reasoning_content` or `finish_reason=length`.
- **Handoff brief size**: `handoff.maxBriefTokens` default increased from 2500 to 4000.

#### Changed

- **Notes GTD data model**: extension and shared core now manage note GTD status through the `note_gtd` table.

### [2.9.0]

#### Added

- **ACP sessions indexed in the catalog**: ACP chat sessions now write into the shared catalog, so they are searchable in Sessions by metadata and support transcript preview, auto-rename, and auto-vectorization (previously excluded from these flows).
- **Shared ACP store with Agent Resume Desktop**: the extension reads/writes ACP sessions through the shared core store and watches `panelHome/acp` `.jsonl` files, refreshing the sidebar when Desktop creates or updates a session; the watcher rebuilds when `panelHome` changes.
- **LLM connection test**: validate model configuration and connectivity from Settings (shared core `testConnection`).

#### Changed

- **Codex ACP default adapter**: switched to the official `@agentclientprotocol/codex-acp` package (was `@zed-industries/codex-acp`); override via the ACP launch arguments.

#### Fixed

- **ACP session detection**: ACP is now identified only via the `chat` provider, so Codex and other CLI sessions are no longer misidentified as ACP.

### [2.8.1]

#### Fixed

- **Marketplace package missing Notes view**: `lucacicii.agent-resume-panel-v2` did not declare `agentResume.notes` under `contributes.views`, so VS Code logged *No view is registered with id: agentResume.notes* and omitted the Notes tab. Aligned with the Open VSX package (including `onView:agentResume.notes`).

### [2.8.0]

#### Added

- **Reports (read-only) viewer**: command **Agent Resume: Reports (read-only)** and a calendar action on the Sessions view title bar; three-pane layout (calendar · period sessions · digest Markdown) for digests produced by Desktop.
- Open existing **Session Preview** from the period session list; banner explains that generate / regenerate / edit / delete and scheduled vectorization remain **Agent Resume Desktop** only.
- Empty states when `desktop.db` or digests are missing; the extension never creates or writes the report database.

#### Docs

- README documents the read-only Reports surface and Desktop maintenance boundary.

### [2.7.0]

#### Added

- **Cursor CLI**: syncs sessions from `~/.cursor`, reads local transcript previews, and resumes in the integrated terminal with `cursor-agent --workspace <cwd> --resume <sessionId>`; new sessions and copied resume commands are supported.
- **Cursor IDE**: indexes local Composer session headers and their associated projects; clicking one opens that project in Cursor. Cursor does not expose a usable command-line chat-resume interface, so resume-command menus are unavailable.
- **Cursor identity**: Cursor CLI / IDE sessions use the Cursor icon in the Sessions and GTD trees.

### [2.6.13]

#### Added

- **GTD Done status**: mark sessions complete from the Sessions / GTD context menu; the GTD tree adds a collapsed Done group.
- **Search and Manager filters**: filter by Done and display its completion tag.

#### Changed

- Done is a human completion archive; Clear still means untriaged, and report AI or MCP writes never set Done automatically.

### [2.6.12]

#### Changed

- **Removed Alma provider support**: Alma sessions are no longer synced, previewed, or resumed; Alma-related settings are gone.
- **Purge Alma catalog rows on sync**: hard-deletes Alma `sessions` / satellite rows and Alma-only projects; mixed projects are kept.
- Prefer **Agent Resume Desktop ≥ 0.2.3** when sharing the same `panelHome` (shared core no longer syncs Alma).

### [2.6.11]

#### Fixed

- **Shared catalog projects schema**: Aligned with Desktop 0.2.2 (`project_id` / `portable_key`); migrates legacy `projects(project_path)` on startup and reconciles session ownership.
- **Project tree grouping**: Groups by logical project (`projectId` / portable key) so one repo is not split by absolute path variants.
- **Aliases and favorites**: Resolve aliases via portable key; favorites match by logical project.

#### Changed

- **Max Sessions default is now 10000** (max 50000) so the Projects tree can aggregate more history.
- When sharing `panelHome` with **Agent Resume Desktop ≥ 0.2.2**, install this extension build and **Reload Window**. Older extensions cannot read the migrated projects table (`no such column: project_path`).

### [2.6.10]

#### Added

- **Discord community**: README documentation & feedback section now includes a [Discord invite link](https://discord.gg/CG2esx7K7).

### [2.6.9]

#### Fixed

- **Extension details README/Changelog**: The VSIX again bundles `apps/extension/README.md` and `CHANGELOG.md`, restoring the **Details** and **Changelog** tabs for installed builds.
- **Local install**: Fixed `tsc: command not found` when running `npm run install:local` from VS Code tasks; added `scripts/run-tsc.mjs` and made the root install flow run `compile` before packaging.
- **VSIX packaging**: Isolated staging installs from the monorepo workspace, fixing missing `vsce` dependencies and secretlint module resolution.

#### Changed

- **Documentation ownership**: Extension README and Changelog now live under `apps/extension/`; update only those files before publishing.

### [2.6.8]

#### Improved

- **i18n coverage**: English, Simplified Chinese, and Japanese UI strings were audited against the zh-cn baseline and completed.
- **Auto rename**: Refined the LLM auto-rename prompt so the model labels sessions instead of answering questions found in the transcript; added post-processing to strip prefixes such as `Title:`.

#### Changed

- **UI languages trimmed**: **UI Language** now offers only English, Simplified Chinese, and Japanese; Korean, Spanish, French, German, Portuguese, Italian, and Russian locale catalogs were removed.
- **Extension locales isolated**: Extension locale files are separate from Agent Resume Desktop and contain extension UI keys only; unused i18n keys were pruned and `i18n:check` validation was tightened.

### [2.6.7]

#### Fixed

- **Extension activation failure**: Fixed VSIX packaging of the shared `@agent-resume/core` workspace dependency and removed a development-only relative import. Installed builds now activate and register all commands instead of reporting commands such as `agentResume.refresh` as `not found`.
- **Extension runtime isolation**: Added a lightweight Core entry point for the VS Code extension so it does not load the Desktop-only MCP dependency chain.
- **Open VSX build**: Dependency synchronization no longer runs the Desktop workspace Electron lifecycle script and now explicitly restores all workspace build dependencies, preventing `build:openvsx` failures from Electron postinstall or missing `@types/node`.

### [2.6.6]

#### Fixed

- **Sessions mistakenly hidden during sync**: Removed the **hide** option from `catalog.stalePolicy` (default is now **off**); sync no longer batch-marks sessions missing from the latest refresh as hidden. Manual **Remove from Panel** hides are unchanged. **purge** still optionally deletes stale catalog rows; legacy `hide` values are treated as **off**.
- **Duplicate resume terminals**: Resuming the same session again focuses the existing integrated terminal instead of opening another tab.

#### Added

- **Documentation and feedback**: **Agent Resume Settings** footer links to the user guide and **Report Issue**; extension `homepage` / `bugs` point to the standalone [agent-resume-panel-doc](https://github.com/lucacicii/agent-resume-panel-doc) repository.

#### Changed

- **Shared LLM config**: Extension LLM Assist (base URL, model, API key) aligns with `panelHome/settings.json` so Desktop and the extension can share one configuration.
- **LLM output language**: **LLM Assist → Output Language** adds **Auto** (follows **UI Language**), matching Desktop.

#### Docs

- Main repository README simplified; full user documentation lives in the doc repository.

### [2.6.5]

#### Changed

- **Codex resume**: **Resume in ChatGPT**, **Resume with… → ChatGPT**, and **New ChatGPT Session** now open the ChatGPT desktop app via `codex://threads/{id}` / `codex://threads/new?path=` deep links instead of the previous terminal / app launch path.
- **Codex IDE panel resume**: Experimental panel resume tries the ChatGPT deep link first.
- **Copy**: Menus and prompts renamed from “Codex App” to **ChatGPT** (all 10 UI languages).

### [2.6.4]

#### Changed

- **Notes title bar**: Filter / Clear filter / New / Import / Refresh / Open folder now match Sessions — icons only by default, localized titles on hover (UI Language still applies).

### [2.6.3]

- No functional changes.

### [2.6.2]

#### Added

- **Bulk import Markdown notes**: **Import Markdown…** on the Notes title bar and project/session nodes; multi-select `.md` files or pick a folder (top-level `.md` only).
- Imports copy into local `panelHome/notes/...`; filename collisions get `-2` / `-3`; sibling `{stem}.assets/` folders are copied when present, with relative links rewritten when needed.

### [2.6.1]

#### Added

- **Notes menu i18n**: Notes view context menu (Open / Rename / Delete / Reveal / Copy path / New) and related title-bar commands follow **UI Language** (same locale mechanism as Sessions menus).

#### Docs

- **README reorganized** for the four sidebar views and on-disk multi-note model (ZH/EN).
- **No cloud · pure local storage**: Clarifies the extension has **no cloud backend, accounts, or remote DB**; default data dir `~/.agent-resume-panel` (`catalog.db` / `notes/` / `acp/`); CLI transcripts remain in each agent’s native local storage.

### [2.6.0]

#### Added

- **Notes view**: New **Notes** tab under **Agent Resume**, grouped by **Projects** / **Sessions**; filter, refresh, create notes, and open the notes folder in the OS file manager.
- **Multiple notes per owner**: Each session or project can have many Markdown notes. New files are named `YYYY-MM-DD-NN.md` (local date + per-day sequence), e.g. `2026-07-08-01.md`.
- **Disk authority + catalog index**: Note bodies and assets live under `{panelHome}/notes/` as real files; `catalog.db` `notes` table stores associations, paths, and preview text only. Open md files in Finder, Obsidian, etc.
- **First-class assets**: Each note may have a `{stem}.assets/` folder. **Insert Image into Note** copies an image into assets and inserts a relative Markdown link (preview works).
- **Note actions**: Open, **rename** (syncs md, assets folder, and relative links), delete one note (and its assets), Reveal in OS, copy path, open notes root folder.
- **Automatic migration**: One-time export of 2.5.x `session_notes` / `project_notes` rows to disk md + index on first load after upgrade; legacy tables are kept, not deleted.

#### Changed

- **Open Note…** / **Open Project Note…**: Create if none; open directly if one; QuickPick if many.
- **Delete Notes** / **Delete Project Notes**: Delete all notes for that session or project (including assets) after confirmation.
- Sidebar **Note** marker means “at least one note”; full list is in the **Notes** view.
- Removed virtual `agentresume-note:` scheme; editing uses real `file:` paths.

#### Notes

- Back up the whole `panelHome` (`catalog.db` + `notes/`). Backing up only the database no longer includes note bodies.
- If an old virtual note tab is still open after upgrade, reopen the note from **Notes** or the context menu.

### [2.5.0]

#### Added

- **Session / project notes**: Each CLI session, ACP Chat session, and project folder can store one `note.md` body. Right-click **Open Note** / **Open Project Note** to edit in the VS Code Markdown editor (preview, `Cmd+S`, auto-save).
- **Menu access**: In **Sessions**, **GTD**, and **ACP Chats**, right-click a session for **Open Note** / **Delete Note**; right-click a project for **Open Project Note** / **Delete Project Note** (under **Show More** by default; pin in **Agent Resume Settings → Session Menu / Project Menu**).
- **Catalog persistence**: Notes live in `session_notes` and `project_notes` inside `catalog.db`, independent of agent native storage; back up `panelHome` to keep them.
- **Indicators**: Sessions and projects with note content show a **Note** marker in the sidebar description and tooltip.


### [2.4.0]

#### Added

- **GTD view**: New **GTD** sidebar tab grouping tagged CLI sessions by mutually exclusive status: `@inbox`, `@next`, `@waiting`, `@someday`, `@reference`.
- **Set GTD status**: Right-click a session in **Sessions** or **GTD** → **Show More** → **Set GTD Status…** (single-select QuickPick; clear option included). Each session belongs to at most one GTD bucket.
- **Catalog persistence**: Status stored in `session_gtd` inside `catalog.db`, independent of agent sync; main Sessions tree tooltip shows the current GTD status when set.
- **Search / Manager**: **Search Sessions** and **Session Manager** support GTD filters (all / untagged / each bucket), show GTD labels on rows, and match GTD status in text search.
- **ACP note**: ACP Chat sessions are not tagged (not in catalog).

### [2.3.2]

#### Added

- **Project alias**: Right-click a project folder under **Projects / Favorite Projects** in **Sessions** → **Show More** → **Set Project Alias…** (in Show More by default, like **New Claude Session**; move to the main menu via **Agent Resume Settings → Project Menu**). The alias appears after the folder name as `folder-name · alias`; session count stays in the description; tooltip shows alias and full path. Submit empty to clear.
- **Alias everywhere**: Recent Sessions, Search Sessions, Session Manager, and **ACP Chats** project labels use the same format; search matches aliases.
- **Persistence**: Aliases are stored in catalog SQLite (`projects` table, default `~/.agent-resume-panel/catalog.db`), keyed by `projectPath`; legacy `globalState` entries migrate on first launch. Native agent storage is unchanged.

### [2.3.1]

#### Fixed

- **Settings fail to save after in-place upgrade**: Without reloading the window, the Extension Host keeps the previous `package.json` contribution registry after an in-place upgrade, so saving UI language (and other newly registered settings) can fail with *not a registered configuration*. The extension now detects this when opening Settings or on save failure and shows a prompt (a full reinstall implicitly restarts the host, which is why reinstall appeared to work).

#### How to reload the window

After an in-place extension upgrade, you **must** reload the current VS Code / Cursor window once so new `package.json` configuration keys (such as `agentResume.uiLanguage`) take effect:

1. Press **`Cmd+Shift+P`** (macOS) or **`Ctrl+Shift+P`** (Windows / Linux) to open the **Command Palette**.
2. Type **`Reload Window`** or **`Developer: Reload Window`** (localized VS Code builds may show a translated title) and press Enter.
3. If the extension shows a yellow notification, you can also click **Reload Window** on that prompt — same effect as the command above.

> Note: the sidebar **Refresh** command only reloads session data; it does **not** replace Reload Window. Any change to `package.json` contributions (menus, commands, configuration) requires Reload Window.

### [2.3.0]

#### Added

- **UI Language**: **Agent Resume Settings → General** lets you choose the extension UI language (`auto` follows VS Code, or one of 10 languages), independent of the VS Code display language and **LLM Assist → Output Language**.
- **Localized UI**: Extension Host notifications and dialogs, Sessions / ACP Chats sidebar trees, Session / Project context menus, and Webviews (Settings, Session Preview, Search Sessions, Session Manager, ACP Chat) in `en`, `zh-cn`, `ja`, `ko`, `es`, `fr`, `de`, `pt-br`, `it`, and `ru`.
- **Native language names**: UI language dropdown options always show each language in its own name (e.g. **English**, **简体中文**); the Auto option still follows the current UI translation so users can recover after a mistaken selection.

#### Fixed

- **`agentResume.uiLanguage`**: Registered in `package.json` so saving UI language no longer fails with *not a registered configuration*.

#### Notes

- Command Palette titles and native VS Code Settings descriptions for this extension remain English (manifest strings load before extension activation).

### [2.2.1]

#### Added

- **LLM not configured hints**: Session Preview and Search Sessions preview show an explanatory banner with **Open LLM Settings** when no LLM API key is set; **Summarize**, **Auto Rename**, and **Hand Off** stay visible in a muted style (no longer fully hidden), and open **LLM Assist** when clicked.
- **API key visibility toggle**: The API Key field under **Agent Resume Settings → LLM Assist** has a show/hide password control (WeUI eye icons).

#### Changed

- After configuring the LLM API key or `agentResume.llm` settings, an open preview panel refreshes its buttons and hints automatically.

### [2.2.0]

#### Added

- **Hand off to another agent**: **Hand Off to Another Agent** submenu on **Sessions** and **ACP Chats** context menus with per-agent targets (Codex, Claude, Antigravity CLI, Grok Build, OpenCode, Pi); the current agent is hidden.
- **Handoff brief**: Structured handoff document generated via **Agent Resume Settings → LLM Assist** (goal, completed work, key decisions, files touched, constraints, blockers, next step) for the receiving agent.
- **Source-matched delivery**: CLI sessions hand off through the **CLI terminal** (launch command includes the initial prompt—inlined when short, file reference under `panelHome/handoffs/` when long); ACP chats hand off through **ACP Chat** (new chat with the handoff sent as the first message).
- **Preview / Search**: **Hand Off to…** button in the session preview overlay (QuickPick for the target agent).

#### Settings

- **Agent Resume Settings → Handoff**: `handoff.attachRecentVerbatim` (append recent verbatim turns), `handoff.maxBriefTokens` (brief output token limit).

### [2.1.3]

#### Added

- **Session Manager list summaries**: The **Title / Summary** column always shows one subtitle line under each title: LLM Summarize from the catalog (any language) when present, otherwise branch / model / message count / project path; long text ellipsizes within the column with full text on hover.
- **Search Sessions list summaries**: When an LLM summary exists, an extra summary line appears under the title; existing project / branch meta stays below it; summaries are searchable; the list updates immediately after Summarize in the preview overlay.

#### Changed

- Session Manager and Search Sessions load list summaries without requiring an LLM API key (using `agentResume.llm.outputLanguage` and catalog summaries from any language), merging in-memory summaries from the sidebar tree.

#### Fixed

- **Session Manager**: Loading could fail and summaries would not appear when no LLM API key was configured.

### [2.1.1]

#### Added

- **Summarize persisted in catalog**: LLM session summaries are stored in the Session Catalog SQLite database (`session_summary`, `session_summary_language`, `session_summary_at_ms` on `sessions`), as panel-side fields alongside `user_title`; catalog sync refresh does not overwrite them.
- **Sidebar hover summary**: Hovering a session in **Sessions** shows a **Summary** section in the tooltip when a summary exists for the current `agentResume.llm.outputLanguage`.
- **Legacy summary migration**: On first startup, Summarize entries previously kept in VS Code `globalState` are migrated into the catalog once.

#### Changed

- Summarize cache moved from `globalState` to the catalog DB; backing up `catalog.db` preserves summaries across extension reinstalls (language must still match).
- After Summarize, the sidebar tooltip updates immediately without a manual Refresh.

### [2.1.0]

#### Added

- **Session Catalog (SQLite)**: CLI session listings and panel state are indexed in a local SQLite database (default `~/.agent-resume-panel/catalog.db`, configurable via `agentResume.catalog.dbPath`). Conversation bodies remain in each agent's native storage; the catalog stores metadata and transcript **references**, with native reads on preview/export.
- **Session Manager**: Title-bar entry on **Sessions** to browse and filter large session sets; **Export** is only available here (metadata plus full transcripts read at export time).
- **Remove** on each **Search Sessions** row, matching sidebar **Remove from Panel** (catalog hide only).
- **Session Menu** settings and configurable session context menus (including **Remove from Panel**); **Sort Sessions** on project/session right-clicks (per-project sort memory).

#### Changed

- Refresh UPSERTs agent sessions into the catalog; `hidden` from remove-from-panel is not cleared automatically by sync.
- Removed **Export Catalog** from the **Sessions** title bar (export remains in Session Manager only).

#### Removed

- **Collapse Project** from project/session context menus.

### [2.0.2]

#### Fixed

- Codex ACP reconnect: prefer `session/load`, fall back to a new session on `Resource not found`; fixes `Failed to connect to codex agent: Resource not found`.
- ACP Chat re-subscribes to `session/update` after the session ID changes; fixes dropped Codex streams and `Agent returned an empty response`.

### [2.0.1]

#### Fixed

- Release builds no longer use `vsce package --no-dependencies`, so the VSIX includes ACP runtime deps such as `@agentclientprotocol/sdk`; fixes `Cannot find package '@agentclientprotocol/sdk'` and failed agent connections after install.

### [2.0.0]

#### Added

- **ACP Chat**: Chat panel rebuilt on the [Agent Client Protocol (ACP)](https://agentclientprotocol.com) for direct agent conversations beside the editor; legacy handoff stack removed.
- **ACP Chats** sidebar view: separate from **Sessions** (CLI history), each with its own refresh and management.
- Supported agents: Codex, Claude, Grok Build, OpenCode, Pi; launch commands and permissions configurable under **Agent Resume Settings → ACP Chat**.
- **Image upload**: Codex, Claude, OpenCode, and Pi support attach button and Ctrl/Cmd+V paste (up to 4 images per message, 5 MB each).
- Grok ACP defaults to the local `grok agent stdio` CLI.

#### Changed

- **Sessions** and the search panel no longer mix in ACP chat entries; new chats appear in **ACP Chats**.
- ACP data directory, permissions, and per-agent launch settings grouped under **ACP Chat** settings.


### [1.2.1]

#### Added

- **Project Menu** section in **Agent Resume Settings**: choose which actions appear on the main project context menu and **drag** to reorder; the right-click menu follows the saved order.
- Setting `agentResume.projectMenu.itemOrder`: stores the full display order for all configurable actions (including unchecked items under **Show More**).

#### Changed

- **Customize Project Menu** now opens **Agent Resume Settings → Project Menu** instead of a QuickPick dialog.
- Project right-click menu and **Show More** submenu order match the saved Settings configuration (**Open Folder** stays fixed at the top).

#### Fixed

- Restored the **session** context menu (Preview, Rename, Resume, etc.); project menu ordering no longer affects session items.
- Project menu `when` clauses now require `viewItem =~ /agentResume\.project/`, so project actions no longer appear on session right-clicks.

### [1.2.0]

#### Added

- **Agent Resume Settings** webview: gear icon on the Sessions view title bar; grouped settings for data paths, resume behavior, terminal, LLM Assist, and more.
- **LLM Assist**: OpenAI-compatible API (base URL, model, API key) with inline API key field in settings (stored in VS Code Secret Storage).
  - Preview Session: **Summarize** the current session (shown above messages; cached per session and output language).
  - Preview Session: **Auto Rename** generates a title and writes it back to native storage.
  - Sessions tree context menu: **Auto Rename Session** (no manual input).
  - Search Sessions preview overlay supports Summarize and Auto Rename as well.
- Setting `agentResume.llm.outputLanguage` (default English): output language for Summarize and Auto Rename (Chinese, Japanese, Korean, and 7 more).
- **Test Connection** uses the current form values (Save not required); errors include the actual request endpoint.

#### Changed

- LLM Assist settings include a tip to prefer fast, low-cost models (e.g. gpt-4o-mini, deepseek-chat).

### [1.1.90]

No changes.

### [1.1.20]

#### Added

- Setting `agentResume.showSubagentCodex` (default `false`): show or hide Codex subagent threads whose `source` field contains `subagent`.

#### Changed

- **Grok Build**: Ephemeral subagent shells with no title and at most one message are always hidden by default, so they no longer crowd out the `maxItems` display quota; `session_kind: subagent` sessions remain controlled by `agentResume.showSubagentGrok`.
- **Grok Build**: `summary.json` files are cached by mtime and read in parallel on refresh, making repeat refreshes noticeably faster.
- **Codex**: Subagent threads (`source` contains `subagent`) are filtered by default; enable `agentResume.showSubagentCodex` to show them.
- **Claude Code**: When a session has no first user-message title, the panel now uses the `aiTitle` field from `ai-title` rows.

### [1.1.18]

#### Added

- **Resume in Codex IDE Panel (Experimental)**: Attempt to resume Codex sessions in the Codex VS Code extension panel.
- Setting `agentResume.codexResumeMode`: `terminal` (default), `panel`, or `app`.
- Experimental kill switch `agentResume.codexIdePanelResume.enabled` to disable panel resume immediately.
- Implementation version `agentResume.codexIdePanelResume.implementationVersion` blocks panel resume when it no longer matches the built-in integration, making post-update fixes safer.
- **Resume with…** adds **Codex IDE Panel (Experimental)** for Codex sessions when the switch is on.

### [1.1.17]

#### Added

- **Resume in Claude Code Panel**: Resume Claude sessions in the Claude Code extension panel, not only in the integrated terminal.
- Choose Claude's default resume target in Settings: extension panel or integrated terminal (panel is the default).
- **Resume with…** adds **Claude Code Panel** for Claude sessions.


### [1.1.16]

#### Added

- **Resume** and **Resume with…** buttons in the Preview Session panel header (tree preview panel and Search Sessions preview overlay).
  - **Resume**: Resume in a VS Code integrated terminal (Alma sessions open in the Alma desktop app).
  - **Resume with…**: Choose VS Code integrated terminal or Ghostty; Codex sessions also support Codex App.
- Reordered Sessions tree context menu: Copy Resume Command → Open Folder and Resume → Open in Ghostty → Preview Session → Rename Session.

#### Changed

- Preview panels stay open after resuming, so you can keep reading the conversation.

### [1.1.15]

#### Added

- **Rename** button in the Preview Session panel header (tree context-menu panel and Search Sessions preview overlay).

#### Changed

- After a rename from the preview panel, the preview title and Sessions sidebar tree update without closing the panel.

### [1.1.14]

#### Added

- **Preview Session**: Read-only User/Assistant chat preview without resuming a session.
  - Tree context menu: **Preview Session** opens a standalone webview panel beside the editor.
  - Search Sessions: **Preview** action on each session row with an in-panel overlay.
  - Provider support: Codex, Claude, Antigravity CLI, Grok Build, OpenCode, Pi, and Alma (limited Antigravity support).
- **Search Sessions** webview panel: project filter chips at the top and a separate session list below.
- **Rename Session**: Write session titles back to each agent's native storage (Codex, Claude, Antigravity, Grok, OpenCode, Pi, and Alma).
  - Available from the tree context menu and Search Sessions row actions; other terminals pick up renamed titles on resume.

#### Changed

- README and extension description updated for search, rename, and preview workflows.
