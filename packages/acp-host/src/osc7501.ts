export type Osc7501State = "idle" | "working" | "done" | "blocked" | "error";
export type Osc7501BlockedKind = "permission" | "question" | "auth";

export interface Osc7501Report {
  state: Osc7501State;
  app?: string;
  kind?: Osc7501BlockedKind;
  progress?: number;
}

function sanitizeToken(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 48);
}

/**
 * Format a Herdr-compatible OSC 7501 status sequence:
 * `\x1b]7501;set:state=<state>[:app=<app>][:kind=<kind>][:progress=<0..100>]\x07`
 */
export function formatOsc7501(report: Osc7501Report): string {
  const parts: string[] = [`state=${report.state}`];
  if (report.app) {
    const app = sanitizeToken(report.app);
    if (app) {
      parts.push(`app=${app}`);
    }
  }
  if (report.state === "blocked" && report.kind) {
    parts.push(`kind=${report.kind}`);
  }
  if (
    (report.state === "working" || report.state === "blocked") &&
    typeof report.progress === "number" &&
    Number.isFinite(report.progress)
  ) {
    const clamped = Math.max(0, Math.min(100, Math.round(report.progress)));
    parts.push(`progress=${clamped}`);
  }
  return `\x1b]7501;set:${parts.join(":")}\x07`;
}

/** Format an OSC 0 terminal title sequence. */
export function formatTerminalTitle(title: string): string {
  const clean = title.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 96);
  return `\x1b]0;${clean}\x07`;
}

export function emitOsc7501(
  report: Osc7501Report,
  stream: NodeJS.WriteStream = process.stdout
): void {
  if (!stream.writable) {
    return;
  }
  stream.write(formatOsc7501(report));
}

export function emitTerminalTitle(
  title: string,
  stream: NodeJS.WriteStream = process.stdout
): void {
  if (!stream.writable) {
    return;
  }
  stream.write(formatTerminalTitle(title));
}
