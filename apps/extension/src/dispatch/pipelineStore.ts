import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  dispatchPipelineStorePath,
  type DispatchPipelineStoreFile
} from "@agent-resume/core/extension";

export const MAX_HANDLED_EVENT_KEYS = 300;

type StoreChangeListener = (panelHome: string, chatId: string, store: DispatchPipelineStoreFile) => void;

const storeMutationChains = new Map<string, Promise<unknown>>();
const storeChangeListeners = new Set<StoreChangeListener>();

function storeKey(panelHome: string, chatId: string): string {
  return `${path.resolve(panelHome)}\0${chatId}`;
}

export function createEmptyPipelineStore(chatId?: string): DispatchPipelineStoreFile {
  return {
    version: 1,
    ...(chatId ? { chatId } : {}),
    pipelines: [],
    pendingDecisions: [],
    pendingFollowUpsByTaskId: {},
    retiredTasksById: {},
    transitionSeqByTaskId: {},
    handledEventKeys: [],
    pendingWakeups: []
  };
}

function normalizePipelineStore(raw: unknown, fallbackChatId?: string): DispatchPipelineStoreFile {
  const empty = createEmptyPipelineStore(fallbackChatId);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return empty;
  }
  const obj = raw as Partial<DispatchPipelineStoreFile>;
  const resolvedChatId =
    (typeof obj.chatId === "string" && obj.chatId.trim() ? obj.chatId.trim() : undefined) ??
    (Array.isArray(obj.pipelines) ? obj.pipelines.find((p) => typeof p?.chatId === "string")?.chatId : undefined) ??
    fallbackChatId;
  return {
    version: 1,
    ...(resolvedChatId ? { chatId: resolvedChatId } : {}),
    pipelines: Array.isArray(obj.pipelines) ? obj.pipelines : [],
    pendingDecisions: Array.isArray(obj.pendingDecisions) ? obj.pendingDecisions : [],
    pendingFollowUpsByTaskId:
      obj.pendingFollowUpsByTaskId && typeof obj.pendingFollowUpsByTaskId === "object" && !Array.isArray(obj.pendingFollowUpsByTaskId)
        ? obj.pendingFollowUpsByTaskId
        : {},
    retiredTasksById:
      obj.retiredTasksById && typeof obj.retiredTasksById === "object" && !Array.isArray(obj.retiredTasksById)
        ? obj.retiredTasksById
        : {},
    transitionSeqByTaskId:
      obj.transitionSeqByTaskId && typeof obj.transitionSeqByTaskId === "object" && !Array.isArray(obj.transitionSeqByTaskId)
        ? obj.transitionSeqByTaskId
        : {},
    handledEventKeys: Array.isArray(obj.handledEventKeys)
      ? obj.handledEventKeys.filter((item): item is string => typeof item === "string")
      : [],
    pendingWakeups: Array.isArray(obj.pendingWakeups) ? obj.pendingWakeups : []
  };
}

export function loadPipelineStore(panelHome: string, chatId: string): DispatchPipelineStoreFile {
  const filePath = dispatchPipelineStorePath(panelHome, chatId);
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    return normalizePipelineStore(JSON.parse(raw), chatId);
  } catch {
    return createEmptyPipelineStore(chatId);
  }
}

/**
 * Scan `<panelHome>/dispatch/pipelines-*.json` on extension startup so `PipelineWatcher`
 * automatically resumes tracking active/queued pipelines, pending follow-ups, and wakeups
 * across VS Code reloads even before the user reopens a Long Chat tab.
 */
export function discoverPersistedPipelineChats(
  panelHome: string
): Array<{ chatId: string; store: DispatchPipelineStoreFile }> {
  const dispatchDir = path.join(panelHome, "dispatch");
  let entries: string[];
  try {
    entries = fs.readdirSync(dispatchDir);
  } catch {
    return [];
  }
  const results: Array<{ chatId: string; store: DispatchPipelineStoreFile }> = [];
  for (const name of entries) {
    if (!name.startsWith("pipelines-") || !name.endsWith(".json")) {
      continue;
    }
    try {
      const raw = fs.readFileSync(path.join(dispatchDir, name), "utf8");
      const store = normalizePipelineStore(JSON.parse(raw));
      if (!store.chatId) {
        continue;
      }
      const hasWork =
        store.pipelines.some(
          (p) =>
            p.status === "active" ||
            p.status === "queued" ||
            p.status === "waiting_user" ||
            p.status === "blocked"
        ) ||
        Object.values(store.pendingFollowUpsByTaskId).some((list) => list.length > 0) ||
        store.pendingWakeups.length > 0 ||
        store.pendingDecisions.length > 0;
      if (hasWork) {
        results.push({ chatId: store.chatId, store });
      }
    } catch {
      /* ignore corrupt or partial store files */
    }
  }
  return results;
}

function writePipelineStoreAtomic(
  panelHome: string,
  chatId: string,
  store: DispatchPipelineStoreFile
): void {
  if (store.handledEventKeys.length > MAX_HANDLED_EVENT_KEYS) {
    store.handledEventKeys = store.handledEventKeys.slice(-MAX_HANDLED_EVENT_KEYS);
  }
  const filePath = dispatchPipelineStorePath(panelHome, chatId);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const serialized = JSON.stringify(store);
  const tmp = `${filePath}.${process.pid}.${crypto.randomUUID().slice(0, 6)}.tmp`;
  fs.writeFileSync(tmp, serialized, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

/**
 * Subscribe to atomic writes of any chat's pipeline store.
 * Returns an unsubscribe function.
 */
export function onPipelineStoreChanged(listener: StoreChangeListener): () => void {
  storeChangeListeners.add(listener);
  return () => {
    storeChangeListeners.delete(listener);
  };
}

/**
 * Single-writer serialized read-modify-write for `pipelines-<chatHash>.json`.
 *
 * Global lock order invariant: `withChatDispatchMutex(chatId)` MUST ALWAYS be acquired
 * outside `mutatePipelineStore`; `updater` must be pure in-memory mutation only and
 * NEVER invoke Herdr, dispatch operations, or `withChatDispatchMutex`.
 */
export function mutatePipelineStore<T>(
  panelHome: string,
  chatId: string,
  updater: (store: DispatchPipelineStoreFile) => T
): Promise<T> {
  const key = storeKey(panelHome, chatId);
  const prev = storeMutationChains.get(key) ?? Promise.resolve();
  const next = prev.then(
    () => executeMutation(panelHome, chatId, updater),
    () => executeMutation(panelHome, chatId, updater)
  );
  const tail = next.then(
    () => undefined,
    () => undefined
  );
  storeMutationChains.set(key, tail);
  void tail.finally(() => {
    if (storeMutationChains.get(key) === tail) {
      storeMutationChains.delete(key);
    }
  });
  return next;
}

function executeMutation<T>(
  panelHome: string,
  chatId: string,
  updater: (store: DispatchPipelineStoreFile) => T
): T {
  const current = loadPipelineStore(panelHome, chatId);
  current.chatId = chatId;
  const before = JSON.stringify(current);
  const result = updater(current);
  current.chatId = chatId;
  if (current.handledEventKeys.length > MAX_HANDLED_EVENT_KEYS) {
    current.handledEventKeys = current.handledEventKeys.slice(-MAX_HANDLED_EVENT_KEYS);
  }
  const after = JSON.stringify(current);
  if (after !== before) {
    writePipelineStoreAtomic(panelHome, chatId, current);
    const snapshot = normalizePipelineStore(JSON.parse(after), chatId);
    for (const listener of storeChangeListeners) {
      try {
        listener(panelHome, chatId, snapshot);
      } catch {
        /* listener isolation */
      }
    }
  }
  return result;
}
