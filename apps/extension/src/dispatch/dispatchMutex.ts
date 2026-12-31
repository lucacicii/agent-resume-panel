import type { ChatTurnKind } from "@agent-resume/core/extension";

const chatMutexChains = new Map<string, Promise<unknown>>();

export interface ChatTurnContext {
  currentTurnKind: ChatTurnKind;
  lastUserMessage?: { id: string; text: string };
}

const chatTurnContexts = new Map<string, ChatTurnContext>();

type PipelineMutationNotifier = (
  panelHome: string,
  chatId: string,
  reason: string,
  launchedTaskId?: string
) => void;
let mutationNotifier: PipelineMutationNotifier | undefined;

/**
 * Per-chat in-process write mutex shared across UDS RPC handlers, `PipelineWatcher`,
 * and UI decision handlers.
 *
 * Global lock order: ALWAYS `withChatDispatchMutex(chatId)` outermost -> `mutatePipelineStore(chatId)` innermost.
 * Never wrap read-only queries in this mutex.
 */
export function withChatDispatchMutex<T>(chatId: string, fn: () => Promise<T>): Promise<T> {
  const prev = chatMutexChains.get(chatId) ?? Promise.resolve();
  const next = prev.then(
    () => fn(),
    () => fn()
  );
  const tail = next.then(
    () => undefined,
    () => undefined
  );
  chatMutexChains.set(chatId, tail);
  void tail.finally(() => {
    if (chatMutexChains.get(chatId) === tail) {
      chatMutexChains.delete(chatId);
    }
  });
  return next;
}

export function setChatTurnContext(chatId: string, ctx: Partial<ChatTurnContext>): void {
  const current = chatTurnContexts.get(chatId) ?? { currentTurnKind: "idle" as ChatTurnKind };
  const updated: ChatTurnContext = {
    currentTurnKind: ctx.currentTurnKind ?? current.currentTurnKind,
    lastUserMessage: "lastUserMessage" in ctx ? ctx.lastUserMessage : current.lastUserMessage
  };
  chatTurnContexts.set(chatId, updated);
}

export function getChatTurnContext(chatId: string): ChatTurnContext {
  return chatTurnContexts.get(chatId) ?? { currentTurnKind: "idle" };
}

export function clearChatTurnContext(chatId: string): void {
  chatTurnContexts.delete(chatId);
}

export function setPipelineMutationNotifier(notifier: PipelineMutationNotifier | undefined): void {
  mutationNotifier = notifier;
}

export function notifyPipelineMutated(
  panelHome: string,
  chatId: string,
  reason: string,
  launchedTaskId?: string
): void {
  if (!mutationNotifier) {
    return;
  }
  try {
    mutationNotifier(panelHome, chatId, reason, launchedTaskId);
  } catch {
    /* isolate listener failures */
  }
}
