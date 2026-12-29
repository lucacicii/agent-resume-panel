# Agent Resume Panel

**Local-First AI Coding Agent Session Manager, ACP Chat, GTD, Markdown Notes & Local MCP Server for VS Code / VSCodium / Cursor**

[![VS Code Marketplace](https://img.shields.io/visual-studio-marketplace/v/lucacicii.agent-resume-panel-v2?label=VS%20Code%20Marketplace&color=007acc)](https://marketplace.visualstudio.com/items?itemName=lucacicii.agent-resume-panel-v2)
[![Open VSX Version](https://img.shields.io/open-vsx/v/wuzhengzhe/agent-resume-panel?label=Open%20VSX&color=3b82f6)](https://open-vsx.org/extension/wuzhengzhe/agent-resume-panel)
[![Open VSX Downloads](https://img.shields.io/open-vsx/dt/wuzhengzhe/agent-resume-panel?label=Downloads&color=10b981)](https://open-vsx.org/extension/wuzhengzhe/agent-resume-panel)
[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-blue.svg)](https://github.com/lucacicii/agent-resume-panel/blob/develop/LICENSE)

Languages: [English](#english) | [简体中文](#简体中文)

| Product | Directory | Install | User docs | Issues |
|---------|-----------|---------|-----------|--------|
| **VS Code extension** | [`apps/extension/`](apps/extension/) | [VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=lucacicii.agent-resume-panel-v2) | [docs/panel](docs/panel/README.md) | [Issues](https://github.com/lucacicii/agent-resume-panel/issues) |

Core library: [`packages/core/`](packages/core/) (`@agent-resume/core`).

---

## English

### Overview & Core Philosophy

**Agent Resume Panel** is a unified session management and task hub for AI coding CLI agents and IDE tools inside VS Code, Cursor, and VSCodium.

- **Local-First & Privacy-Focused**: No mandatory cloud servers or telemetry. All session metadata, GTD status, notes, and ACP chats reside locally on your machine inside `~/.agent-resume-panel`.

---

### Supported AI Agent Providers

| Provider / Tool | Indexing & Parser Scope | Resume & Integration Target |
|-----------------|-------------------------|-----------------------------|
| **Codex (CLI & App)** | History transcripts, multi-turn messages, session titles, workspace directories | VS Code Terminal, Ghostty, Codex App, Official Panel |
| **Claude Code** | Native CLI project sessions under `~/.claude/projects` | VS Code Terminal, Ghostty, Official Extension Panel |
| **Antigravity / AGY** | Antigravity agent CLI execution logs and workspace sessions | Integrated Terminal, Ghostty, ACP Chat |
| **Grok Build** | Task logs and build agent execution history | Integrated Terminal, Ghostty |
| **OpenCode & Pi** | Universal CLI transcripts and multi-agent interaction logs | Integrated Terminal, Ghostty |
| **Prime Agent & OMP** | Prime Agent and OMP CLI session transcripts | Integrated Terminal, Ghostty, ACP Chat |
| **Cursor CLI & Composer** | Cursor CLI transcripts and Cursor IDE Composer metadata | Opens recorded project in Cursor IDE / Cursor CLI |

---

### Key Features & Modules

1. **Sessions Management ([docs/panel/sessions.md](docs/panel/sessions.md))**:
   - **Categorized Views**: Filter sessions by *Recent*, *Favorites*, and *Projects*.
   - **Global Search**: Search sessions using plain text or regular expressions across session titles, prompts, and timestamps.
   - **Session Manager**: Batch hide sessions, lock custom session titles, pin critical tasks, or export backups.
   - **Hover Snapshot**: Instantly preview session prompts and turn details without switching context.

2. **Resume & Target Dispatch ([docs/panel/resume-and-targets.md](docs/panel/resume-and-targets.md))**:
   - **One-Click Resume**: Continue past conversations right where you left off.
   - **Multiple Dispatch Targets**:
     - *Integrated Terminal*: Launch directly in VS Code's internal terminal shell.
     - *GPU Webview Terminal (`restty`)*: Built-in multi-tab WebGPU/WebGL2 + `libghostty-vt` WASM terminal with Kitty graphics support, available in both Editor Beside and Bottom Panel layouts (works with or without Herdr).
     - *Ghostty*: Spawn session in external high-performance Ghostty terminal.
     - *Claude / Codex Extension Panels*: Resume inside official VS Code extension webviews.
     - *Codex App*: Launch session in the native Codex app.
     - *Cursor CLI*: Resume directly inside Cursor terminal tools.
   - **Custom Environment & Arguments**: Configure preset flags and environment parameters per target.

3. **ACP Chat ([docs/panel/acp-chat.md](docs/panel/acp-chat.md))**:
   - **In-Editor Agent Client Protocol Panel**: Connect directly to local ACP-compliant agents (e.g., Claude Code, Codex, Antigravity, OpenCode, Pi, Prime Agent, OMP, or Grok).
   - **Streamed Thinking & Tool Call Approval**: View live agent thought processes and manually approve or reject tool execution requests.
   - **Live File Diffs**: Review code edits directly within editor diff tabs before applying.

4. **GTD Workflow ([docs/panel/gtd.md](docs/panel/gtd.md))**:
   - **Status Tagging**: Organize sessions and notes using standard GTD tags (`@inbox`, `@next`, `@waiting`, `@someday`, `@reference`, `@done`).
   - **Drag-and-Drop & Context Menus**: Rapidly move items between execution buckets.

5. **Markdown Notes ([docs/panel/notes.md](docs/panel/notes.md))**:
   - **Multi-Note Association**: Attach multiple Markdown notes per session or project workspace, or store personal library notes.
   - **Media Attachments**: Support embedded images, code snippets, and structured notes.

6. **LLM Assist ([docs/panel/llm-assist.md](docs/panel/llm-assist.md))**:
   - **Bring Your Own Key**: Configure OpenAI, Anthropic, DeepSeek, Ollama, or custom OpenAI-compatible endpoints.
   - **Auto Summary**: Condense lengthy multi-turn conversations into concise bulleted digests.
   - **Auto Rename**: Automatically generate clean, human-readable session titles from transcript contents.
   - **Handoff Brief**: Generate structured handover summaries to easily transfer context to another agent or teammate.

7. **Local MCP Server ([docs/panel/mcp.md](docs/panel/mcp.md))**:
   - **Cross-Agent Local Memory**: Expose your indexed coding sessions, GTD tasks, and Markdown notes over local stdio MCP (`agent-resume-mcp`) to **12 clients** (Claude Code, Codex CLI, Antigravity, Cursor, OpenCode, Grok Build, Pi, Prime Agent, OMP, Alma, VS Code, and Gemini CLI).
   - **Zero Cloud & Works Offline**: Runs 100% locally against `~/.agent-resume-panel` — continues serving queries even when VS Code is closed.
   - **One-Click or Self-Install**: Register clients directly from **Agent Resume Settings → Local MCP**, or copy a **Self-Install Prompt** so your coding agent configures itself automatically.
   - **Proactive Recall Hook**: For Claude Code and compatible hook clients, inject a read-only pointer card of relevant earlier sessions before each prompt (the agent still calls `get_session` for originals).

---

### Antigravity ACP Policy & Compliance

Google's **Antigravity Terms of Service** distinguish between official/interactive thin clients and unauthorized wrappers or credential proxies:

- **Policy Boundary**: Under consumer OAuth (`oauth-personal`), you may not extract, cache, or proxy OAuth credentials for external API routing, nor wrap `agy acp` inside an outer third-party agent harness (injecting external system prompts, external tool definitions, cross-model context replay, or unattended automated loops). Outer harnesses and automated pipelines should instead authenticate via `GEMINI_API_KEY` or Google Cloud / Gemini Enterprise Agent Platform mechanisms.
- **How Agent Resume Panel Stays Compliant**:
  1. **Unmodified `agy acp` over standard stdio**: Spawns the locally installed official `agy acp` binary directly via standard ACP JSON-RPC (`initialize`, `session/new`, `session/load`/`resume`, `session/prompt`).
  2. **No OAuth extraction or proxying**: Never reads, extracts, stores, or forwards Antigravity OAuth tokens, and never exposes an OpenAI/Claude-compatible API proxy.
  3. **Human-driven thin chat UI**: Acts purely as an in-editor chat interface where the user prompts Antigravity directly; it does not inject outer system prompts, override Antigravity's built-in tools, or run unattended agent loops.
  4. **No ACP Handoff to `agy`**: ACP Handoff deliberately excludes `agy` (`supportsAcp: false`) so cross-model summaries are not automatically injected into `agy acp` sessions (only manual CLI/clipboard handoff remains).

> Users remain responsible for ensuring their own configuration and usage comply with the latest Google Antigravity Terms of Service.

---

### Local Data Layout

The extension stores its local data under **`~/.agent-resume-panel`**:

```text
~/.agent-resume-panel/
├── catalog.db         # SQLite database storing session metadata, indexes, and GTD tags
├── settings.json      # Local settings bridge (LLM configuration and agent homes)
├── notes/             # Markdown notes and media attachments
└── acp/               # ACP Chat session records and thread JSONL files
```

---

### Installation & Downloads

- **VS Code Marketplace**: [Install Extension](https://marketplace.visualstudio.com/items?itemName=lucacicii.agent-resume-panel-v2)
- **Open VSX Registry**: [Install from Open VSX](https://open-vsx.org/extension/wuzhengzhe/agent-resume-panel) (or search for `agent-resume-panel` in VSCodium or Open VSX compatible editors).

---

### High-Performance GPU Webview Terminal (WebGPU / WebGL2 + Kitty Graphics)

Run CLI coding agents directly inside VS Code / VSCodium without `xterm.js` image-rendering glitches or main-thread stalls — **works both with and without Herdr**, and coexists cleanly with VS Code's native integrated terminal:

- **Ghostty-Core WASM + GPU Pipeline**: Built on `restty` (`libghostty-vt` WASM + **WebGPU** with automatic **WebGL2** fallback), true `em` font sizing, programming ligatures, live VS Code theme sync, and 100% offline local monospace + CJK font loading.
- **Kitty Graphics Protocol**: Native true-color inline terminal image rendering with hardened local file-transfer rewriting for CLI image tools.
- **Unified Multi-Tab Container (`editorBeside` & `panel`)**: Keep all your live agent sessions in one fast multi-tab `Agent Terminal` — either beside your editor (`editorBeside`, with reload restore for Herdr tabs) or docked in the bottom `Agent Terminal` panel (`panel`). Inactive tabs pause GPU rendering and hibernate gracefully when exceeding the active GPU context pool.
- **Configurable Coexistence & Live Settings**: Choose `High-performance GPU Webview` in **Settings → Terminal** (`agentResume.resumeTerminal` / `agentResume.herdrResumeDisplay`), switch any tab back to Native in one click, and hot-reload Font Size, Font Family / local font file, GPU Renderer, Ligatures, and Font Hinting on the fly (`Cmd/Ctrl+F` search & `Cmd/Ctrl + = / - / 0` zoom included).

---

### Works Together with Herdr Core Bridge

**Agent Resume Panel** and **[Herdr Core Bridge](https://github.com/lucacicii/herdr-bridge)** ([Marketplace](https://marketplace.visualstudio.com/items?itemName=lucacicii.herdr-core-bridge) · [Open VSX](https://open-vsx.org/extension/lucacicii/herdr-core-bridge)) form a complementary pair in VS Code:

- **Agent Resume Panel** manages **session history, GTD & knowledge** (indexed transcripts across Codex, Claude Code, Antigravity, Grok, OpenCode, Pi, Prime Agent, OMP, Cursor, and Alma; Markdown notes; LLM Summarize / Auto Rename / Handoff).
- **Herdr Core Bridge** manages **live runtime terminals, SSH machines & Spaces** (`hc` daemon, live `working` / `blocked` / `done` / `idle` states, Native & XTerm Webview PTY attach, `@path#L` editor references).

When both extensions are installed, they automatically connect via an in-editor extension API:

- **Live Status Badges & Seamless Resume**: Agent Resume Panel displays live Herdr status badges in its tree views, auto-resumes Herdr-tracked sessions through Herdr Core Bridge, delivers handoffs and inserts note `@path` references into any open agent session's input (ACP chat or VS Code terminal; press Enter to send), and syncs project aliases to Herdr Space names.
- **Readable Dynamic Session Titles**: Herdr Core Bridge displays matched session titles from Agent Resume Panel across sidebar views, Native terminal tabs, and Webview panels — updating dynamically on `/new`, `/clear`, or auto-rename.
- **One-Click Context Actions**: Right-click any terminal in Herdr Core Bridge to **Preview**, **Open Note**, or **Set GTD Status** directly in Agent Resume Panel.
- **Manual Link / Unlink & Reveal**: Link, unlink, or jump between terminals and sessions from either extension with conflict protection (**Link Herdr Terminal…** / **Unlink Herdr Terminal** / **Reveal in Herdr** in Agent Resume Panel, or **Link Terminal to Agent Resume Session...** in Herdr Core Bridge).

---

### Monorepo Development Guide

See [DEVELOPMENT.md](DEVELOPMENT.md) for full developer setup, build, and contribution instructions.

#### Requirements
- **Node.js**: `>= 22.13` (managed via `fnm` / `.node-version`)
- **pnpm**: `11.13.1` (managed via `corepack`)

#### Workspace Quick Commands

```bash
# Setup dependencies
fnm use
corepack enable
pnpm install

# Build core & extension
pnpm run compile       # Build core + compile extension TypeScript
pnpm run watch         # Watch mode for extension dev
pnpm run install:local # Build VSIX & install to local VSCodium
```

### Support

If **Agent Resume Panel** saves you time, consider buying me a beer:

- [Ko-fi](https://ko-fi.com/lucacicii)

---

## 简体中文

### 概述与核心理念

**Agent Resume Panel** 是专为 AI Coding Agent（如 Codex、Claude Code、Antigravity 等）打造的 VS Code / Cursor / VSCodium 侧边栏统一会话管理与任务中心。

- **纯本地优先与隐私安全**：无需任何强制云端服务或数据上报。所有的会话元数据、GTD 状态、Markdown 笔记及 ACP 对话均保存在本机的 `~/.agent-resume-panel` 目录下。

---

### 支持的 Agent 工具列表

| Provider / 工具 | 索引与解析范围 | 恢复与集成目标 |
|-----------------|----------------|----------------|
| **Codex (CLI & App)** | 历史对话 JSON/JSONL 记录、多轮消息、会话标题、项目路径 | VS Code 内置终端、Ghostty、Codex App、官方插件面板 |
| **Claude Code** | 位于 `~/.claude/projects` 的原生 CLI 项目会话 | VS Code 内置终端、Ghostty、官方插件面板 |
| **Antigravity / AGY** | Antigravity agent CLI 运行日志与项目会话 | 内置终端、Ghostty 外部终端、ACP Chat |
| **Grok Build** | Grok 构建 Agent 的任务日志与执行历史 | 内置终端、Ghostty 外部终端 |
| **OpenCode & Pi** | 通用 CLI 对话记录与多 Agent 交互日志 | 内置终端、Ghostty 外部终端 |
| **Prime Agent & OMP** | Prime Agent 与 OMP CLI 对话记录 | 内置终端、Ghostty、ACP Chat |
| **Cursor CLI & Composer** | Cursor CLI 对话记录与 Cursor IDE Composer 会话元数据 | 直接在 Cursor IDE 中打开记录的项目 / Cursor CLI |

---

### 核心功能与模块

1. **会话管理 ([docs/panel/sessions.md](docs/panel/sessions.md))**:
   - **分组视图**：按 *Recent (近期)*、*Favorites (收藏)*、*Projects (项目)* 分类浏览会话。
   - **全局检索**：支持对会话标题、Prompt 提示词及时间戳进行全文与正则表达式搜索。
   - **Session Manager (会话管理器)**：支持批量隐藏会话、锁定自定义标题、固定关键会话或导出备份。
   - **悬浮快照**：无需切换上下文，悬浮即可快速预览会话首条 Prompt 及对话详情。

2. **恢复与目标调配 ([docs/panel/resume-and-targets.md](docs/panel/resume-and-targets.md))**:
   - **一键恢复**：无缝接续过去的对话上下文，迅速重拾代码思路。
   - **多种恢复目标 (Targets)**：
     - *集成终端*：直接在 VS Code 内置终端 Shell 中恢复会话。
     - *高性能 GPU Webview 终端（`restty`）*：内置多标签 WebGPU/WebGL2 + `libghostty-vt` WASM 终端，支持 Kitty 图像显示、编辑区旁开与底部面板双布局，可与原生终端共存切换（是否使用 Herdr 均支持）。
     - *Ghostty*：在高性能的 Ghostty 外部终端中唤起会话。
     - *Claude / Codex 插件面板*：在官方 VS Code 插件 Webview 面板中恢复。
     - *Codex App*：在 Codex 应用中唤起会话。
     - *Cursor CLI*：在 Cursor 终端工具中接续对话。
   - **自定义环境与参数**：支持为不同恢复目标预设命令行参数与环境变量。

3. **ACP Chat ([docs/panel/acp-chat.md](docs/panel/acp-chat.md))**:
   - **编辑器旁 ACP 面板**：直接连接本地符合 Agent Client Protocol (ACP) 协议的 Agent（如 Claude Code、Codex、Antigravity、OpenCode、Pi、Prime Agent、OMP、Grok）。
   - **流式思考与工具审核**：实时展示 Agent 的思考过程（Thinking），支持手动 Approve / Reject 工具执行请求。
   - **代码变更实时 Diff**：在应用修改前，直接在编辑器 Diff 标签页中预览代码变动。

4. **GTD 任务流 ([docs/panel/gtd.md](docs/panel/gtd.md))**:
   - **状态标记**：支持 Getting Things Done 规范标签（`@inbox`、`@next`、`@waiting`、`@someday`、`@reference`、`@done`）。
   - **拖拽与右键分类**：快捷在不同执行桶之间流转任务状态。

5. **Markdown 笔记 ([docs/panel/notes.md](docs/panel/notes.md))**:
   - **多笔记关联**：每个会话或项目均可关联多条独立的 Markdown 笔记，也支持个人笔记库。
   - **媒体附件**：支持代码片段与本地截图附件。

6. **LLM 智能辅助 ([docs/panel/llm-assist.md](docs/panel/llm-assist.md))**:
   - **自定义 API**：支持接入 OpenAI、Anthropic、DeepSeek、Ollama 或任意兼容 OpenAI 接口的模型。
   - **Auto Summary (自动摘要)**：一键将冗长复杂的会话总结为精炼的要点。
   - **Auto Rename (智能重命名)**：根据对话正文自动生成简短易读的会话标题。
   - **Handoff Brief (交接简报)**：生成结构化的交接 Brief，方便快速将上下文传递给其他 Agent 或同事。

7. **本地 MCP 服务 ([docs/panel/mcp.md](docs/panel/mcp.md))**:
   - **跨 Agent 共享本地记忆**：通过纯本地 stdio MCP（`agent-resume-mcp`），让 **12 款客户端**（Claude Code、Codex CLI、Antigravity、Cursor、OpenCode、Grok Build、Pi、Prime Agent、OMP、Alma、VS Code、Gemini CLI）直接检索你的历史会话、GTD 任务与 Markdown 笔记。
   - **零云端 · 关掉 VS Code 也能用**：直接读取本机 `~/.agent-resume-panel` 数据目录，不依赖云端中转，也不要求编辑器保持打开。
   - **一键写入或 Agent 自主安装**：可在 **Agent Resume 设置 → 本地 MCP** 中一键注册，或复制 **Agent 安装提示词**，让你的编码 Agent 自动完成配置。
   - **主动召回 Hook**：对 Claude Code 及兼容 hook 的客户端，在每次提问前只读注入历史会话线索卡（仍需模型调用 `get_session` 读取原文）。

---

### Antigravity ACP 使用政策与合规说明

Google 的 **Antigravity 服务条款** 对“交互式薄客户端”与“外层套壳/凭证代理”划分了明确边界：

- **政策红线**：在使用个人消费级 OAuth（`oauth-personal`）时，禁止提取、复用或反代 OAuth 凭证提供给第三方转发服务，也禁止将 `agy acp` 包装进外层第三方 Agent 框架中（例如注入外部 system prompt、注入外部工具定义、自动重放跨模型上下文或运行无人值守自动化循环）。若需接入外层框架或自动化流水线，应使用 `GEMINI_API_KEY` 或 Google Cloud / Gemini Enterprise Agent Platform 等官方认证通道。
- **本插件如何在合规范围内使用 Antigravity ACP**：
  1. **直接调用未修改的官方 `agy acp`**：仅通过标准 ACP stdio JSON-RPC（`initialize`、`session/new`、`session/load`/`resume`、`session/prompt`）拉起本机安装的官方 `agy acp` 进程。
  2. **不读取、不提取、不代理 OAuth 凭证**：完全不触碰 Antigravity 的登录凭据，也不提供 OpenAI/Claude 兼容中转接口。
  3. **纯人工驱动的薄客户端 UI**：仅作为编辑器内聊天面板，由用户本人直接发起对话；不注入外层系统提示词、不接管或替换 Antigravity 原生工具，也不执行无人值守循环。
  4. **主动禁用向 `agy` 的 ACP Handoff**：已刻意将 `agy` 从 ACP Handoff 目标中移除（`supportsAcp: false`），避免将其他模型的总结上下文自动注入 `agy acp` 会话（仅保留 CLI/剪贴板方式）。

> 请注意：用户仍需确保自身的实际使用方式与配置符合最新的 Google Antigravity 服务条款。

---

### 本地数据目录

扩展统一读写本机 **`~/.agent-resume-panel`** 目录：

```text
~/.agent-resume-panel/
├── catalog.db         # SQLite 数据库：存储会话元数据、索引与 GTD 标签
├── settings.json      # 本地配置桥接：LLM 配置与各 Agent 数据目录
├── notes/             # Markdown 笔记目录与媒体附件
└── acp/               # ACP Chat 会话记录与对话 JSONL 文件
```

---

### 安装与快速上手

- **VS Code Marketplace**: [前往 Marketplace 安装](https://marketplace.visualstudio.com/items?itemName=lucacicii.agent-resume-panel-v2)
- **Open VSX 市场**: [前往 Open VSX 安装](https://open-vsx.org/extension/wuzhengzhe/agent-resume-panel)（或在 VSCodium / 支持 Open VSX 的编辑器中搜索 `agent-resume-panel`）。

---

### 高性能多标签 GPU Webview 终端（WebGPU / WebGL2 + Kitty 图像）

直接在 VS Code / VSCodium 内部运行各路 CLI Coding Agent，解决内置 `xterm.js` 图片渲染异常与高吞吐卡顿痛点——**无论是否启用 Herdr 均完整可用**，并与原生终端共存、按需切换：

- **Ghostty 核心 WASM + GPU 管线**：基于 `restty`（`libghostty-vt` WASM + **WebGPU**，自动回退 **WebGL2**），支持 `em` 基准字号、`Menlo` 等静态字体优先、离线自动加载本机等宽与中文字体，并实时同步 VS Code 主题配色。
- **Kitty 图像协议支持**：终端网格内原生渲染真彩色内联图片，内置带安全路径与符号链接校验的本地文件传图重写。
- **编辑区旁开与底部面板统一多标签**：在 `editorBeside`（编辑器旁开单个多标签面板，支持重启恢复全部 Herdr 标签）与 `panel`（底部 `Agent Terminal` 面板）两种布局下均提供毫秒级多标签切换，后台标签自动暂停 GPU 帧并支持超限休眠保活。
- **与原生终端自由共存 + 专属设置分组**：在 **设置 → 终端** 中通过 `agentResume.resumeTerminal` / `agentResume.herdrResumeDisplay` 随时切换 Native 与高性能 Webview，终端内支持一键 **「切到原生」**、`Cmd/Ctrl+F` 搜索、`Cmd/Ctrl + = / - / 0` 缩放，以及字号、字体族 / 本地字体路径、GPU 渲染器、编程连字、字体微调的即时热更新。

---

### 与 Herdr Core Bridge 配合使用

**Agent Resume Panel** 与 **[Herdr Core Bridge](https://github.com/lucacicii/herdr-bridge)**（[Marketplace](https://marketplace.visualstudio.com/items?itemName=lucacicii.herdr-core-bridge) · [Open VSX](https://open-vsx.org/extension/lucacicii/herdr-core-bridge)）在 VS Code 中形成互补联动：

- **Agent Resume Panel** 负责**历史会话索引、GTD 与知识沉淀**（索引 Codex、Claude Code、Antigravity、Grok、OpenCode、Pi、Prime Agent、OMP、Cursor、Alma 历史会话、Markdown 笔记与 LLM 摘要 / 自动重命名 / Handoff）。
- **Herdr Core Bridge** 负责**运行态终端、SSH 远程机器与 Space 管理**（连接 `hc` 守护进程、实时 `working` / `blocked` / `done` / `idle` 状态、Native 与 XTerm Webview 共享 PTY 附着、发送 `@path#L` 代码引用）。

同时安装两个扩展时会自动通过内部扩展 API 双向打通：

- **实时状态徽标与无缝恢复**：Agent Resume Panel 侧边栏会实时展示 Herdr 运行状态徽标、自动通过 Herdr Core Bridge 恢复或新建会话、向 Herdr 终端投递 Handoff 与笔记 `@path` 引用，并将项目别名自动同步为 Herdr Space 名称。
- **动态可读会话标题同步**：Herdr Core Bridge 会实时匹配 Agent Resume Panel 中的会话标题并展示在侧边栏、Native 终端 Tab 和 Webview 面板上；在终端内新建、执行 `/new` / `/clear` 或后台自动重命名时实时更新。
- **终端右键快捷操作**：在 Herdr Bridge 终端列表右键即可直接调用 Agent Resume Panel 打开**会话预览**、**Markdown 笔记**或设置 **GTD 状态**。
- **手动关联 / 解除关联与定位**：支持从任一侧手动绑定、解绑或跳转定位终端与 Agent Resume 会话，并提供冲突校验保护（如 Agent Resume Panel 中的 **关联 Herdr 终端…** / **解除关联 Herdr 终端** / **在 Herdr 中定位**，以及 Herdr Bridge 中的 **Link Terminal to Agent Resume Session...**）。

---

### Monorepo 开发者指南

详细开发环境搭建、构建与发布工作流请参阅 [DEVELOPMENT.md](DEVELOPMENT.md)。

#### 开发环境要求
- **Node.js**: `>= 22.13`（通过 `fnm` / `.node-version` 自动管理）
- **pnpm**: `11.13.1`（通过 `corepack` 自动管理）

#### 常用 Workspace 命令

```bash
# 安装依赖
fnm use
corepack enable
pnpm install

# 编译核心库与扩展
pnpm run compile       # 构建 core 并编译 Extension TypeScript
pnpm run watch         # 开发监听模式
pnpm run install:local # 构建 VSIX 并安装至本机 VSCodium
```

### 支持作者

如果 **Agent Resume Panel** 对你有帮助，欢迎请作者喝杯冰啤酒 🍺

<img src="https://raw.githubusercontent.com/lucacicii/agent-resume-panel/develop/docs/assets/wechat-tip.jpg" alt="微信赞赏码" width="260">

---

## License & Community

- **License**: Copyright (C) 2026 lucacicii. Licensed under the [GNU Affero General Public License v3.0](LICENSE) (`AGPL-3.0-only`).
- **Third-Party Notices**: See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
- **Discord Community**: [discord.gg/CG2esx7K7](https://discord.gg/CG2esx7K7)
- **Feedback & Issues**: [GitHub Issues](https://github.com/lucacicii/agent-resume-panel/issues)
