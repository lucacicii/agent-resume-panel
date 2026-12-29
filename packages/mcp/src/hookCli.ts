#!/usr/bin/env node

import * as fs from "node:fs";
import * as path from "node:path";
import {
  extractRecallTerms,
  querySessionRecall,
  resolvePanelHome,
  searchIndexDbPath,
  settingsPath,
  type SessionRecallHit
} from "@agent-resume/core";

const MAX_HITS = 3;
const SNIPPET_CHARS = 120;

const POINTER_HEADER =
  "Possible earlier conversations that may be relevant (truncated excerpts, not conclusions). To answer, quote, or rely on any detail, first call get_session({ provider, sessionId }) to read the original transcript.";
const POINTER_FOOTER =
  "The index may be stale; call search_agent_resume to search more if needed.";
const RECALL_OPEN = "<agent-resume-recall>";
const RECALL_CLOSE = "</agent-resume-recall>";

const RECALL_CUE_RE =
  /(之前聊过|之前|以前|上次|上一回|前几天|那次|那个方案|当时怎么|后来怎么|记得|回忆|做过|改过|哪次|in the past|previously|last time|what did we decide|did we already|earlier today|last session|earlier|previous|remember|recall)/i;

const SLASH_COMMAND_RE = /^\/[A-Za-z][\w:-]*(?:\s|$)/;

interface HookCliArgs {
  panelHome?: string;
  hookFormat: string;
  hookEvent: string;
  hookProvider?: string;
}

interface HookAdapter {
  parseInput(input: Record<string, unknown>): {
    prompt: string;
    sessionId?: string;
    eventName?: string;
    cwd?: string;
  };
  formatOutput(hookEventName: string, additionalContext: string): unknown;
}

const HOOK_ADAPTERS: Record<string, HookAdapter> = {
  "json-claude-settings": {
    parseInput(input) {
      const sessionId =
        typeof input.session_id === "string" && input.session_id.trim()
          ? input.session_id.trim()
          : undefined;
      const eventName = typeof input.hook_event_name === "string" ? input.hook_event_name : undefined;
      const cwd = typeof input.cwd === "string" && input.cwd.trim() ? input.cwd.trim() : undefined;
      return {
        prompt: typeof input.prompt === "string" ? input.prompt : "",
        ...(sessionId ? { sessionId } : {}),
        ...(eventName ? { eventName } : {}),
        ...(cwd ? { cwd } : {})
      };
    },
    formatOutput(hookEventName, additionalContext) {
      return {
        hookSpecificOutput: {
          hookEventName,
          additionalContext
        }
      };
    }
  }
};

function parseCliArgs(argv: string[]): HookCliArgs {
  let panelHome: string | undefined;
  let hookFormat = "json-claude-settings";
  let hookEvent = "UserPromptSubmit";
  let hookProvider: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--panel-home" && i + 1 < argv.length) {
      panelHome = argv[++i];
    } else if (arg.startsWith("--panel-home=")) {
      panelHome = arg.slice("--panel-home=".length);
    } else if (arg === "--hook-format" && i + 1 < argv.length) {
      hookFormat = argv[++i];
    } else if (arg.startsWith("--hook-format=")) {
      hookFormat = arg.slice("--hook-format=".length);
    } else if (arg === "--hook-event" && i + 1 < argv.length) {
      hookEvent = argv[++i];
    } else if (arg.startsWith("--hook-event=")) {
      hookEvent = arg.slice("--hook-event=".length);
    } else if (arg === "--hook-provider" && i + 1 < argv.length) {
      hookProvider = argv[++i];
    } else if (arg.startsWith("--hook-provider=")) {
      hookProvider = arg.slice("--hook-provider=".length);
    }
  }
  return { panelHome, hookFormat, hookEvent, ...(hookProvider?.trim() ? { hookProvider: hookProvider.trim() } : {}) };
}

function readJsonObject(filePath: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function resolveHookIndexDbPath(explicitPanelHome?: string): string {
  const defaultHome = resolvePanelHome();
  const rootSettings = readJsonObject(settingsPath(defaultHome));
  const settingsPanelHome =
    typeof rootSettings.panelHome === "string" && rootSettings.panelHome.trim()
      ? rootSettings.panelHome.trim()
      : undefined;
  const panelHome = resolvePanelHome(
    explicitPanelHome?.trim() ||
      process.env.AGENT_RESUME_PANEL_HOME?.trim() ||
      settingsPanelHome ||
      undefined
  );
  return searchIndexDbPath(panelHome);
}

function truncateInline(raw: string, maxChars: number): string {
  const normalized = raw.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) {
    return normalized;
  }
  return `${normalized.slice(0, Math.max(20, maxChars - 1)).trimEnd()}…`;
}

function sanitizeUntrusted(raw: string, maxChars: number): string {
  return truncateInline(raw, maxChars)
    .replace(/<\/?agent-resume-recall\b[^>]*>/gi, (match) => match.replaceAll("<", "‹").replaceAll(">", "›"))
    .replaceAll("`", "'");
}

function formatHitDate(updatedAt: number): string {
  if (!Number.isFinite(updatedAt) || updatedAt <= 0) {
    return "";
  }
  const date = new Date(updatedAt);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function formatPointerCard(hits: SessionRecallHit[]): string {
  const lines = hits.map((hit) => {
    const date = formatHitDate(hit.updatedAt);
    const meta: string[] = [];
    if (hit.title) {
      meta.push(`title="${sanitizeUntrusted(hit.title, 80).replaceAll('"', "'")}"`);
    }
    if (hit.projectPath) {
      meta.push(`project=${sanitizeUntrusted(path.basename(hit.projectPath), 60)}`);
    }
    if (hit.turnCount) {
      meta.push(`turns=${hit.turnCount}`);
    }
    if (hit.bodyLen > 0) {
      meta.push(`chars=${hit.bodyLen}`);
    }
    const snippet = sanitizeUntrusted(
      hit.snippet ?? hit.lastAssistantSnippet ?? hit.summary ?? hit.title,
      SNIPPET_CHARS
    );
    const metaText = meta.length > 0 ? ` ${meta.join(" ")}` : "";
    return `- [${sanitizeUntrusted(hit.provider, 40)}:${sanitizeUntrusted(hit.id, 80)}]${date ? ` (${date})` : ""}${metaText} — ${snippet}`;
  });
  return [RECALL_OPEN, POINTER_HEADER, ...lines, POINTER_FOOTER, RECALL_CLOSE].join("\n");
}

function runRecallHook(
  rawInput: string,
  explicitPanelHome: string | undefined,
  hookEvent: string,
  hookProvider: string | undefined,
  adapter: HookAdapter
): string | undefined {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return undefined;
  }
  let input: Record<string, unknown>;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return undefined;
    }
    input = parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }

  const parsedInput = adapter.parseInput(input);
  if (parsedInput.eventName && parsedInput.eventName !== hookEvent) {
    return undefined;
  }
  const prompt = parsedInput.prompt.trim();
  if (prompt.length < 2 || SLASH_COMMAND_RE.test(prompt)) {
    return undefined;
  }

  const terms = extractRecallTerms(prompt);
  if (terms.length === 0) {
    return undefined;
  }

  const indexDbPath = resolveHookIndexDbPath(explicitPanelHome);
  if (!fs.existsSync(indexDbPath)) {
    return undefined;
  }
  const recall = querySessionRecall({
    indexDbPath,
    terms,
    limit: MAX_HITS,
    ...(parsedInput.sessionId ? { currentSessionId: parsedInput.sessionId } : {}),
    ...(hookProvider ? { currentProvider: hookProvider } : {}),
    ...(parsedInput.cwd ? { cwd: parsedInput.cwd } : {}),
    allowSingleRare: RECALL_CUE_RE.test(prompt)
  });
  if (!recall || recall.hits.length === 0) {
    return undefined;
  }
  return formatPointerCard(recall.hits);
}

function main(): void {
  try {
    const args = parseCliArgs(process.argv.slice(2));
    const adapter = HOOK_ADAPTERS[args.hookFormat];
    if (!adapter) {
      process.exit(0);
    }
    const rawInput = fs.readFileSync(0, "utf8");
    // querySessionRecall is synchronous but bounded: FTS-only queries with a 200ms
    // SQLite busy timeout and a hard result cap. No timeout race is needed because
    // a blocking sync call would not yield to timers anyway.
    const pointerCard = runRecallHook(
      rawInput,
      args.panelHome,
      args.hookEvent,
      args.hookProvider,
      adapter
    );
    if (pointerCard) {
      const output = adapter.formatOutput(args.hookEvent, pointerCard);
      fs.writeSync(1, `${JSON.stringify(output)}\n`);
    }
  } catch {
    // Hook must stay silent and non-blocking on every failure path.
  }
  process.exit(0);
}

main();
