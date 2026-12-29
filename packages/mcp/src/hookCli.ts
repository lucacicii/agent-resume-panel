#!/usr/bin/env node

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  RECALL_CUE_RE,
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

const SLASH_COMMAND_RE = /^\/[A-Za-z][\w:-]*(?:\s|$)/;

interface HookCliArgs {
  panelHome?: string;
  hookFormat: string;
  hookEvent: string;
  hookProvider?: string;
}

const AGY_SEEN_FILENAME = "agent-resume-hook-agy-seen.json";
const AGY_SEEN_MAX_ENTRIES = 64;

interface ParsedHookInput {
  prompt: string;
  sessionId?: string;
  eventName?: string;
  cwd?: string;
}

interface HookAdapter {
  parseInput(input: Record<string, unknown>): ParsedHookInput;
  shouldSkip?(parsed: ParsedHookInput): boolean;
  formatOutput(hookEventName: string, additionalContext: string, parsed: ParsedHookInput): unknown;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function agySeenStatePath(): string {
  return path.join(os.tmpdir(), AGY_SEEN_FILENAME);
}

function hashPromptText(prompt: string): string {
  return crypto.createHash("sha256").update(prompt).digest("hex").slice(0, 16);
}

function hasAgySeenPrompt(sessionId: string, prompt: string): boolean {
  const hash = hashPromptText(prompt);
  const statePath = agySeenStatePath();
  let entries: Record<string, string> = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      entries = parsed as Record<string, string>;
    }
  } catch {
    // ignore missing or corrupt cache
  }
  if (entries[sessionId] === hash) {
    return true;
  }
  delete entries[sessionId];
  entries[sessionId] = hash;
  const keys = Object.keys(entries);
  if (keys.length > AGY_SEEN_MAX_ENTRIES) {
    for (const staleKey of keys.slice(0, keys.length - AGY_SEEN_MAX_ENTRIES)) {
      delete entries[staleKey];
    }
  }
  try {
    const tmpPath = `${statePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(entries), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmpPath, statePath);
  } catch {
    // non-fatal dedupe cache write failure
  }
  return false;
}

const claudeHookAdapter: HookAdapter = {
  parseInput(input) {
    const sessionId = asNonEmptyString(input.session_id);
    const eventName = typeof input.hook_event_name === "string" ? input.hook_event_name : undefined;
    const cwd = asNonEmptyString(input.cwd);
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
};

const HOOK_ADAPTERS: Record<string, HookAdapter> = {
  "json-claude-settings": claudeHookAdapter,
  "json-mcode-hooks": claudeHookAdapter,
  "json-agy-hooks": {
    parseInput(input) {
      const sessionId = asNonEmptyString(input.conversationId);
      const eventName = typeof input.hookEventName === "string" ? input.hookEventName : undefined;
      const cwd = asNonEmptyString(input.cwd);
      return {
        prompt: typeof input.lastUserInput === "string" ? input.lastUserInput : "",
        ...(sessionId ? { sessionId } : {}),
        ...(eventName ? { eventName } : {}),
        ...(cwd ? { cwd } : {})
      };
    },
    shouldSkip(parsed) {
      const prompt = parsed.prompt.trim();
      if (!prompt || !parsed.sessionId) {
        return false;
      }
      return hasAgySeenPrompt(parsed.sessionId, prompt);
    },
    formatOutput(_hookEventName, additionalContext) {
      return {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: additionalContext
            }
          }
        ]
      };
    }
  },
  "json-alma-hooks": {
    parseInput(input) {
      const payload =
        input.input && typeof input.input === "object" && !Array.isArray(input.input)
          ? (input.input as Record<string, unknown>)
          : {};
      const sessionId = asNonEmptyString(payload.threadId);
      const eventName = typeof input.hook === "string" ? input.hook : undefined;
      return {
        prompt: typeof payload.content === "string" ? payload.content : "",
        ...(sessionId ? { sessionId } : {}),
        ...(eventName ? { eventName } : {})
      };
    },
    formatOutput(_hookEventName, additionalContext, parsed) {
      return {
        updatedInput: {
          content: `${additionalContext}\n\n${parsed.prompt}`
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

function resolveHookPanelHome(explicitPanelHome?: string): string {
  const defaultHome = resolvePanelHome();
  const rootSettings = readJsonObject(settingsPath(defaultHome));
  const settingsPanelHome =
    typeof rootSettings.panelHome === "string" && rootSettings.panelHome.trim()
      ? rootSettings.panelHome.trim()
      : undefined;
  return resolvePanelHome(
    explicitPanelHome?.trim() ||
      process.env.AGENT_RESUME_PANEL_HOME?.trim() ||
      settingsPanelHome ||
      undefined
  );
}

interface HookLogEntry {
  promptHash: string;
  sessionId?: string;
  hookProvider?: string;
  cwd?: string;
  hits: string[];
}

function appendHookLog(panelHome: string, entry: HookLogEntry): void {
  try {
    const settings = readJsonObject(settingsPath(panelHome));
    if (settings.recallHookLog !== true) {
      return;
    }
    const logPath = path.join(panelHome, "recall-hook.log");
    fs.appendFileSync(logPath, `${JSON.stringify({ ts: Date.now(), ...entry })}\n`, "utf8");
  } catch {
    // Logging must never break the hook's silent, non-blocking contract.
  }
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
): { pointerCard: string; parsedInput: ParsedHookInput } | undefined {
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
  if (adapter.shouldSkip?.(parsedInput)) {
    return undefined;
  }

  const terms = extractRecallTerms(prompt);
  if (terms.length === 0) {
    return undefined;
  }

  const panelHome = resolveHookPanelHome(explicitPanelHome);
  const indexDbPath = searchIndexDbPath(panelHome);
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
  appendHookLog(panelHome, {
    promptHash: hashPromptText(prompt),
    ...(parsedInput.sessionId ? { sessionId: parsedInput.sessionId } : {}),
    ...(hookProvider ? { hookProvider } : {}),
    ...(parsedInput.cwd ? { cwd: parsedInput.cwd } : {}),
    hits: recall.hits.map((hit) => `${hit.provider}:${hit.id}`)
  });
  return { pointerCard: formatPointerCard(recall.hits), parsedInput };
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
    const result = runRecallHook(
      rawInput,
      args.panelHome,
      args.hookEvent,
      args.hookProvider,
      adapter
    );
    if (result) {
      const output = adapter.formatOutput(args.hookEvent, result.pointerCard, result.parsedInput);
      fs.writeSync(1, `${JSON.stringify(output)}\n`);
    }
  } catch {
    // Hook must stay silent and non-blocking on every failure path.
  }
  process.exit(0);
}

main();
