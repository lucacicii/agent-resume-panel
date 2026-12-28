import { providerRegistry } from "@agent-resume/core/extension";
import {
  detectTerminalProvider,
  extractSessionIdFromTerminal,
  herdrTerminalTitle,
  normalizeDirPath
} from "../herdr/matcher";
import type { HcTerminal } from "../herdr/types";
import type { AgentProvider, AgentSession } from "../history/types";
import { extractHerdrAcpTerminalMeta } from "../status/types";

export interface TerminalSessionRef {
  provider: AgentProvider;
  id: string;
}

export type HerdrSessionCandidate = Pick<
  AgentSession,
  "provider" | "id" | "title" | "nativeTitle" | "projectPath" | "nativeProjectPath"
> & {
  updatedAt?: number;
};

export interface HerdrTitleLookupKey {
  provider: AgentProvider;
  title: string;
  dirs: string[];
}

const MIN_EXACT_TITLE_LENGTH = 4;
const SLASH_COMMAND_RE = /^\/\S+$/;

function asRegisteredProvider(raw: string | undefined): AgentProvider | undefined {
  if (!raw || !providerRegistry.has(raw)) {
    return undefined;
  }
  return raw as AgentProvider;
}

function asPreviewableProvider(raw: string | undefined): AgentProvider | undefined {
  const registered = asRegisteredProvider(raw);
  if (!registered) {
    return undefined;
  }
  return providerRegistry.get(registered)?.manifest.capabilities.preview ? registered : undefined;
}

export function extractHerdrTitleLookupKey(
  term: HcTerminal | undefined
): HerdrTitleLookupKey | undefined {
  if (!term || extractHerdrAcpTerminalMeta(term) || term.labels?.["alma.session.unlinked"]) {
    return undefined;
  }
  const detected = asPreviewableProvider(detectTerminalProvider(term));
  if (!detected) {
    return undefined;
  }
  const title = herdrTerminalTitle(term);
  if (title.length < MIN_EXACT_TITLE_LENGTH || SLASH_COMMAND_RE.test(title)) {
    return undefined;
  }
  const dirs = [
    ...new Set(
      [term.foreground?.cwd, term.cwd, term.labels?.workspace]
        .map((dir) => normalizeDirPath(dir))
        .filter(Boolean)
    )
  ].sort();
  if (dirs.length === 0) {
    return undefined;
  }
  return { provider: detected, title, dirs };
}

export function collectClaimedHerdrSessionKeys(
  terminals: readonly HcTerminal[],
  excludeAddress: string,
  runningSessionOf?: (term: HcTerminal, provider: string) => string | undefined
): Set<string> {
  const claimed = new Set<string>();
  for (const term of terminals) {
    if (term.state !== "live" || term.address === excludeAddress) {
      continue;
    }
    const detected = asRegisteredProvider(detectTerminalProvider(term));
    if (detected && runningSessionOf) {
      const runningId = runningSessionOf(term, detected)?.trim();
      if (runningId) {
        claimed.add(`${detected}:${runningId}`);
        continue;
      }
    }
    const extracted = extractSessionIdFromTerminal(term);
    if (extracted?.id) {
      const provider = asRegisteredProvider(extracted.provider) ?? detected;
      const id = extracted.id.trim();
      if (provider && id) {
        claimed.add(`${provider}:${id}`);
      }
    }
  }
  return claimed;
}

export function parseLocalTerminalSessionRef(
  key: string,
  provider?: string
): TerminalSessionRef | undefined {
  const registered = asPreviewableProvider(provider);
  if (!registered) {
    return undefined;
  }
  const prefix = `${registered}:`;
  if (!key.startsWith(prefix)) {
    return undefined;
  }
  const id = key.slice(prefix.length).trim();
  if (!id) {
    return undefined;
  }
  return { provider: registered, id };
}

export function resolveHerdrTerminalSessionRef(
  term: HcTerminal | undefined,
  runningSessionOf?: (term: HcTerminal, provider: string) => string | undefined,
  fallbackSessions?: readonly HerdrSessionCandidate[],
  claimedSessionKeys?: ReadonlySet<string>
): TerminalSessionRef | undefined {
  if (!term || extractHerdrAcpTerminalMeta(term)) {
    return undefined;
  }
  const detected = asPreviewableProvider(detectTerminalProvider(term));
  if (detected && runningSessionOf) {
    const runningId = runningSessionOf(term, detected)?.trim();
    if (runningId) {
      return { provider: detected, id: runningId };
    }
  }
  const extracted = extractSessionIdFromTerminal(term);
  if (extracted?.id) {
    const provider = asPreviewableProvider(extracted.provider) ?? detected;
    const id = extracted.id.trim();
    if (provider && id) {
      return { provider, id };
    }
  }
  if (!fallbackSessions?.length) {
    return undefined;
  }
  const lookup = extractHerdrTitleLookupKey(term);
  if (!lookup) {
    return undefined;
  }
  const lowerTitle = lookup.title.toLowerCase();
  const termDirs = new Set(lookup.dirs);
  let best: HerdrSessionCandidate | undefined;
  for (const session of fallbackSessions) {
    if (session.provider !== lookup.provider) {
      continue;
    }
    if (claimedSessionKeys?.has(`${session.provider}:${session.id}`)) {
      continue;
    }
    const sessionDirs = [session.projectPath, session.nativeProjectPath]
      .map((dir) => normalizeDirPath(dir))
      .filter(Boolean);
    if (!sessionDirs.some((dir) => termDirs.has(dir))) {
      continue;
    }
    const matchedExact = [session.nativeTitle, session.title].some(
      (rawTitle) => (rawTitle ?? "").trim().toLowerCase() === lowerTitle
    );
    if (!matchedExact) {
      continue;
    }
    if (!best || (session.updatedAt ?? 0) > (best.updatedAt ?? 0)) {
      best = session;
    }
  }
  return best ? { provider: best.provider, id: best.id } : undefined;
}
