import { AgentProvider, AgentSession } from "../history";

/** Resume runs in the assigned project (user-move aware); providers restore by session id. */
export function buildResumeCommand(session: AgentSession): string {
  const cwd = session.projectPath;
  if (session.provider === "codex") {
    return `codex resume --cd ${shellQuote(cwd)} ${shellQuote(session.id)}`;
  }
  if (session.provider === "agy") {
    return `agy --conversation ${shellQuote(session.id)}`;
  }
  if (session.provider === "grok") {
    return `grok --cwd ${shellQuote(cwd)} --resume ${shellQuote(session.id)}`;
  }
  if (session.provider === "opencode") {
    return `opencode --session ${shellQuote(session.id)}`;
  }
  if (session.provider === "pi") {
    return `pi --session ${shellQuote(session.id)}`;
  }
  if (session.provider === "prime") {
    return `prime-agent --resume ${shellQuote(session.id)}`;
  }
  if (session.provider === "omp") {
    return `omp -r ${shellQuote(session.id)}`;
  }
  if (session.provider === "cursor") {
    return `cursor-agent --workspace ${shellQuote(cwd)} --resume ${shellQuote(session.id)}`;
  }
  if (session.provider === "cursor-ide") {
    throw new Error("Grok Build Desktop (Cursor) chats cannot be resumed by command; open the project in Grok Build Desktop (Cursor) instead.");
  }
  if (session.provider === "alma") {
    return `curl -s -X POST http://localhost:23001/api/refs/open -H 'Content-Type: application/json' -d ${shellQuote(
      JSON.stringify({ uri: `alma://thread/${session.id}` })
    )}`;
  }

  return `claude --resume ${shellQuote(session.id)}`;
}

export function buildNewSessionCommand(provider: AgentProvider, projectPath: string): string {
  if (provider === "codex") {
    return `codex --cd ${shellQuote(projectPath)}`;
  }
  if (provider === "agy") {
    return "agy";
  }
  if (provider === "grok") {
    return `grok --cwd ${shellQuote(projectPath)}`;
  }
  if (provider === "opencode") {
    return `opencode ${shellQuote(projectPath)}`;
  }
  if (provider === "pi") {
    return "pi";
  }
  if (provider === "prime") {
    return "prime-agent";
  }
  if (provider === "omp") {
    return "omp";
  }
  if (provider === "cursor") {
    return `cursor-agent --workspace ${shellQuote(projectPath)}`;
  }
  if (provider === "cursor-ide" || provider === "chat" || provider === "alma") {
    throw new Error(`New terminal sessions are not supported for ${provider}.`);
  }

  return "claude";
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
