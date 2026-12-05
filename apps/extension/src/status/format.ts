import { t } from "../i18n";
import {
  type ActiveSessionRuntimeState,
  type SessionRuntimeStatus,
  formatProgressText
} from "./types";

export function runtimeStateShortLabel(state: ActiveSessionRuntimeState): string {
  switch (state) {
    case "needs_input":
      return t("status.state.needsInput");
    case "error":
      return t("status.state.error");
    case "working":
      return t("status.state.working");
    case "done":
      return t("status.state.done");
    case "idle":
      return t("status.state.idle");
  }
}

export function runtimeSourceLabel(source: SessionRuntimeStatus["source"]): string {
  return source === "herdr" ? "Herdr" : "ACP";
}

export function formatRuntimeStatusBadge(status: SessionRuntimeStatus): string {
  const source = runtimeSourceLabel(status.source);
  if (status.state === "inactive") {
    if (status.sourceMeta.source === "herdr" && status.sourceMeta.kind === "unlinked") {
      return t("tree.herdrUnlinked");
    }
    return t("tree.herdrRecorded");
  }

  const label = runtimeStateShortLabel(status.state);
  const progress = formatProgressText(status.progress);
  return progress ? `${source} · ${label} (${progress})` : `${source} · ${label}`;
}

export function formatRuntimeStatusTooltip(status: SessionRuntimeStatus): string {
  const source = runtimeSourceLabel(status.source);
  const details: string[] = [];

  if (status.state === "inactive") {
    if (status.sourceMeta.source === "herdr") {
      details.push(status.sourceMeta.kind);
      if (status.sourceMeta.address) {
        details.push(status.sourceMeta.address);
      }
      if (status.sourceMeta.spaceName) {
        details.push(`space:${status.sourceMeta.spaceName}`);
      }
    }
  } else {
    details.push(runtimeStateShortLabel(status.state));
    if (status.sourceMeta.source === "herdr") {
      if (status.sourceMeta.address) {
        details.push(status.sourceMeta.address);
      }
      if (status.sourceMeta.spaceName) {
        details.push(`space:${status.sourceMeta.spaceName}`);
      }
    }
    const progress = formatProgressText(status.progress);
    if (progress) {
      details.push(progress);
    }
    if (status.detail) {
      details.push(status.detail.slice(0, 80));
    }
  }

  return t("tree.tooltipRuntimeStatus", source, details.join(" · "));
}
