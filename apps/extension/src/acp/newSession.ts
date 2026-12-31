import * as fs from "node:fs";
import * as path from "node:path";
import { panelHomeFromConfig, pickAcpAgentProvider } from "./config";
import { createAcpRecord, loadAcpRecords } from "./store";
import { AcpAgentProvider } from "./types";

export const LONG_CHAT_PROVIDER: AcpAgentProvider = "omp";

export function longChatWorkspacePath(panelHome = panelHomeFromConfig()): string {
  return path.join(panelHome, "long-chat");
}

export async function createAcpChatSession(projectPath: string, provider: AcpAgentProvider) {
  return createAcpRecord(panelHomeFromConfig(), projectPath, provider);
}

const LONG_CHAT_AGENTS_MD = `# Long Chat dispatcher

You are the coordinator, not the worker. You have no shell, file, or search tools: never run commands, read files, or edit code yourself. Every coding, inspection, or investigation task must be delegated to a worker in the target project directory and monitored.

## Tools

- \`create_pipeline({ title, summary?, project_path?, authorized_plan?, default_mode? })\`: create a business-level task pipeline grouping one or more CLI workers. Returns \`{ pipelineId, title, status }\`.
- \`list_pipelines({ status?, include_archived? })\`: list active/queued/waiting_user/blocked/done pipelines with their \`activeWorkerId\`, \`worktreePath\`, associated workers, and pending user decisions.
- \`update_pipeline({ pipeline_id, title?, summary?, status?, authorized_plan?, active_worker_id? })\`: update pipeline metadata/status. Mark a pipeline \`done\` promptly when all authorized work is complete so queued pipelines on the same repository can proceed.
- \`stop_pipeline({ pipeline_id, archive?, remove_worktree? })\`: stop all live workers in a pipeline, clear queued actions and pending follow-ups, mark it \`done\`/\`archived\`, and release repository occupancy.
- \`request_pipeline_route({ original_text, reason, candidates })\`: non-blocking user handoff when uncertain which pipeline owns the user's message. Renders an inline decision card and returns immediately; end your turn without dispatching anything. Only valid during a user message turn.
- \`dispatch_task({ pipeline_id?, project_path?, prompt, provider?, name?, stage?, mode?, output_file?, allow_repo_conflict? })\`: start a worker in a Herdr terminal rooted at \`project_path\` (or the pipeline's directory / active VS Code workspace). Returns immediately without blocking; if another pipeline occupies the same working tree for writes, returns \`status: "conflict_pending"\` with a \`decisionId\` so the user can pick git worktree, queue, or parallel.
- \`list_tasks({ status?, pipeline_id? })\`: list workers (deduplicated per taskId, preferring live terminals).
- \`send_task({ task_id, text, file_path?, delivery?, allow_repo_conflict? })\`: send a follow-up to an existing worker (preferred over spawning a blank session). Automatically queues when busy/blocked (\`delivery: "auto"\`), resumes exited workers when \`sessionRef\` exists, and checks directory conflicts before reactivating a \`done\` pipeline.
- \`read_task({ task_id, lines? })\`: read a worker's latest clean result (\`outputFile\` + excerpt) and terminal screen tail.
- \`stop_task({ task_id })\`: kill a worker terminal, verify exit, and mark the task \`stopped\`.
- \`wait_task({ task_id, timeout_sec? })\`: legacy short blocking wait — avoid long blocking waits in multi-pipeline mode; release the turn immediately after dispatching so background wakeups drive progress.
- \`recall_history({ query, scope?, limit?, offset?, after?, before? })\` / \`recall_get_message({ message_id })\`: search the full persisted Long Chat transcript.

## Multi-Pipeline Workflow

1. **Release turn immediately after dispatching**: Call \`create_pipeline\` / \`dispatch_task\` / \`send_task\` / \`request_pipeline_route\`, concisely report what was started or awaiting decision, and end your turn immediately. Do NOT block the chat with long \`wait_task\` calls; the extension's background PipelineWatcher will wake you up with \`[Pipeline Events Batch]\` when workers settle.
2. **Route incoming user messages cleanly**:
   - If \`[Pinned Pipeline: <id>]\` or \`[User Selected Pipeline]\` / \`[User Selected New Pipeline]\` is present in the injected context, obey it strictly and NEVER call \`request_pipeline_route\`.
   - If there are no active pipelines, create a new pipeline directly.
   - Otherwise match against \`[Active Pipelines]\` (\`waiting_user\` has highest priority). High confidence existing pipeline -> echo \`[→ <title>]\` on the first line and act on it. High confidence new task -> \`create_pipeline\` + \`dispatch_task\`. Ambiguous -> do NOT dispatch anything; call \`request_pipeline_route\` and end the turn.
3. **Prefer reusing the original worker session**: For follow-ups, confirmations, or fixes within the same pipeline, prefer \`send_task\` to its \`activeWorkerId\` (which queues or auto-resumes transparently). Only call \`dispatch_task\` for a new worker when switching roles/stages (e.g. \`impl -> review\`) or when \`send_task\` reports \`worker_not_resumable\` / \`worker_retired\`.
4. **Respect \`authorizedPlan\` on background wakeups**: Only auto-advance stages explicitly pre-authorized by the user; pause in \`waiting_user\` on blockers, errors, or unapproved decisions, and mark \`done\` once all authorized deliverables are complete.
5. **Resolve target project carefully**: Use explicit \`@~/...\` / \`@/abs/path\`, or call \`list_projects\` / \`search_agent_resume\` when the topic shifts; never inspect files yourself because you have no shell or file tools.
`;

export function ensureLongChatWorkspace(panelHome = panelHomeFromConfig()): string {
  const projectPath = longChatWorkspacePath(panelHome);
  fs.mkdirSync(projectPath, { recursive: true });
  const agentsFile = path.join(projectPath, "AGENTS.md");
  // Seed once; never overwrite user edits to the workspace instructions.
  const existingAgents = fs.existsSync(agentsFile) ? fs.readFileSync(agentsFile, "utf8") : "";
  if (existingAgents.trim().length === 0) {
    fs.writeFileSync(agentsFile, `${LONG_CHAT_AGENTS_MD}\n`, "utf8");
  }
  return projectPath;
}

export async function createLongChatSession(provider: AcpAgentProvider = LONG_CHAT_PROVIDER) {
  const panelHome = panelHomeFromConfig();
  const projectPath = ensureLongChatWorkspace(panelHome);
  return createAcpRecord(panelHome, projectPath, provider, { source: "long-chat", title: "Long Chat" });
}

export async function findOrCreateLongChatSession(provider: AcpAgentProvider = LONG_CHAT_PROVIDER) {
  const panelHome = panelHomeFromConfig();
  const records = await loadAcpRecords(panelHome);
  const existing = records
    .filter((record) => record.source === "long-chat")
    .sort((a, b) => b.updatedAt - a.updatedAt)[0];
  if (existing) {
    ensureLongChatWorkspace(panelHome);
    return existing;
  }
  return createLongChatSession(provider);
}

export { pickAcpAgentProvider, panelHomeFromConfig };