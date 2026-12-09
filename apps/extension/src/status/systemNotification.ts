import { spawn } from "node:child_process";

export type NotificationDelivery = "auto" | "vscode" | "system" | "both";

export const NOTIFICATION_DELIVERY_KEY = "notifications.delivery";

const NOTIFICATION_DELIVERY_VALUES: readonly NotificationDelivery[] = [
  "auto",
  "vscode",
  "system",
  "both"
];

const NOTIFICATION_APP_NAME = "Agent Resume Panel";

export function normalizeNotificationDelivery(value: unknown): NotificationDelivery {
  const text = typeof value === "string" ? value.trim() : "";
  return (NOTIFICATION_DELIVERY_VALUES as readonly string[]).includes(text)
    ? (text as NotificationDelivery)
    : "auto";
}

export interface NotificationTargets {
  vsCode: boolean;
  system: boolean;
}

/**
 * `auto` keeps the in-editor toast while the window is focused (it carries the
 * Open action) and switches to native OS notifications once VS Code is in the
 * background, which the in-window toast cannot reach.
 */
export function resolveNotificationTargets(
  delivery: NotificationDelivery,
  windowFocused: boolean
): NotificationTargets {
  switch (delivery) {
    case "vscode":
      return { vsCode: true, system: false };
    case "system":
      return { vsCode: false, system: true };
    case "both":
      return { vsCode: true, system: true };
    case "auto":
    default:
      return windowFocused
        ? { vsCode: true, system: false }
        : { vsCode: false, system: true };
  }
}

/**
 * Deliver a native OS notification. Returns false when the platform has no
 * notification tool or the command failed, so the caller can fall back to the
 * VS Code toast instead of dropping the alert.
 */
export async function sendSystemNotification(body: string): Promise<boolean> {
  const text = body.replace(/\s+/g, " ").trim().slice(0, 300);
  try {
    switch (process.platform) {
      case "darwin":
        return await runCommand("osascript", ["-e", macNotificationScript(text)]);
      case "linux":
        return await runCommand("notify-send", [
          "--app-name",
          NOTIFICATION_APP_NAME,
          NOTIFICATION_APP_NAME,
          text
        ]);
      case "win32":
        return await runCommand("powershell.exe", [
          "-NoProfile",
          "-NonInteractive",
          "-EncodedCommand",
          windowsNotificationScript(text)
        ]);
      default:
        return false;
    }
  } catch {
    return false;
  }
}

function runCommand(command: string, args: string[]): Promise<boolean> {
  // VS Code's extension host runs Node without Promise.withResolvers on older
  // versions, so the executor form stays.
  return new Promise<boolean>((resolve) => {
    const child = spawn(command, args, { stdio: "ignore" });
    child.once("error", () => resolve(false));
    child.once("close", (code) => resolve(code === 0));
  });
}

function macNotificationScript(body: string): string {
  return `display notification ${JSON.stringify(body)} with title ${JSON.stringify(NOTIFICATION_APP_NAME)}`;
}

/**
 * Toast via PowerShell. The PowerShell AUMID is a registered app id, so toasts
 * still render for an unpackaged app; strings travel as base64 to avoid any
 * quoting/injection issue in the script.
 */
function windowsNotificationScript(body: string): string {
  const encodedAppName = Buffer.from(NOTIFICATION_APP_NAME, "utf8").toString("base64");
  const encodedBody = Buffer.from(body, "utf8").toString("base64");
  const script = `
$ErrorActionPreference = 'Stop'
$title = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedAppName}'))
$body = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedBody}'))
$xmlText = '<toast><visual><binding template="ToastGeneric"><text>' + [Security.SecurityElement]::Escape($title) + '</text><text>' + [Security.SecurityElement]::Escape($body) + '</text></binding></visual></toast>'
$xml = New-Object Windows.Data.Xml.Dom.XmlDocument
$xml.LoadXml($xmlText)
$toast = New-Object Windows.UI.Notifications.ToastNotification $xml
$appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)
`;
  return Buffer.from(script, "utf16le").toString("base64");
}
