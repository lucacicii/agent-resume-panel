# Local MCP Server

Languages: [English](#english) | [简体中文](#简体中文)

Expose your local **Agent Resume Panel** notes, GTD tasks, indexed coding sessions, and conversation transcripts to any MCP-compatible AI client on your machine — **100% local, zero cloud**, working even when VS Code is closed.

---

## English

### Why Use Local MCP? (Example Prompts)

Once enabled, any MCP-compatible coding agent on your machine can query your local **Agent Resume Panel** workspace directly — without copying and pasting transcripts or notes manually:

- **Recall past fixes across tools**: *"Search my Agent Resume sessions for how I fixed the SQLite migration lock in Codex or Claude."*
- **Pick up GTD work immediately**: *"List my `@next` GTD tasks and read any linked notes for this project."*
- **Onboard an agent to project context**: *"Read the project notes and latest conversation transcript for `my-repo` before drafting the implementation plan."*

All **query tools** are **local-first and read-only**. The **write / update / import**, **archive / unarchive**, and **note directory** tools are non-destructive — they update Agent Resume Panel's `notes/` and `catalog.db` (and sync `search_index.db` if present), never hard-delete notes or directories, and never modify or delete native coding-agent transcripts or files, working even when VS Code is closed.

### Supported Clients

One-click registration from **Agent Resume Settings → Local MCP** or the Command Palette (`Agent Resume: Configure Local MCP Server…`) covers all coding agents supported by Agent Resume Panel plus VS Code / Gemini CLI:

- **Claude Code** (`~/.claude.json`)
- **Codex CLI** (`~/.codex/config.toml`)
- **Antigravity** (`~/.gemini/config/mcp_config.json`)
- **Cursor** (`~/.cursor/mcp.json`)
- **OpenCode** (`~/.config/opencode/opencode.json`)
- **Grok Build** (`~/.grok/config.toml`)
- **Pi** (`~/.pi/agent/mcp.json`)
- **Prime Agent** (`~/.prime/agent/settings.json`)
- **OMP** (`~/.omp/agent/mcp.json`)
- **Alma** (`~/.config/alma/mcp.json`)
- **VS Code** (User `mcp.json`)
- **Gemini CLI** (`~/.gemini/settings.json`)

You can also copy ready-to-paste JSON / TOML snippets or copy a **Self-Install Prompt** to let your agent configure itself.

### Quick Setup

1. Open **Agent Resume Settings** (`Agent Resume: Agent Resume Settings`) and switch to **Local MCP**, or run **`Agent Resume: Configure Local MCP Server…`** from the Command Palette.
2. Choose **Register / Update Local Clients…** and select the clients you want to configure.
3. Pick **Built-in Local MCP Runtime** (recommended). The extension installs a self-contained runtime to `~/.agent-resume-panel/bin/agent-resume-mcp.cjs` and writes the `agent-resume` MCP entry into each selected client config.
4. Restart or reload the target AI client if needed.

### Proactive Recall Hook

MCP tools are passive: the model only calls them when it remembers to. For clients with user-prompt hooks, the extension can additionally inject a small **pointer card** before each prompt:

- **Read-only, rarity-gated injection**: the hook skips slash commands, extracts a few terms from the prompt, and runs a dedicated FTS-only read-only query with a 200 ms SQLite busy timeout (no body `LIKE` scans, no fuzzy fallback, no index writes). A term is usable only if it exists in at most 5 sessions; injection requires either a very rare term (≤2 sessions), at least 2 rare terms, or an explicit recall cue with 1 rare term. Same-working-directory sessions win ties, and at most **3** hits (≤120-character excerpts) are injected, wrapped in `<agent-resume-recall>` with title, project, turn count, and body size. It always exits silently on errors or misses.
- **Original transcript required**: the injected card only points at candidate sessions; the agent must call `get_session` before quoting or relying on a conclusion. Hits exclude the current session (matching by provider + session ID).
- **Setup**: run **`Agent Resume: Configure Recall Hook…`** from the Command Palette or click **Configure Recall Hook…** in **Agent Resume Settings → Local MCP**. Registration installs `~/.agent-resume-panel/bin/agent-resume-hook.cjs` and a `UserPromptSubmit` hook into each selected client's settings; if that client's MCP server is not registered yet, it is registered automatically. Unregistering removes only entries containing the `--agent-resume-hook` marker and preserves your own hooks.
- **Plugin-declared & multi-protocol**: Claude Code, Codex CLI, Grok Build, Antigravity, OpenCode, Pi, OMP, and Alma declare their recall hook in their built-in plugin manifests, and Gemini CLI is included as a built-in client. External agent plugins can declare a `hook` section in `manifest.json` (`format`, `event`, `configPath`, plus optional `clientId`, `label`, `detectPaths`, `order`). Supported formats:
  - `json-claude-settings`: Claude Code (`~/.claude/settings.json`), Codex CLI (`~/.codex/hooks.json`), Grok Build (`~/.grok/hooks/agent-resume-recall.json`), Gemini CLI (`~/.gemini/settings.json`, event `BeforeAgent` with `matcher: "*"`).
  - `json-mcode-hooks`: MiniMax Code (`~/.minimax/hooks.json`; writes top-level `"enabled": true`, `timeout: 5`, mode `0600`).
  - `json-agy-hooks`: Antigravity (`~/.gemini/config/hooks.json`, event `PreInvocation`, deduplicated per `(conversationId, lastUserInput)`).
  - `json-alma-hooks`: Alma (`~/.config/alma/hooks.json`, event `chat.message.willSend`, `matcher: ".*"`, `timeout: 10000`, prepends card to `updatedInput.content`).
  - `pi-extension`: Pi (`~/.pi/agent/extensions/agent-resume-recall.ts`) and OMP (`~/.omp/agent/extensions/agent-resume-recall.ts`) managed `before_agent_start` extensions.
  - `opencode-plugin`: OpenCode (`~/.config/opencode/plugins/agent-resume-recall.js`) managed `chat.message` plugin appending a `synthetic: true` text part.
  - Not configured: Cursor (`beforeSubmitPrompt` cannot inject context), Prime Agent (prompt hook contract unverified locally).

### Let an Agent Install & Configure Itself (Prompt)

Click **Copy Agent Install Prompt** in **Agent Resume Settings → Local MCP** (or in **`Agent Resume: Configure Local MCP Server…`**). The extension automatically ensures `~/.agent-resume-panel/bin/agent-resume-mcp.cjs` is up to date, puts a complete prompt containing your exact runtime command and all client config schemas into your clipboard, and lets you paste it directly into any coding agent so it configures itself safely.

> **Works with VS Code closed**  
> Each client launches `agent-resume-mcp.cjs` as an independent local stdio process reading `~/.agent-resume-panel/`. Closing VS Code does not stop MCP queries.

> **Uninstall / Cleanup**  
> Run **`Agent Resume: Configure Local MCP Server…` → `Unregister from Clients…`** to cleanly remove the `agent-resume` entry from selected clients (and remove `~/.agent-resume-panel/bin/agent-resume-mcp.cjs` once no clients remain registered).

### Available MCP Tools

| Tool | Purpose |
|------|---------|
| `search_agent_resume` | Full-text and fuzzy search across sessions, ACP chats, and notes/tasks |
| `list_notes` | List notes or GTD tasks filtered by scope (`library` / `project` / `session`), `relDir`, `projectId`/`projectPath`, session, creation/update time (`createdSince`/`createdUntil`, `sortBy`), `archiveScope`, or GTD status |
| `read_note` | Read full Markdown content, parsed frontmatter, and parent/child note links |
| `create_note` | Create a new Markdown note in `library`, a project, a session, an existing `relDir`, or as a linked child under a project note or task |
| `create_task` | Create a library-scoped task note (`work: true`) with structured task frontmatter and a `task-knowledge` region |
| `update_note` | Update a note or task's body (`replace` / `append` / `patch`), title, filename, task fields, or GTD status with optional optimistic concurrency (`expectedUpdatedAtMs`) |
| `move_note` | Relocate a note (and its `.assets` folder) to another directory or project (`projectId`/`projectPath`/`relDir`), auto-creating missing target directories |
| `set_note_parent` | Link a note under a parent project note or task, or pass `null` to unlink |
| `import_notes` | Import one or more local `.md` files (and sibling `.assets` folders) into a target note directory |
| `list_note_directories` | List note directories (project folders, session folders, and custom nested subdirectories) with `archiveScope` |
| `create_note_directory` | Create a custom nested subdirectory under `library`, a project, a session, or an existing `parentRelDir` |
| `rename_note_directory` | Rename a custom nested note subdirectory and update all indexed notes inside it |
| `archive_note` | Archive one or more notes by `noteId` without deleting Markdown files on disk |
| `unarchive_note` | Restore archived notes (and any archived ancestor note directories) back to active lists |
| `archive_note_directory` | Archive a note directory and its nested subdirectories and notes without deleting files on disk |
| `unarchive_note_directory` | Restore an archived note directory along with its archived ancestors, subdirectories, and notes |
| `list_sessions` | List indexed sessions filtered by provider, project, GTD status, keywords, or `archiveScope` (`active` / `archived` / `all`) |
| `get_session` | Get session metadata, linked notes, and conversation transcript text |
| `list_projects` | List indexed projects, aliases, and session counts with optional `archiveScope` (`active` / `archived` / `all`) |
| `archive_session` | Archive one or more sessions in the panel catalog without deleting native agent transcripts |
| `unarchive_session` | Restore archived sessions (and any archived parent project) back to active lists |
| `archive_project` | Archive an indexed project and its sessions cleanly (auto-unarchives if a new session starts in that directory) |
| `unarchive_project` | Restore an archived project and optionally its archived sessions (`restoreSessions`, default `true`) |
| `update_session_metadata` | Update a session's custom display title (`userTitle`) and/or summary in `catalog.db` without touching native transcripts |
| `update_project` | Update an indexed project's display alias and/or pinned state |
| `set_session_gtd_status` | Set a GTD status (`inbox` / `next` / `waiting` / `someday` / `reference` / `done`) on one or more CLI sessions |
| `clear_session_gtd_status` | Clear GTD status tags on specific sessions or in bulk by `status` (e.g. `done`, with optional `projectPath`) |
| `set_note_gtd_status` | Set a GTD status (`inbox` / `next` / `waiting` / `someday` / `reference` / `done`) on one or more notes by `noteId` |
| `clear_note_gtd_status` | Clear GTD status tags on specific notes (`noteId` / `noteIds`) or in bulk by `status` (e.g. `done`) |

---

## 简体中文

通过本地 **stdio MCP**，把你本机 **Agent Resume Panel** 中的笔记、GTD 任务、各工具历史会话与对话内容开放给支持 MCP 的 AI 客户端使用——**纯本地运行、不经云端**，且 **关闭 VS Code 后依然可用**。

### 为什么启用本地 MCP？（典型提问示例）

启用后，本机任意支持 MCP 的编码 Agent 都能直接检索你在 **Agent Resume Panel** 中积累的上下文，无需反复手动复制对话记录或笔记：

- **跨工具召回历史解法**：*“去 Agent Resume 里搜一下我之前在 Codex 或 Claude 里是怎么解决 SQLite 锁问题的。”*
- **直接承接 GTD 待办**：*“列出我当前项目的 `@next` GTD 任务，并读取关联笔记。”*
- **快速对齐项目背景**：*“先读取这个项目的笔记和最近一次对话内容，再帮我制定改动方案。”*

所有**查询类工具**均为**纯本地只读**；**写入 / 更新 / 导入**、**归档 / 恢复**与**目录管理**工具均为非破坏性操作，仅更新 Agent Resume Panel 的 `notes/` 与 `catalog.db`（并同步已存在的 `search_index.db`），**不提供物理删除能力，也绝不修改或删除任何原生会话文件**，且同样不依赖 VS Code 处于打开状态。

### 支持的客户端

在 **Agent Resume 设置 → 本地 MCP** 或命令面板运行 **`Agent Resume: Configure Local MCP Server…`**，支持一键写入或移除 Agent Resume Panel 适配的全部 Agent 及编辑器配置：

- **Claude Code**（`~/.claude.json`）
- **Codex CLI**（`~/.codex/config.toml`）
- **Antigravity**（`~/.gemini/config/mcp_config.json`）
- **Cursor**（`~/.cursor/mcp.json`）
- **OpenCode**（`~/.config/opencode/opencode.json`）
- **Grok Build**（`~/.grok/config.toml`）
- **Pi**（`~/.pi/agent/mcp.json`）
- **Prime Agent**（`~/.prime/agent/settings.json`）
- **OMP**（`~/.omp/agent/mcp.json`）
- **Alma**（`~/.config/alma/mcp.json`）
- **VS Code**（User `mcp.json`）
- **Gemini CLI**（`~/.gemini/settings.json`）

同时也支持直接复制 JSON / TOML 配置片段，或一键复制 **Agent 自主安装提示词**。

### 快速配置

1. 打开 **Agent Resume 设置**并切换到左侧 **本地 MCP**，或在命令面板运行 **`Agent Resume: Configure Local MCP Server…`**。
2. 选择 **注册 / 更新本地客户端…** 并勾选需要接入的客户端。
3. 选择 **内置本地 MCP 运行时**（推荐）：扩展会把单文件运行时释放到 `~/.agent-resume-panel/bin/agent-resume-mcp.cjs`，并自动按各客户端规范增量写入配置。
4. 按目标客户端要求重启或重载 MCP 连接即可使用。

### 主动召回 Hook

MCP 工具是被动的，只有模型想起来调用时才会检索。对于支持 user-prompt hook 的客户端，扩展可以在每次提问前额外注入一张轻量**线索卡**：

- **只读、稀有度门控注入**：Hook 会跳过 slash 命令，从提问中提取少量关键词，并执行独立的只读纯 FTS 查询（SQLite busy_timeout 200ms；不扫 body 的 `LIKE`、不做 fuzzy 兜底、不写索引）。只有出现在至多 5 个会话中的词才算有效；触发注入需要至少一个极稀有词（≤2 个会话）、至少两个稀有词，或存在明确回忆提示且命中一个稀有词。同一工作目录的会话在排序中优先，最多注入 **3** 条历史会话线索（每条 ≤120 字符摘录），并用 `<agent-resume-recall>` 包裹，附带标题、项目、轮次与原文大小。出错或无命中时静默退出。
- **必须读取原文**：线索卡只是候选会话指针；回答、引用或复述前必须先调用 `get_session` 读取原文。结果会按 provider + session ID 排除当前会话。
- **配置方式**：在命令面板运行 **`Agent Resume: Configure Recall Hook…`**，或在 **Agent Resume 设置 → 本地 MCP** 点击 **配置召回 Hook…**。注册会安装 `~/.agent-resume-panel/bin/agent-resume-hook.cjs`，并向所选客户端的设置写入 `UserPromptSubmit` hook；若该客户端尚未注册 MCP，会自动补注册。注销只移除包含 `--agent-resume-hook` 标记的条目，保留用户自己的 hook。
- **插件式扩展与多协议支持**：Claude Code、Codex CLI、Grok Build、Antigravity、OpenCode、Pi、OMP、Alma 已在内置插件 manifest 中声明召回 hook，Gemini CLI 也作为内置客户端支持；外部 Agent 插件可在 `manifest.json` 的 `hook` 段声明（`format`、`event`、`configPath`，以及可选的 `clientId`、`label`、`detectPaths`、`order`）。当前支持的格式：
  - `json-claude-settings`：Claude Code（`~/.claude/settings.json`）、Codex CLI（`~/.codex/hooks.json`）、Grok Build（`~/.grok/hooks/agent-resume-recall.json`）、Gemini CLI（`~/.gemini/settings.json`，事件 `BeforeAgent`，`matcher: "*"`）。
  - `json-mcode-hooks`：MiniMax Code（`~/.minimax/hooks.json`，写入顶层 `"enabled": true`、`timeout: 5`、权限 `0600`）。
  - `json-agy-hooks`：Antigravity（`~/.gemini/config/hooks.json`，事件 `PreInvocation`，按 `(conversationId, lastUserInput)` 去重）。
  - `json-alma-hooks`：Alma（`~/.config/alma/hooks.json`，事件 `chat.message.willSend`，`matcher: ".*"`、`timeout: 10000`，将线索卡前置到 `updatedInput.content`）。
  - `pi-extension`：Pi（`~/.pi/agent/extensions/agent-resume-recall.ts`）与 OMP（`~/.omp/agent/extensions/agent-resume-recall.ts`）受管 `before_agent_start` 扩展。
  - `opencode-plugin`：OpenCode（`~/.config/opencode/plugins/agent-resume-recall.js`）受管 `chat.message` 插件，追加 `synthetic: true` 文本 part。
  - 暂不接入：Cursor（`beforeSubmitPrompt` 不支持注入上下文）、Prime Agent（本机未验证 `before_agent_start` 契约）。

### 复制提示词让 Agent 自主安装

在 **Agent Resume 设置 → 本地 MCP** 点击 **「复制 Agent 安装提示词」**（或在命令菜单选择 **「复制 Agent 自主安装提示词…」**）：扩展会自动把内置运行时释放到 `~/.agent-resume-panel/bin/agent-resume-mcp.cjs`，并将包含你本机真实可执行路径与各客户端配置规范的完整提示词复制到剪贴板。直接粘贴发给任意 Agent，它就会自行检查、合并配置并验证。

> **关闭 VS Code 后也能用**  
> 客户端通过独立的本地 stdio 进程启动 `agent-resume-mcp.cjs`，直接读取 `~/.agent-resume-panel/` 下的索引与笔记文件，不依赖 VS Code 处于打开状态。

> **注销与清理**  
> 在 **`Agent Resume: Configure Local MCP Server…` → `从客户端注销 MCP…`** 中可一键从指定客户端移除 `agent-resume` 条目；当所有客户端都注销后，扩展会自动清理本地释放的运行时文件。

### 提供的 MCP 工具

| 工具名 | 说明 |
|--------|------|
| `search_agent_resume` | 跨会话、ACP 对话与笔记/任务的全文及模糊搜索 |
| `list_notes` | 按范围（独立/项目/会话）、`relDir`、`projectId`/项目路径、会话、创建/更新时间（`createdSince`/`createdUntil`、`sortBy`）、`archiveScope` 或 GTD 状态列出笔记或任务 |
| `read_note` | 读取指定笔记的完整 Markdown 正文、Frontmatter 与父子关联链接 |
| `create_note` | 在笔记库、项目、会话、已有 `relDir` 下创建新笔记，或直接创建挂在项目笔记/任务下的关联子笔记 |
| `create_task` | 创建任务笔记（`work: true`），自动维护结构化 Frontmatter、文件名同步与 `task-knowledge` 知识区 |
| `update_note` | 更新笔记或任务的正文（`replace` / `append` / `patch`）、标题、文件名、任务字段或 GTD 状态，支持 `expectedUpdatedAtMs` 并发校验 |
| `move_note` | 将笔记（及 `.assets` 目录）移动到其他目录或项目（支持 `projectId`/`projectPath`/`relDir`），目标目录不存在时自动创建 |
| `set_note_parent` | 为笔记设置父项目笔记/任务关联，或传 `null` 解除关联 |
| `import_notes` | 将本地一个或多个 `.md` 文件（及同级 `.assets` 目录）导入到指定笔记目录 |
| `list_note_directories` | 列出笔记目录（项目目录、会话目录及自定义嵌套子目录）与归档状态 |
| `create_note_directory` | 在笔记库、项目、会话或已有目录下创建自定义嵌套子目录 |
| `rename_note_directory` | 重命名自定义嵌套子目录，并同步更新其下所有已索引笔记的路径 |
| `archive_note` | 按 `noteId` 归档单篇或批量笔记，不删除磁盘 Markdown 文件 |
| `unarchive_note` | 取消归档单篇或批量笔记（若祖先目录处于归档状态会联动恢复） |
| `archive_note_directory` | 归档笔记目录及其子目录和现有笔记，不删除磁盘文件 |
| `unarchive_note_directory` | 恢复已归档笔记目录及其祖先目录、子目录与目录内笔记 |
| `list_sessions` | 按 Provider、项目、GTD 状态、关键字或 `archiveScope`（`active` / `archived` / `all`）筛选已索引会话 |
| `get_session` | 获取单个会话的元数据、关联笔记及对话转录内容 |
| `list_projects` | 列出已索引项目、别名与会话统计，支持按 `archiveScope`（`active` / `archived` / `all`）筛选 |
| `archive_session` | 将指定单条或批量会话在面板目录中归档隐藏，绝不删除磁盘原生对话记录 |
| `unarchive_session` | 取消归档指定单条或批量会话（若所属项目处于归档状态会联动恢复） |
| `archive_project` | 归档已索引项目及其会话（后续同一目录新增会话时会自动取消项目归档） |
| `unarchive_project` | 恢复已归档项目，并可选是否连带恢复其下已归档会话（`restoreSessions`，默认 `true`） |
| `update_session_metadata` | 更新会话在面板目录中的自定义标题（`userTitle`）与摘要，不修改原生会话文件 |
| `update_project` | 更新已索引项目的显示别名（`alias`）或置顶状态（`pinned`） |
| `set_session_gtd_status` | 为单条或批量 CLI 会话设置 GTD 状态（`inbox` / `next` / `waiting` / `someday` / `reference` / `done`） |
| `clear_session_gtd_status` | 清除指定会话的 GTD 状态，或按 `status` 批量清除（如清空 `done`，支持可选 `projectPath` 过滤） |
| `set_note_gtd_status` | 按 `noteId` 为单篇或批量笔记设置 GTD 状态（`inbox` / `next` / `waiting` / `someday` / `reference` / `done`） |
| `clear_note_gtd_status` | 清除指定笔记（`noteId` / `noteIds`）的 GTD 状态，或按 `status` 批量清除（如清空 `done`） |
