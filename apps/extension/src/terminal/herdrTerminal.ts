import { TextDecoder } from "node:util";
import * as vscode from "vscode";
import type { HcAttachStream } from "../herdr/hcClient";
import {
  maybeRecommendHerdrBridge,
  promptInstallHerdrCore,
  promptStartHerdrDaemon
} from "../herdr/herdrPrompts";
import type { HerdrSessionTracker } from "../herdr/herdrSessionTracker";
import type { HcTerminal } from "../herdr/types";
import { herdrSessionLabel } from "../herdr/matcher";
import {
  deriveSpaceNameFromFolder,
  isHerdrNameConflictError,
  resolveUniqueHerdrTerminalName
} from "../herdr/naming";
import type { AgentSession } from "../history";
import { insertTerminalText } from "./terminalInput";
import { t } from "../i18n";
import { buildResumeCommand } from "./commandBuilder";
import { openHerdrInGhostty } from "./ghosttyTerminal";
import {
  resumeTerminalSetting,
  terminalLocation,
  terminalLocationSetting
} from "./terminalLocation";

type HerdrDisplayMode = "auto" | "vscode" | "herdrApp" | "ghostty";

function herdrDisplayMode(): HerdrDisplayMode {
  const raw = vscode.workspace
    .getConfiguration("agentResume")
    .get<string>("herdrResumeDisplay", "auto");
  if (raw === "vscode" || raw === "herdrApp" || raw === "ghostty") {
    return raw;
  }
  return "auto";
}

function shouldUseGhosttyForHerdr(display: HerdrDisplayMode): boolean {
  return display === "ghostty" || (display === "auto" && resumeTerminalSetting() === "ghostty");
}

const PERSISTED_HERDR_TERMINALS_KEY = "agentResume.openHerdrTerminals.v1";

interface PersistedHerdrTerminal {
  address: string;
  title: string;
}

let activeTracker: HerdrSessionTracker | undefined;
let extensionContext: vscode.ExtensionContext | undefined;
let workspaceState: vscode.Memento | undefined;
let isDisposing = false;
const attachedTerminals = new Map<string, vscode.Terminal>();
const attachedTerminalMeta = new Map<string, string>();

export function setHerdrSessionTracker(tracker: HerdrSessionTracker | undefined): void {
  activeTracker = tracker;
}

export function setHerdrExtensionContext(context: vscode.ExtensionContext | undefined): void {
  extensionContext = context;
}

export function notifyHerdrUsed(tracker: HerdrSessionTracker | undefined = activeTracker): void {
  if (shouldUseGhosttyForHerdr(herdrDisplayMode())) {
    return;
  }
  void maybeRecommendHerdrBridge(extensionContext, tracker);
}

export function setHerdrTerminalWorkspaceState(state: vscode.Memento | undefined): void {
  workspaceState = state;
  isDisposing = false;
}

export function disposeBuiltInHerdrTerminals(): void {
  isDisposing = true;
  for (const terminal of attachedTerminals.values()) {
    terminal.dispose();
  }
  attachedTerminals.clear();
  attachedTerminalMeta.clear();
}

function persistAttachedTerminals(): void {
  if (!workspaceState || isDisposing) {
    return;
  }
  const items: PersistedHerdrTerminal[] = Array.from(attachedTerminalMeta.entries()).map(
    ([address, title]) => ({ address, title })
  );
  void workspaceState.update(PERSISTED_HERDR_TERMINALS_KEY, items);
}

export function getHerdrSessionTracker(): HerdrSessionTracker | undefined {
  return activeTracker;
}

export function shouldAutoResumeInHerdr(session: AgentSession): boolean {
  if (!activeTracker || !activeTracker.isDaemonAvailable()) {
    return false;
  }
  const config = vscode.workspace.getConfiguration("agentResume");
  if (!config.get<boolean>("herdrEnabled", true)) {
    return false;
  }
  if (!config.get<boolean>("autoResumeHerdrSessions", true)) {
    return false;
  }
  return Boolean(activeTracker.resolve(session));
}

export function shouldStartNewSessionInHerdr(_projectPath?: string): boolean {
  if (!activeTracker || !activeTracker.isDaemonAvailable()) {
    return false;
  }
  const config = vscode.workspace.getConfiguration("agentResume");
  if (!config.get<boolean>("herdrEnabled", true)) {
    return false;
  }
  const mode = config.get<string>("herdrNewSessionMode", "auto");
  return mode !== "never";
}

export async function ensureNewSessionInHerdr(_projectPath?: string): Promise<boolean> {
  if (!activeTracker) {
    return false;
  }
  const config = vscode.workspace.getConfiguration("agentResume");
  if (!config.get<boolean>("herdrEnabled", true)) {
    return false;
  }
  const mode = config.get<string>("herdrNewSessionMode", "auto");
  if (mode === "never") {
    return false;
  }
  const ready = await activeTracker.ensureDaemonReady({ forceStart: mode === "always" });
  if (ready.available) {
    return true;
  }
  if (mode === "always") {
    if (!ready.hcInstalled) {
      void promptInstallHerdrCore(activeTracker);
    } else {
      void promptStartHerdrDaemon(activeTracker);
    }
  }
  return false;
}

export function shouldUseHerdrForHandoff(): boolean {
  if (!activeTracker || !activeTracker.isDaemonAvailable()) {
    return false;
  }
  const config = vscode.workspace.getConfiguration("agentResume");
  return config.get<boolean>("herdrEnabled", true) && config.get<boolean>("herdrHandoff", true);
}

export async function ensureHerdrForHandoff(): Promise<boolean> {
  if (!activeTracker) {
    return false;
  }
  const config = vscode.workspace.getConfiguration("agentResume");
  if (!config.get<boolean>("herdrEnabled", true) || !config.get<boolean>("herdrHandoff", true)) {
    return false;
  }
  const ready = await activeTracker.ensureDaemonReady();
  return ready.available;
}


function openBuiltInHerdrPseudoterminal(
  tracker: HerdrSessionTracker,
  address: string,
  title: string
): void {
  const existing = attachedTerminals.get(address);
  if (existing) {
    existing.show(false);
    return;
  }

  const writeEmitter = new vscode.EventEmitter<string>();
  const closeEmitter = new vscode.EventEmitter<number | void>();
  const decoder = new TextDecoder("utf-8");
  let stream: HcAttachStream | undefined;
  const pendingInput: string[] = [];
  let disposed = false;

  const pty: vscode.Pseudoterminal = {
    onDidWrite: writeEmitter.event,
    onDidClose: closeEmitter.event,
    open: (dims) => {
      void (async () => {
        try {
          const cols = dims?.columns && dims.columns > 0 ? dims.columns : 120;
          const rows = dims?.rows && dims.rows > 0 ? dims.rows : 36;
          const attached = await tracker.client.attach({
            terminal: address,
            cols,
            rows,
            history: 1000,
            resize_notifications: true
          });
          if (disposed) {
            attached.close();
            return;
          }
          stream = attached;
          attached.focus(true);
          if (pendingInput.length > 0) {
            const queued = pendingInput.splice(0, pendingInput.length);
            for (const chunk of queued) {
              attached.writeData(chunk);
            }
          }
          attached.on("data", (chunk: Buffer) => {
            const text = decoder.decode(chunk, { stream: true });
            if (text) {
              writeEmitter.fire(text);
            }
          });
          attached.on("close", (reason: string) => {
            const tail = decoder.decode();
            if (tail) {
              writeEmitter.fire(tail);
            }
            writeEmitter.fire(`\r\n\x1b[90m[herdr-core detached: ${reason}]\x1b[0m\r\n`);
            stream = undefined;
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          writeEmitter.fire(`\x1b[31m[herdr-core attach failed: ${msg}]\x1b[0m\r\n`);
        }
      })();
    },
    close: () => {
      disposed = true;
      attachedTerminals.delete(address);
      attachedTerminalMeta.delete(address);
      persistAttachedTerminals();
      stream?.close();
      stream = undefined;
      writeEmitter.dispose();
      closeEmitter.dispose();
    },
    handleInput: (data) => {
      if (stream) {
        stream.writeData(data);
      } else {
        pendingInput.push(data);
      }
    },
    setDimensions: (dims) => {
      stream?.resize(dims.columns, dims.rows);
    }
  };

  const terminal = vscode.window.createTerminal({
    name: `Herdr: ${title} (${address})`,
    pty,
    location: terminalLocation(),
    iconPath: new vscode.ThemeIcon("terminal"),
    isTransient: true
  });
  attachedTerminals.set(address, terminal);
  attachedTerminalMeta.set(address, title);
  persistAttachedTerminals();
  terminal.show(false);
}

export async function restoreBuiltInHerdrTerminals(): Promise<void> {
  if (!activeTracker || !activeTracker.isDaemonAvailable() || !workspaceState || isDisposing) {
    return;
  }
  const saved = workspaceState.get<PersistedHerdrTerminal[]>(PERSISTED_HERDR_TERMINALS_KEY);
  if (!saved?.length) {
    return;
  }
  const liveSet = new Set(
    activeTracker
      .getTerminals()
      .filter((term) => term.state === "live")
      .map((term) => term.address)
  );
  for (const item of saved) {
    if (!item?.address || isDisposing) {
      continue;
    }
    if (!liveSet.has(item.address)) {
      attachedTerminalMeta.delete(item.address);
      continue;
    }
    if (!attachedTerminals.has(item.address)) {
      openBuiltInHerdrPseudoterminal(activeTracker, item.address, item.title || item.address);
    }
  }
  persistAttachedTerminals();
}

export async function openHerdrResume(
  session: AgentSession,
  context?: vscode.ExtensionContext
): Promise<boolean> {
  if (session.provider === "cursor-ide" || session.provider === "chat" || session.provider === "alma") {
    vscode.window.showWarningMessage(t("warning.herdrUnsupportedSession"));
    return false;
  }

  const tracker = activeTracker;
  if (!tracker) {
    void promptStartHerdrDaemon(undefined);
    return false;
  }
  if (!tracker.isDaemonAvailable()) {
    const ready = await tracker.ensureDaemonReady({ forceStart: true });
    if (!ready.available) {
      if (!ready.hcInstalled) {
        void promptInstallHerdrCore(tracker);
      } else {
        void promptStartHerdrDaemon(tracker);
      }
      return false;
    }
  }

  const match = tracker.resolve(session);
  let address = match?.kind === "live" ? match.address : undefined;
  let spaceId = match?.spaceId;

  if (!address) {
    const cmd = buildResumeCommand(session);
    const labels: Record<string, string> = {
      "alma.session": `${session.provider}:id:${session.id}`
    };
    if (session.projectPath) {
      labels.workspace = session.projectPath;
    }

    const created = await tracker.client.runTerminal({
      cwd: session.projectPath || undefined,
      line: cmd,
      keep: true,
      labels
    });
    address = created.address;

    const targetSpaceId =
      spaceId ||
      (session.projectPath ? tracker.getSpaceByFolder(session.projectPath)?.id : undefined);
    if (targetSpaceId) {
      spaceId = targetSpaceId;
      if (tracker.herdrApp.isAvailable()) {
        await tracker.herdrApp.keepTerminalInSpace(address, targetSpaceId).catch(() => undefined);
      }
    } else if (session.projectPath && tracker.herdrApp.isAvailable()) {
      const ensured = await tracker.herdrApp
        .ensureSpaceForTerminal(
          deriveSpaceNameFromFolder(session.projectPath),
          session.projectPath,
          address
        )
        .catch(() => undefined);
      if (ensured?.spaceId) {
        spaceId = ensured.spaceId;
      }
    }

    await tracker.markLaunchedInHerdr(session, { address, spaceId });
    void tracker.refresh();
  }

  await openHerdrTerminalByAddress(tracker, address, spaceId, session.title);
  if (!shouldUseGhosttyForHerdr(herdrDisplayMode())) {
    void maybeRecommendHerdrBridge(context ?? extensionContext, tracker);
  }
  return true;
}

async function openHerdrTerminalByAddress(
  tracker: HerdrSessionTracker,
  address: string,
  spaceId: string | undefined,
  title: string
): Promise<void> {
  const display = herdrDisplayMode();
  const useGhostty = shouldUseGhosttyForHerdr(display);

  if (useGhostty) {
    const cwd = tracker.getTerminalByAddress(address)?.cwd;
    if (await openHerdrInGhostty(address, cwd)) {
      return;
    }
  }

  if (display === "herdrApp" && tracker.herdrApp.isAvailable()) {
    if (spaceId) {
      await tracker.herdrApp.selectSpace(spaceId).catch(() => undefined);
    }
    await tracker.herdrApp.activateHerdrApp();
    return;
  }

  const bridgeApi = tracker.getBridgeApi();
  const location = terminalLocationSetting();
  const bridgeSupportsLocation = bridgeApi?.supportsTerminalLocation === true;
  const canUseBridge =
    !useGhostty &&
    display === "auto" &&
    bridgeApi &&
    (bridgeSupportsLocation || location !== "panel");
  if (canUseBridge) {
    try {
      await bridgeApi.openTerminal(address, undefined, { location });
      return;
    } catch {
      // fall back to built-in Pseudoterminal
    }
  }

  const hasHerdrBridge = Boolean(
    vscode.extensions.getExtension("lucacicii.herdr-core-bridge") ??
      vscode.extensions.getExtension("lucacicii.herdr-bridge")
  );
  const canUseBridgeCommand =
    !useGhostty &&
    display === "auto" &&
    hasHerdrBridge &&
    (bridgeSupportsLocation || location !== "panel");
  if (canUseBridgeCommand) {
    try {
      await vscode.commands.executeCommand(
        "herdrBridge.openTerminal",
        bridgeSupportsLocation ? { terminalId: address, location } : address
      );
      return;
    } catch {
      // fall back to built-in Pseudoterminal if command fails
    }
  }

  const shortTitle = title.length > 32 ? `${title.slice(0, 31)}...` : title;
  openBuiltInHerdrPseudoterminal(tracker, address, shortTitle);
}

function describeHerdrTerminal(term: HcTerminal): string {
  const name = term.name?.trim() || term.title?.trim() || term.address;
  return term.state ? `${name} · ${term.state}` : name;
}

export async function revealHerdrTerminal(session: AgentSession): Promise<boolean> {
  const tracker = activeTracker;
  if (!tracker || !tracker.isDaemonAvailable()) {
    vscode.window.showWarningMessage(t("warning.herdrDaemonOffline"));
    return false;
  }
  const match = tracker.resolve(session);
  if (match?.kind !== "live" || !match.address) {
    vscode.window.showWarningMessage(t("warning.herdrNoLiveTerminal"));
    return false;
  }
  await openHerdrTerminalByAddress(tracker, match.address, match.spaceId, session.title);
  return true;
}

export async function revealHerdrTerminalByAddress(
  address: string,
  spaceId?: string,
  title?: string
): Promise<boolean> {
  const tracker = activeTracker;
  if (!tracker || !tracker.isDaemonAvailable()) {
    vscode.window.showWarningMessage(t("warning.herdrDaemonOffline"));
    return false;
  }
  await openHerdrTerminalByAddress(tracker, address, spaceId, title ?? address);
  return true;
}

export type HerdrLinkOutcome =
  | { ok: true }
  | { ok: false; reason: "runs-other-session"; detail: string }
  | { ok: false; reason: "write-failed"; detail: string };

export type HerdrUnlinkOutcome = { ok: true } | { ok: false; reason: "write-failed"; detail: string };

/**
 * Link one session onto one terminal, with the guard the interactive command uses: a
 * terminal that demonstrably runs another session refuses the label instead of writing
 * one that the next `/new`-aware lookup contradicts.
 */
export async function linkSessionToTerminalByAddress(
  tracker: HerdrSessionTracker,
  session: Pick<AgentSession, "provider" | "id">,
  address: string
): Promise<HerdrLinkOutcome> {
  const term = tracker.getTerminals().find((candidate) => candidate.address === address);
  if (term) {
    const running = tracker.runsOtherSession(term, session);
    if (running) {
      return { ok: false, reason: "runs-other-session", detail: running };
    }
  }
  try {
    await tracker.client.setLabels(address, {
      "alma.session": herdrSessionLabel(session.provider, session.id),
      "alma.session.unlinked": ""
    });
  } catch (error) {
    return {
      ok: false,
      reason: "write-failed",
      detail: error instanceof Error ? error.message : String(error)
    };
  }
  const spaceId = tracker.getSpaceByFolder(term?.cwd || term?.labels?.workspace || "")?.id;
  await tracker.markLaunchedInHerdr(session, { address, spaceId });
  void tracker.refresh();
  return { ok: true };
}

/**
 * Remove one terminal's link to a session. The empty value removes the `alma.session` key
 * and the tombstone stops the id being re-derived from the resume flag in argv until a
 * new link or a live adoption writes the label again. The session's recorded Herdr entry
 * is dropped only when no other terminal still carries the label.
 */
export async function unlinkSessionFromTerminalByAddress(
  tracker: HerdrSessionTracker,
  session: Pick<AgentSession, "provider" | "id">,
  address: string
): Promise<HerdrUnlinkOutcome> {
  try {
    await tracker.client.setLabels(address, {
      "alma.session": "",
      "alma.session.unlinked": String(Date.now())
    });
  } catch (error) {
    return {
      ok: false,
      reason: "write-failed",
      detail: error instanceof Error ? error.message : String(error)
    };
  }
  const remaining = tracker
    .labeledTerminals(session)
    .filter((term) => term.address !== address);
  if (remaining.length === 0) {
    await tracker.forgetSession(session);
  }
  await tracker.refresh();
  return { ok: true };
}

export async function linkHerdrTerminal(session: AgentSession): Promise<boolean> {
  const tracker = activeTracker;
  if (!tracker || !tracker.isDaemonAvailable()) {
    vscode.window.showWarningMessage(t("warning.herdrDaemonOffline"));
    return false;
  }
  const live = tracker.getTerminals().filter((term) => term.state === "live");
  if (live.length === 0) {
    vscode.window.showWarningMessage(t("warning.herdrNoLiveTerminal"));
    return false;
  }
  const picked = await vscode.window.showQuickPick(
    live.map((term) => ({
      label: describeHerdrTerminal(term),
      description: term.cwd ?? "",
      detail: term.address,
      term
    })),
    {
      title: t("dialog.linkHerdrTerminalTitle"),
      placeHolder: t("dialog.linkHerdrTerminalPlaceholder"),
      matchOnDescription: true,
      matchOnDetail: true
    }
  );
  if (!picked) {
    return false;
  }
  const address = picked.term.address;
  const result = await linkSessionToTerminalByAddress(tracker, session, address);
  if (!result.ok) {
    if (result.reason === "runs-other-session") {
      vscode.window.showWarningMessage(
        t("warning.herdrTerminalRunsOtherSession", session.provider, result.detail)
      );
    } else {
      vscode.window.showErrorMessage(t("error.herdrLabelWriteFailed", result.detail));
    }
    return false;
  }
  vscode.window.showInformationMessage(t("notification.herdrLinked", picked.label));
  return true;
}

export async function unlinkHerdrTerminal(session: AgentSession): Promise<boolean> {
  const tracker = activeTracker;
  if (!tracker || !tracker.isDaemonAvailable()) {
    vscode.window.showWarningMessage(t("warning.herdrDaemonOffline"));
    return false;
  }
  // One session can be labelled onto several terminals, and a finished terminal's label keeps
  // resurrecting the badge through recordMatchedFromTerminals, so clear every label naming it.
  const addresses = tracker.labeledTerminals(session).map((term) => term.address);
  for (const address of addresses) {
    try {
      await tracker.client.setLabels(address, {
        "alma.session": "",
        "alma.session.unlinked": String(Date.now())
      });
    } catch (error) {
      vscode.window.showErrorMessage(
        t("error.herdrLabelWriteFailed", error instanceof Error ? error.message : String(error))
      );
      return false;
    }
  }
  await tracker.forgetSession(session);
  if (addresses.length > 0) {
    await tracker.refresh();
    const remaining = tracker.labeledTerminals(session).length;
    if (remaining > 0) {
      vscode.window.showWarningMessage(t("warning.herdrUnlinkLabelStuck", remaining));
    }
  }
  vscode.window.showInformationMessage(
    addresses.length > 0
      ? t("notification.herdrUnlinkedMany", addresses.length)
      : t("notification.herdrUnlinked")
  );
  return true;
}

export interface LaunchCommandInHerdrResult {
  launched: boolean;
  prefillAddress?: string;
}

export async function launchCommandInHerdr(options: {
  cwd: string;
  command: string;
  name?: string;
  labels?: Record<string, string>;
  spaceId?: string;
}): Promise<LaunchCommandInHerdrResult> {
  const tracker = activeTracker;
  if (!tracker || !tracker.isDaemonAvailable()) {
    return { launched: false };
  }

  const liveNames = tracker
    .getTerminals()
    .filter((term) => term.state === "live" && term.name)
    .map((term) => term.name as string);
  const uniqueName = resolveUniqueHerdrTerminalName(options.name, liveNames);
  const targetSpaceId =
    options.spaceId ||
    (options.cwd ? tracker.getSpaceByFolder(options.cwd)?.id : undefined);
  const display = herdrDisplayMode();
  const useGhostty = shouldUseGhosttyForHerdr(display);

  const bridgeApi = tracker.getBridgeApi();
  const location = terminalLocationSetting();
  const bridgeSupportsLocation = bridgeApi?.supportsTerminalLocation === true;
  const canUseBridge =
    !useGhostty &&
    display === "auto" &&
    bridgeApi &&
    (bridgeSupportsLocation || location !== "panel");
  if (canUseBridge) {
    let res: { address: string; spaceId?: string };
    try {
      res = await bridgeApi.runAndOpen({
        cwd: options.cwd || undefined,
        line: options.command,
        name: uniqueName,
        labels: options.labels,
        spaceId: targetSpaceId,
        location
      });
    } catch (err) {
      if (uniqueName && isHerdrNameConflictError(err)) {
        res = await bridgeApi.runAndOpen({
          cwd: options.cwd || undefined,
          line: options.command,
          name: undefined,
          labels: options.labels,
          spaceId: targetSpaceId,
          location
        });
      } else {
        throw err;
      }
    }
    if (!res.spaceId && options.cwd && tracker.herdrApp.isAvailable()) {
      await tracker.herdrApp
        .ensureSpaceForTerminal(
          deriveSpaceNameFromFolder(options.cwd),
          options.cwd,
          res.address
        )
        .catch(() => undefined);
      await tracker.refresh();
    }
    void maybeRecommendHerdrBridge(extensionContext, tracker);
    return { launched: true, prefillAddress: res.address };
  }

  let created;
  try {
    created = await tracker.client.runTerminal({
      cwd: options.cwd || undefined,
      line: options.command,
      name: uniqueName,
      keep: true,
      labels: options.labels
    });
  } catch (err) {
    if (uniqueName && isHerdrNameConflictError(err)) {
      created = await tracker.client.runTerminal({
        cwd: options.cwd || undefined,
        line: options.command,
        name: undefined,
        keep: true,
        labels: options.labels
      });
    } else {
      throw err;
    }
  }

  let resolvedSpaceId = targetSpaceId;
  if (tracker.herdrApp.isAvailable()) {
    if (resolvedSpaceId) {
      await tracker.herdrApp.keepTerminalInSpace(created.address, resolvedSpaceId).catch(() => undefined);
    } else if (options.cwd) {
      const ensured = await tracker.herdrApp
        .ensureSpaceForTerminal(
          deriveSpaceNameFromFolder(options.cwd),
          options.cwd,
          created.address
        )
        .catch(() => undefined);
      if (ensured?.spaceId) {
        resolvedSpaceId = ensured.spaceId;
      }
    }
  }
  void tracker.refresh();

  if (useGhostty && (await openHerdrInGhostty(created.address, options.cwd))) {
    return { launched: true, prefillAddress: created.address };
  }

  if (display === "herdrApp" && tracker.herdrApp.isAvailable()) {
    if (resolvedSpaceId) {
      await tracker.herdrApp.selectSpace(resolvedSpaceId).catch(() => undefined);
    }
    await tracker.herdrApp.activateHerdrApp();
    void maybeRecommendHerdrBridge(extensionContext, tracker);
    return { launched: true };
  }

  openBuiltInHerdrPseudoterminal(tracker, created.address, options.name || created.address);
  void maybeRecommendHerdrBridge(extensionContext, tracker);
  return { launched: true };
}

export async function prefillHerdrTerminal(address: string, text: string): Promise<boolean> {
  const bridgeApi = activeTracker?.getBridgeApi();
  if (!bridgeApi?.prefillTerminal) {
    return false;
  }
  try {
    return await bridgeApi.prefillTerminal(address, text);
  } catch {
    return false;
  }
}

function findHerdrVsCodeTerminal(address: string): vscode.Terminal | undefined {
  const suffix = ` (${address})`;
  const matches = vscode.window.terminals.filter((terminal) => {
    if (!terminal.name.startsWith("Herdr: ")) {
      return false;
    }
    return terminal.name === `Herdr: ${address}` || terminal.name.endsWith(suffix);
  });
  return matches.length === 1 ? matches[0] : undefined;
}

export interface HerdrTerminalNoteTarget {
  id: string;
  label: string;
  provider: string;
  projectPath: string;
  terminal?: vscode.Terminal;
  prefill: boolean;
  insertText(text: string): Promise<boolean>;
}

export function listHerdrTerminalNoteTargets(): HerdrTerminalNoteTarget[] {
  const tracker = activeTracker;
  if (!tracker || !tracker.isDaemonAvailable()) {
    return [];
  }
  return tracker
    .getTerminals()
    .filter((term) => term.state === "live")
    .map((term) => {
      const label = term.name?.trim() || term.title?.trim() || term.address;
      const provider = term.status?.app?.trim() || term.foreground?.name?.trim() || "herdr";
      const attached =
        attachedTerminals.get(term.address) ?? findHerdrVsCodeTerminal(term.address);
      if (attached) {
        return {
          id: `herdr:${term.address}`,
          label,
          provider,
          projectPath: term.cwd,
          terminal: attached,
          prefill: true,
          insertText: (text: string) => insertTerminalText(attached, text)
        };
      }
      return {
        id: `herdr:${term.address}`,
        label,
        provider,
        projectPath: term.cwd,
        prefill: false,
        insertText: async (text: string) => {
          try {
            await tracker.client.call("terminal.send", {
              terminal: term.address,
              text,
              force: false
            });
            return true;
          } catch {
            return false;
          }
        }
      };
    });
}


