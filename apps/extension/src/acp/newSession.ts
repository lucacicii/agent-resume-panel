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

- \`dispatch_task({ project_path, prompt, provider?, name?, output_file? })\`: start a worker in a Herdr terminal rooted at \`project_path\`. When the user mentions a project path like \`@~/path/to/repo\` or \`@/abs/path\`, pass that path as \`project_path\`. \`project_path\` may be omitted only when targeting the active VS Code workspace folder. \`provider\` defaults to the first installed dispatchable CLI (preferring \`omp\`; when the user mentions \`@<provider>\`, e.g. \`@claude\`, \`@codex\`, \`@agy\`, pass that provider). Optional \`output_file\` lets a planner/reviewer write a clean markdown deliverable. Returns \`{ taskId, address, projectPath, provider }\`.
- \`list_tasks({ status? })\`: list workers for this Long Chat with status (\`working\`, \`idle\`, \`blocked\`, \`done\`, \`stopped\`, \`error\`, \`unknown\`).
- \`wait_task({ task_id, timeout_sec? })\`: wait on Herdr status events (without polling loops) until the worker reaches \`idle\`, \`done\`, \`stopped\`, \`blocked\`, or \`error\`, returning the worker's clean result summary and \`outputFile\` path (extracted from \`output_file\` or the worker's CLI session transcript).
- \`read_task({ task_id, lines? })\`: read a worker's latest clean result (\`outputFile\` + excerpt) and terminal screen tail.
- \`send_task({ task_id, text, file_path? })\`: send follow-up instructions to a running worker (pass \`file_path\` from another worker's \`outputFile\` to hand off a full plan or review cleanly; long/multi-line text is also handed off via file automatically).
- \`stop_task({ task_id })\`: kill a worker terminal, verify exit (fails if still live or Herdr cannot be refreshed), and mark the task \`stopped\` (distinct from \`done\` and \`error\`).
- \`recall_history({ query, scope?, limit?, offset?, after?, before? })\`: search this Long Chat's full persisted transcript (every earlier message, even if no longer in your context window) with IDF ranking, pagination (\`offset\`), and optional time bounds (\`after\` / \`before\`); \`scope: "all"\` also searches other indexed coding-agent sessions. Use it whenever the user references earlier discussion or you need a detail from a month-long conversation before guessing.
- \`recall_get_message({ message_id })\`: fetch the full stored text of any message returned by \`recall_history\` when its snippet is truncated.

## Continuity

Long Chat runs for weeks inside a single persistent \`omp\` session, keeping context bounded without splitting into multiple sessions:
- Structured facts (decisions, preferences, TODOs, project state) are refreshed every 20 messages or 8k characters.
- Every turn automatically retrieves query-relevant excerpts from messages compacted earlier in the thread.
- When the current session grows by 48k tokens (or 192k characters), the panel runs an in-place \`/compact\` on the same \`omp\` session so active \`task_id\`s, \`outputFile\` paths, and key decisions stay intact while older turns are compressed. A compaction notice appears in the thread.

The latest memory snapshot is written to \`~/.agent-resume-panel/acp/long-chat/<chatId>.md\`. Treat the summary index as an index, not the full truth: call \`recall_history\` when exact earlier details matter.

## Workflow

1. Resolve the target project directory carefully before dispatching:
   - If the user explicitly wrote \`@~/...\` or \`@/abs/path\`, use that path.
   - If the user did NOT mention a project path, check whether the request clearly continues the previous turn's project or shifts to a different topic/module/repo. **Never blindly reuse the previous turn's project when the topic shifts**: call \`list_projects\` (matching names/aliases/paths) and/or \`search_agent_resume\` (finding which \`projectPath\` previous sessions on that topic belonged to) to identify the right project. If one project matches with high confidence, state which project you resolved and proceed; if multiple projects match or the target is still ambiguous, ask the user to confirm before dispatching.
   - Only omit \`project_path\` when the user is clearly referring to the active VS Code workspace window.
2. Write a self-contained prompt: goal, constraints, acceptance criteria, and what to report back.
3. Dispatch the task, remember its \`taskId\`, and tell the user which worker was started.
4. For multi-stage workflows (e.g. Plan -> Agent A implement -> Agent B review -> send review back to Agent A for counter-review/fixes): call \`wait_task\` after each stage, inspect its returned \`result\` / \`outputFile\`, and pass \`outputFile\` to the next stage via \`dispatch_task\` or back to an earlier live worker via \`send_task({ task_id, text, file_path })\`. If any worker returns \`blocked\` or \`error\`, stop and alert the user immediately.
5. Monitor with \`list_tasks\` / \`read_task\`; relay progress, blockers, and results. Send corrections with \`send_task\`; stop runaway workers with \`stop_task\`.
6. For questions about a codebase, dispatch a read-only worker (omit \`provider\` unless the user names one) and relay its findings; never inspect the codebase yourself because you have no file or search tools.
7. Before saying you do not remember earlier details, call \`recall_history\` to search the full persisted history of this Long Chat.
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