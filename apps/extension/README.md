# Agent Resume Panel

**Local-First AI Coding Agent Session History, ACP Chat, GTD, Markdown Notes & Local MCP Server for VS Code / VSCodium / Cursor**

[![VS Code Marketplace](https://img.shields.io/visual-studio-marketplace/v/lucacicii.agent-resume-panel-v2?label=VS%20Code%20Marketplace&color=007acc)](https://marketplace.visualstudio.com/items?itemName=lucacicii.agent-resume-panel-v2)
[![Open VSX Version](https://img.shields.io/open-vsx/v/wuzhengzhe/agent-resume-panel?label=Open%20VSX&color=3b82f6)](https://open-vsx.org/extension/wuzhengzhe/agent-resume-panel)
[![Open VSX Downloads](https://img.shields.io/open-vsx/dt/wuzhengzhe/agent-resume-panel?label=Downloads&color=10b981)](https://open-vsx.org/extension/wuzhengzhe/agent-resume-panel)
[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](https://github.com/lucacicii/agent-resume-panel/blob/develop/LICENSE)

Languages: [English](#english) | [简体中文](#简体中文)

Browse, search, and resume **Claude Code / Codex / Antigravity (`agy`) / Cursor CLI / OpenCode / OMP / Pi / Prime Agent / Grok Build / Alma** sessions from a unified VS Code / VSCodium sidebar — with a built-in **High-Performance GPU Webview Terminal** (`restty` / `libghostty-vt` WASM + Kitty graphics), **ACP Chat**, **GTD** task tagging, **multi-note Markdown**, **Local MCP Server**, and LLM Summarize / Auto-Rename / Handoff assist. **Cursor IDE** composer sessions are indexed as metadata and open their recorded project in Cursor.

| | Link |
|---|---|
| **Install** | [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=lucacicii.agent-resume-panel-v2) |
| **Docs** | [docs/panel](https://github.com/lucacicii/agent-resume-panel/blob/develop/docs/panel/README.md) |

Extension version: **2.41.0** · [Changelog](https://github.com/lucacicii/agent-resume-panel/blob/develop/apps/extension/CHANGELOG.md)

> **No cloud · Local-first**  
> Session index, notes, and ACP chats are stored on your machine under **`~/.agent-resume-panel`**.  
> Optional LLM Assist only contacts a third-party API you configure.

---

## English

### Features

| Feature | Description |
|---------|-------------|
| **Sessions** | Recent / Favorites / Projects; click to resume |
| **ACP Chats** | In-editor chat via [ACP](https://agentclientprotocol.com) |
| **GTD** | `@inbox` / `@next` / `@waiting` / `@someday` / `@reference` on CLI sessions and notes |
| **Notes** | Multiple Markdown notes per session or project |
| **Search / Manager** | Filter, bulk browse, Export backup |
| **LLM Assist** | Summarize, Auto Rename, Handoff Brief (optional API) |
| **Local MCP** | One-click stdio MCP setup for 12 clients including Claude Code, Codex, Cursor, Alma, VS Code, and Antigravity ([MCP guide](https://github.com/lucacicii/agent-resume-panel/blob/develop/docs/panel/mcp.md)) |
| **Resume targets** | Native Terminal, GPU Webview Terminal (`restty` / Kitty graphics), Claude/Codex panels, Ghostty, Codex App, Herdr (`Herdr Core Bridge`) |
| **GPU Webview Terminal** | Multi-tab WebGPU/WebGL2 + `libghostty-vt` WASM terminal in Editor Beside or Bottom Panel (works with or without Herdr); live font/theme/renderer settings and one-click switch to Native |
| **Prime Agent** | Prime Agent CLI sync, preview, `prime-agent --resume` terminal resume, and ACP Chat via `prime-agent --mode acp` |
| **OMP** | OMP CLI sync (`~/.omp/agent/sessions`), preview, `omp -r` terminal resume, and ACP Chat via `omp acp` |
| **Antigravity** | Antigravity CLI sync, preview, terminal resume, and compliant thin-client ACP Chat via unmodified `agy acp` (see [ACP Chat docs](https://github.com/lucacicii/agent-resume-panel/blob/develop/docs/panel/acp-chat.md#antigravity-acp-policy--compliance)) |
| **Cursor** | Cursor CLI sync, preview, terminal resume, and copied `cursor-agent` command; Cursor IDE composer headers open the recorded project (command resume is not available) |
| **Alma** | Alma SQLite sync (`chat_threads.db`), full-text search, preview (with reasoning), native rename, REST API thread open & Handoff, and `~/.config/alma/mcp.json` MCP setup |

### Built-in High-Performance GPU Webview Terminal (WebGPU / WebGL2 + Kitty Graphics)

Run your CLI coding agents right inside VS Code / VSCodium without `xterm.js` rendering bottlenecks or broken inline images — **available both with and without Herdr**, and coexisting seamlessly alongside VS Code's native terminal:

- **Ghostty-Core WASM + GPU Rendering**: Powered by `restty` (`libghostty-vt` compiled to WebAssembly) with **WebGPU** and automatic **WebGL2** fallback, true `em` font sizing, programming ligatures, and offline local monospace + CJK font discovery.
- **Kitty Graphics Protocol Support**: Render crisp inline true-color images directly inside the terminal grid, including safe local file-transfer rewriting for CLI image tools.
- **Unified Multi-Tab Layout (`Editor Beside` & `Bottom Panel`)**: Switch between sessions in milliseconds inside a single `Agent Terminal` multi-tab container — either beside your code (`editorBeside`) or docked in the bottom `Agent Terminal` panel (`panel`). Inactive tabs automatically pause GPU frames, with bounded-context hibernation so opening many sessions stays lightweight.
- **Native Coexistence & Zero Native-Addon Friction**: Switch freely between Native PTY and GPU Webview via **Settings → Terminal** (`agentResume.resumeTerminal` / `agentResume.herdrResumeDisplay`), click **Switch to Native** on any tab at any time, and enjoy live hot-reload for Font Size, Font Family / local font file, GPU Renderer, Ligatures, and Font Hinting (`Cmd/Ctrl+F` search & `Cmd/Ctrl + = / - / 0` zoom built in).

### Local MCP Server — Shared Memory Across Coding Agents

Give Claude Code, Codex CLI, Cursor, Antigravity, OpenCode, Alma, and other MCP clients instant read-only access to your local **Agent Resume Panel** knowledge base — **100% local, zero cloud, works even when VS Code is closed**:

- **Cross-agent session recall**: Ask one agent to search what you solved in another CLI yesterday (`search_agent_resume`, `list_sessions`, `get_session`).
- **Live GTD & note context**: Let your agent read your `@next` tasks and project architecture Markdown notes before coding (`list_notes`, `read_note`, `list_projects`).
- **1-minute setup**: Open **Agent Resume Settings → Local MCP** (or run `Agent Resume: Configure Local MCP Server…`) to register clients in one click, or click **Copy Agent Install Prompt** so your agent configures itself.

Example prompts you can try right after enabling Local MCP:
- *"Search my Agent Resume history for how we fixed the auth token refresh bug last week."*
- *"List my `@next` GTD tasks and related project notes for the current repository."*
- *"Read the latest session transcript and linked notes for this project before proposing changes."*

### Works Together with Herdr Core Bridge

Pair **Agent Resume Panel** with **[Herdr Core Bridge](https://github.com/lucacicii/herdr-bridge)** ([Marketplace](https://marketplace.visualstudio.com/items?itemName=lucacicii.herdr-core-bridge) · [Open VSX](https://open-vsx.org/extension/lucacicii/herdr-core-bridge)) to connect **session history, GTD & knowledge** with **live `herdr-core` (`hc`) terminals, SSH machines & Herdr Spaces**:

- **Live Status Badges & Seamless Resume**: View live Herdr states (`working` / `needs you` / `done` / `idle`) in Agent Resume Panel, auto-resume Herdr-tracked sessions through Herdr Core Bridge, insert note `@path` references into any open agent session's input (ACP chat or VS Code terminal; press Enter to send), and sync project aliases to Herdr Space names.
- **Readable Dynamic Session Titles**: Herdr Core Bridge displays matched Agent Resume Panel session titles across sidebar views, Native terminal tabs, and XTerm Webview panels — updating dynamically on `/new`, `/clear`, or auto-rename.
- **One-Click Context Actions**: Right-click any terminal in Herdr Bridge to **Preview**, **Open Note**, or **Set GTD Status** directly in Agent Resume Panel.
- **Manual Link / Unlink & Reveal**: Bind, unbind, or reveal linked terminals and sessions from either extension with conflict protection (**Link Herdr Terminal…** / **Unlink Herdr Terminal** / **Reveal in Herdr**).

### Quick start

1. Install from the [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=lucacicii.agent-resume-panel-v2) or [Open VSX](https://open-vsx.org/extension/wuzhengzhe/agent-resume-panel) and open **Agent Resume** in the activity bar.
2. Use **Sessions**, **ACP Chats**, **GTD**, and **Notes** views.
3. Click a session to resume; use **Refresh** when lists are stale.

### FAQ

- **Which AI coding agents are supported?**  
  Claude Code, OpenAI Codex (CLI & App), Antigravity CLI (`agy`), Cursor (CLI & IDE Composer metadata), OpenCode, OMP, Pi, Prime Agent, Grok Build, and Alma.
- **Does Agent Resume Panel upload my transcripts or notes to the cloud?**  
  No. Everything is indexed and stored locally under `~/.agent-resume-panel`. External network requests happen only if you opt into LLM Assist with your own API key.
- **How can Claude Code or Codex read my past sessions from another agent?**  
  Enable **Local MCP Server** under **Agent Resume Settings → Local MCP** (`agent-resume-mcp`). Your coding agents can then query `search_agent_resume`, `list_sessions`, `list_notes`, and `read_note` over local stdio MCP even when VS Code is closed.

### Documentation & feedback

| | Link |
|---|------|
| VS Code extension docs | [docs/panel](https://github.com/lucacicii/agent-resume-panel/blob/develop/docs/panel/README.md) |
| Companion extension | [Herdr Core Bridge](https://github.com/lucacicii/herdr-bridge) ([Marketplace](https://marketplace.visualstudio.com/items?itemName=lucacicii.herdr-core-bridge) · [Open VSX](https://open-vsx.org/extension/lucacicii/herdr-core-bridge)) — live `hc` PTYs, Spaces & two-way session sync |
| Discord community | [discord.gg/CG2esx7K7](https://discord.gg/CG2esx7K7) |
| Report issues | [Issues](https://github.com/lucacicii/agent-resume-panel/issues) |

Do not paste API keys, full transcripts, or sensitive paths in issues.

### Support

If **Agent Resume Panel** saves you time, consider buying me a beer:

- [Ko-fi](https://ko-fi.com/lucacicii)

---

## 简体中文

在 VS Code / VSCodium 侧边栏中统一浏览、搜索、恢复 **Codex / Claude Code / Antigravity / Grok Build / OpenCode / Pi / Prime Agent / OMP / Cursor CLI / Alma** 历史会话；内置 **高性能多标签 GPU Webview 终端**（`restty` / `libghostty-vt` WASM + Kitty 图像）、**ACP Chat**、**GTD**、**多条 Markdown 笔记**、**本地 MCP 服务**，以及摘要 / 重命名 / Handoff。**Cursor IDE** Composer 会话仅索引元数据，点击后在 Cursor 中打开其记录的项目。

| | 链接 |
|---|---|
| **安装** | [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=lucacicii.agent-resume-panel-v2) |
| **文档** | [docs/panel](https://github.com/lucacicii/agent-resume-panel/blob/develop/docs/panel/README.md) |

扩展版本：**2.41.0** · [更新日志](https://github.com/lucacicii/agent-resume-panel/blob/develop/apps/extension/CHANGELOG.md)

> **无云端 · 纯本机存储**  
> 数据默认保存在 **`~/.agent-resume-panel`**。可选 LLM Assist 需自行配置 API。

### 功能一览

| 能力 | 说明 |
|------|------|
| **Sessions** | Recent / Favorites / Projects 浏览与恢复 |
| **ACP Chats** | 基于 [ACP](https://agentclientprotocol.com) 的编辑器旁聊天 |
| **GTD** | `@inbox` / `@next` / `@waiting` / `@someday` / `@reference`（CLI 会话和笔记） |
| **Notes** | 多条 Markdown 笔记，支持图片附件 |
| **搜索 / Manager** | 筛选、批量浏览、Export 备份 |
| **LLM Assist** | 摘要、自动重命名、Handoff Brief |
| **本地 MCP** | 一键为 Claude Code、Codex、Cursor、Alma、VS Code、Antigravity 等 12 款客户端配置本地 stdio MCP（[使用说明](https://github.com/lucacicii/agent-resume-panel/blob/develop/docs/panel/mcp.md)） |
| **恢复目标** | 原生终端、高性能 GPU Webview 终端（`restty` / Kitty 图像）、Claude/Codex 面板、Ghostty、Codex App、Herdr（`Herdr Core Bridge`） |
| **GPU Webview 终端** | 基于 WebGPU/WebGL2 + `libghostty-vt` WASM 的多标签终端，同时支持编辑区旁开与底部面板（Herdr 与非 Herdr 均可用），支持字体/主题/渲染器热更新与一键切回原生 |
| **Prime Agent** | Prime Agent CLI 同步、预览、`prime-agent --resume` 终端恢复，以及 `prime-agent --mode acp` ACP 聊天 |
| **OMP** | OMP CLI 同步（`~/.omp/agent/sessions`）、预览、`omp -r` 终端恢复，以及 `omp acp` ACP 聊天 |
| **Antigravity** | Antigravity CLI 同步、预览、终端恢复，以及基于未修改官方 `agy acp` 的合规薄客户端 ACP 聊天（详见 [ACP Chat 文档](https://github.com/lucacicii/agent-resume-panel/blob/develop/docs/panel/acp-chat.md#antigravity-acp-政策与合规说明)） |
| **Cursor** | Cursor CLI 支持同步、预览、终端恢复与复制 `cursor-agent` 命令；Cursor IDE Composer 仅打开记录的项目，不支持命令恢复 |
| **Alma** | Alma SQLite 同步（`chat_threads.db`）、全文搜索、预览（含思考过程）、原生重命名、REST API 线程直跳与 Handoff，以及 `~/.config/alma/mcp.json` 一键 MCP 配置 |

### 内置高性能多标签 GPU Webview 终端（WebGPU / WebGL2 + Kitty 图像）

告别 VS Code 内置 `xterm.js` 在高吞吐刷屏卡顿与内联图片渲染上的短板——**无论是否启用 Herdr 均可直接使用**，并与 VS Code 原生终端无缝共存、随时切换：

- **Ghostty 核心 WASM + GPU 渲染**：基于 `restty`（`libghostty-vt` WASM + **WebGPU**，自动回退 **WebGL2**），支持 `em` 基准字号对齐、编程连字、离线自动匹配本机等宽与中文字体，并实时跟随 VS Code 明暗主题。
- **原生支持 Kitty 图像协议**：直接在终端字符网格内高清显示真彩色内联图片，支持本地文件传图安全重写，无需外部插件即可看图。
- **编辑区旁开与底部面板统一多标签**：无论「终端位置」设为 `editorBeside`（编辑器旁开单个多标签面板）还是 `panel`（底部 `Agent Terminal` 面板），均可毫秒级切换多个 Agent 会话；后台标签自动暂停 GPU 帧，并在超限时休眠保活本地进程与 Herdr 会话。
- **与原生终端自由共存 + 专属热更新配置页**：在 **设置 → 终端** 中将「恢复终端」或「Herdr 恢复展示方式」设为 `高性能 GPU Webview` 即可启用；任意终端随时可一键 **「切到原生」**，并可在「高性能 GPU Webview 终端」设置组中实时热调整字号、字体族 / 本地字体路径、GPU 渲染后端、编程连字与字体微调（内置 `Cmd/Ctrl+F` 搜索与 `Cmd/Ctrl + = / - / 0` 缩放）。

### 本地 MCP 服务——让所有 Coding Agent 共享你的本地记忆与任务

通过内置本地 **stdio MCP**，直接把你在 **Agent Resume Panel** 中沉淀的历史对话、GTD 任务和 Markdown 笔记开放给 Claude Code、Codex CLI、Cursor、Antigravity、OpenCode、Alma 等客户端——**纯本地、零云端、关闭 VS Code 后依然可用**：

- **跨工具记忆召回**：让当前 Agent 直接检索你在其他 CLI 里踩过的坑和历史解决方案（`search_agent_resume`、`list_sessions`、`get_session`）。
- **直连 GTD 与项目笔记**：编码前直接读取你的 `@next` 待办和项目设计笔记，减少重复粘贴上下文（`list_notes`、`read_note`、`list_projects`）。
- **一分钟快速启用**：打开 **Agent Resume 设置 → 本地 MCP**（或运行 `Agent Resume: Configure Local MCP Server…`）一键写入配置，也可点击 **「复制 Agent 安装提示词」** 让 Agent 自行配置。

启用后可以直接这样问你的 Agent：
- *“在 Agent Resume 里搜索一下我上周修 auth token 刷新问题的历史会话。”*
- *“列出当前项目下所有 `@next` 的 GTD 任务以及关联的架构笔记。”*
- *“先读取这个项目最近一次会话记录和关联笔记，再给我改代码方案。”*

### 与 Herdr Core Bridge 配合使用

将 **Agent Resume Panel** 与 **[Herdr Core Bridge](https://github.com/lucacicii/herdr-bridge)**（[Marketplace](https://marketplace.visualstudio.com/items?itemName=lucacicii.herdr-core-bridge) · [Open VSX](https://open-vsx.org/extension/lucacicii/herdr-core-bridge)）搭配安装，可打通**历史会话、GTD 与知识库**和**实时 `herdr-core`（`hc`）终端、SSH 远程机器与 Spaces**：

- **实时状态徽标与无缝恢复**：在 Agent Resume Panel 中直接显示 Herdr 运行状态（`运行中` / `待处理` / `已完成` / `空闲`），自动通过 Herdr Core Bridge 恢复会话、向活跃终端发送 Handoff 或笔记 `@path` 引用，并将项目别名自动同步为 Herdr Space 名称。
- **动态可读会话标题同步**：Herdr Core Bridge 会在侧边栏、Native 终端 Tab 与 XTerm Webview 面板实时展示匹配的 Agent Resume 会话标题，在 `/new`、`/clear` 或自动重命名后即时刷新。
- **终端右键快捷操作**：在 Herdr Bridge 终端列表右键即可一键在 Agent Resume Panel 中打开**会话预览**、**Markdown 笔记**或设置 **GTD 状态**。
- **手动关联 / 解除关联与定位**：支持从任一扩展手动关联、解绑或跳转定位终端与会话，并提供冲突校验保护（**关联 Herdr 终端…** / **解除关联 Herdr 终端** / **在 Herdr 中定位**）。

### 快速开始

1. 从 Marketplace 安装并打开 **Agent Resume**。
2. 使用 **Sessions**、**ACP Chats**、**GTD**、**Notes** 视图。
3. 点击会话恢复；过期时点 **Refresh**。

### 文档与反馈

| | 链接 |
|---|------|
| VS Code 扩展文档 | [docs/panel](https://github.com/lucacicii/agent-resume-panel/blob/develop/docs/panel/README.md) |
| 配套扩展 | [Herdr Core Bridge](https://github.com/lucacicii/herdr-bridge)（[Marketplace](https://marketplace.visualstudio.com/items?itemName=lucacicii.herdr-core-bridge) · [Open VSX](https://open-vsx.org/extension/lucacicii/herdr-core-bridge)）— 实时 `hc` 终端、Spaces 与双向会话联动 |
| Discord 社区 | [discord.gg/CG2esx7K7](https://discord.gg/CG2esx7K7) |
| 问题反馈 | [Issues](https://github.com/lucacicii/agent-resume-panel/issues) |

请勿粘贴 API Key、完整对话内容或敏感路径。

### 支持作者

如果 **Agent Resume Panel** 对你有帮助，欢迎请作者喝杯冰啤酒 🍺

<img src="https://raw.githubusercontent.com/lucacicii/agent-resume-panel/develop/docs/assets/wechat-tip.jpg" alt="微信赞赏码" width="260">
