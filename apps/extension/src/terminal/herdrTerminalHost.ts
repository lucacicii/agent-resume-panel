import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vscode from "vscode";
import type { HerdrSessionTracker } from "../herdr/herdrSessionTracker";

export {
  BracketedPasteTracker,
  classifyHerdrTabSnapshot,
  formatLocalAutoExitCommand,
  formatTerminalPaste,
  HERDR_EXIT_CHECK_TIMEOUT_MS,
  type KittyMediaRewriteState,
  OutputBatcher,
  resolveHerdrMissingSnapshotClose,
  resolveHerdrRemoteCloseAction,
  rewriteKittyFileMediaToDirect
} from "./herdrStreamUtils";

export interface HerdrTerminalHost {
  open(tracker: HerdrSessionTracker, address: string, title: string): void;
  reveal(address: string): boolean;
  has(address: string): boolean;
  sendInput(address: string, text: string, preserveFocus?: boolean): Promise<boolean>;
  disposeAll(): void;
}

export interface ResolvedWebviewFonts {
  fontPaths: string[];
  resourceRoots: vscode.Uri[];
}

function firstExisting(candidates: string[]): string | undefined {
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Ignore inaccessible paths
    }
  }
  return undefined;
}

function findUserConfiguredMonoFont(fontFamilySetting: string): string | undefined {
  const families = fontFamilySetting
    .split(",")
    .map((part) => part.trim().replace(/^['"]|['"]$/g, ""))
    .filter((part) => part.length > 0 && !/^(monospace|ui-monospace|sans-serif|serif)$/i.test(part));
  if (families.length === 0) {
    return undefined;
  }

  const home = os.homedir();
  const dirs =
    process.platform === "darwin"
      ? [path.join(home, "Library", "Fonts"), "/Library/Fonts", "/System/Library/Fonts"]
      : process.platform === "win32"
        ? [
            path.join(process.env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "Microsoft", "Windows", "Fonts"),
            path.join(process.env.WINDIR || "C:\\Windows", "Fonts")
          ]
        : [path.join(home, ".local", "share", "fonts"), "/usr/local/share/fonts", "/usr/share/fonts"];

  const normalizedTargets = families.map((f) => f.toLowerCase().replace(/[\s_-]+/g, ""));
  for (const dir of dirs) {
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const target of normalizedTargets) {
      const match = entries.find((name) => {
        const lower = name.toLowerCase();
        if (!/\.(ttf|otf|ttc)$/.test(lower)) {
          return false;
        }
        if (/italic|oblique|bold/i.test(lower)) {
          return false;
        }
        const stem = lower.replace(/\.[^.]+$/, "").replace(/[\s_-]+/g, "");
        return stem.includes(target);
      });
      if (match) {
        return path.join(dir, match);
      }
    }
  }
  return undefined;
}

function resolveExplicitFontPath(raw: string): string | undefined {
  const trimmed = raw.trim().replace(/^['"]|['"]$/g, "");
  if (!trimmed) {
    return undefined;
  }
  const expanded = trimmed.startsWith("~/")
    ? path.join(os.homedir(), trimmed.slice(2))
    : trimmed;
  if (!path.isAbsolute(expanded)) {
    return undefined;
  }
  try {
    if (fs.existsSync(expanded) && fs.statSync(expanded).isFile()) {
      return expanded;
    }
  } catch {
    // Ignore inaccessible paths
  }
  return undefined;
}

/**
 * Discovers local system monospace + CJK fonts for restty's text-shaper so the Webview
 * stays 100% offline with zero external CDN fetches.
 */
export function resolveLocalTerminalFonts(customFontFamily = ""): ResolvedWebviewFonts {
  const terminalCfg = vscode.workspace.getConfiguration("terminal.integrated");
  const editorCfg = vscode.workspace.getConfiguration("editor");
  const configuredFamily =
    customFontFamily.trim() ||
    terminalCfg.get<string>("fontFamily", "").trim() ||
    editorCfg.get<string>("fontFamily", "").trim();

  const home = os.homedir();
  let monoCandidates: string[];
  let cjkCandidates: string[];

  if (process.platform === "darwin") {
    // Prefer static Regular Menlo over variable SFNSMono (whose default wght axis is ~295 Light).
    monoCandidates = [
      "/System/Library/Fonts/Menlo.ttc",
      "/System/Library/Fonts/Monaco.ttf",
      "/System/Library/Fonts/SFNSMono.ttf",
      "/System/Library/Fonts/Supplemental/Courier New.ttf"
    ];
    cjkCandidates = [
      "/System/Library/Fonts/Hiragino Sans GB.ttc",
      "/System/Library/Fonts/PingFang.ttc",
      "/System/Library/Fonts/Supplemental/Arial Unicode.ttf"
    ];
  } else if (process.platform === "win32") {
    const winFonts = path.join(process.env.WINDIR || "C:\\Windows", "Fonts");
    monoCandidates = [
      path.join(winFonts, "CascadiaMono.ttf"),
      path.join(winFonts, "CascadiaCode.ttf"),
      path.join(winFonts, "consola.ttf"),
      path.join(winFonts, "cour.ttf")
    ];
    cjkCandidates = [
      path.join(winFonts, "msyh.ttc"),
      path.join(winFonts, "simhei.ttf"),
      path.join(winFonts, "YuGothR.ttc")
    ];
  } else {
    monoCandidates = [
      path.join(home, ".local/share/fonts/JetBrainsMonoNerdFontMono-Regular.ttf"),
      "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
      "/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf",
      "/usr/share/fonts/truetype/ubuntu/UbuntuMono-R.ttf",
      "/usr/share/fonts/opentype/noto/NotoSansMono-Regular.ttf",
      "/usr/share/fonts/TTF/DejaVuSansMono.ttf"
    ];
    cjkCandidates = [
      "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
      "/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc",
      "/usr/share/fonts/truetype/wqy/wqy-microhei.ttc",
      "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc"
    ];
  }

  const fontPaths: string[] = [];
  const explicitPath = customFontFamily ? resolveExplicitFontPath(customFontFamily) : undefined;
  if (explicitPath) {
    fontPaths.push(explicitPath);
  }
  const configuredMono =
    !explicitPath && configuredFamily ? findUserConfiguredMonoFont(configuredFamily) : undefined;
  if (configuredMono) {
    fontPaths.push(configuredMono);
  }
  const primaryMono = firstExisting(monoCandidates);
  if (primaryMono && !fontPaths.includes(primaryMono)) {
    fontPaths.push(primaryMono);
  }
  const cjk = firstExisting(cjkCandidates);
  if (cjk && !fontPaths.includes(cjk)) {
    fontPaths.push(cjk);
  }

  const uniqueDirs = new Set(fontPaths.map((p) => path.dirname(p)));
  const resourceRoots = Array.from(uniqueDirs, (dir) => vscode.Uri.file(dir));
  return { fontPaths, resourceRoots };
}
