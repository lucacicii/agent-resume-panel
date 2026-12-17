import * as vscode from "vscode";

export interface HerdrWindowState {
  open: string[];
  active?: string;
}

export interface HerdrTerminalInput {
  address: string;
  data: string;
}

export const onDidChangeHerdrWindowsEmitter = new vscode.EventEmitter<HerdrWindowState>();
export const onDidInputHerdrTerminalEmitter = new vscode.EventEmitter<HerdrTerminalInput>();

interface WindowStateProvider {
  order: number;
  getState(): HerdrWindowState;
}

const windowStateProviders = new Set<WindowStateProvider>();
let currentState: HerdrWindowState = { open: [] };

export function registerHerdrWindowStateProvider(
  order: number,
  getState: () => HerdrWindowState
): vscode.Disposable {
  const provider: WindowStateProvider = { order, getState };
  windowStateProviders.add(provider);
  refreshHerdrWindowState();
  return new vscode.Disposable(() => {
    windowStateProviders.delete(provider);
  });
}

export function refreshHerdrWindowState(): void {
  const open = new Set<string>();
  const states: Array<{ order: number; state: HerdrWindowState }> = [];
  for (const provider of windowStateProviders) {
    const state = provider.getState();
    for (const address of state.open) {
      if (address) {
        open.add(address);
      }
    }
    states.push({ order: provider.order, state });
  }
  const sortedOpen = [...open].sort();
  states.sort((a, b) => a.order - b.order);
  let active: string | undefined;
  for (const { state } of states) {
    if (state.active && open.has(state.active)) {
      active = state.active;
      break;
    }
  }
  if (
    active === currentState.active &&
    sortedOpen.length === currentState.open.length &&
    sortedOpen.every((address, index) => address === currentState.open[index])
  ) {
    return;
  }
  currentState = active ? { open: sortedOpen, active } : { open: sortedOpen };
  onDidChangeHerdrWindowsEmitter.fire(currentState);
}

export function getCurrentHerdrWindowState(): HerdrWindowState {
  return currentState;
}
