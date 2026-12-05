import type { RequestPermissionRequest, RequestPermissionResponse } from "@agentclientprotocol/sdk" with { "resolution-mode": "import" };
import * as vscode from "vscode";
import { t } from "../../i18n";
import { getActiveAcpStatusTracker } from "../../status/acpStatusTracker";
import { autoApprovePermissions } from "../config";

export async function requestPermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
  const title = params.toolCall.title ?? t("quickpick.acpPermissionDefaultTitle");

  if (autoApprovePermissions()) {
    const allow = params.options.find((option) => option.kind === "allow_once" || option.kind === "allow_always");
    if (allow) {
      return { outcome: { outcome: "selected", optionId: allow.optionId } };
    }
  }

  const statusTracker = getActiveAcpStatusTracker();
  statusTracker?.markPermissionPending(params.sessionId, title);
  try {
    const picked = await vscode.window.showQuickPick(
      params.options.map((option) => ({
        label: option.name,
        description: option.kind,
        optionId: option.optionId
      })),
      {
        title: t("quickpick.acpPermissionTitle", title),
        placeHolder: t("quickpick.acpPermissionPlaceHolder")
      }
    );

    if (!picked) {
      return { outcome: { outcome: "cancelled" } };
    }

    return { outcome: { outcome: "selected", optionId: picked.optionId } };
  } finally {
    statusTracker?.clearPermissionPending(params.sessionId);
  }
}