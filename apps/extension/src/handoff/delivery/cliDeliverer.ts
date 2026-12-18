import * as vscode from "vscode";
import { AgentProvider } from "../../history";
import { ensureHerdrForHandoff, launchCommandInHerdr } from "../../terminal/herdrTerminal";
import { terminalLocation } from "../../terminal/terminalLocation";
import { HandoffDeliverer } from "./types";
import { writeHandoffFile } from "./handoffFileWriter";
import { buildHandoffCliLaunchCommand } from "./cliLaunch";
import { getHandoffTargetLabel } from "../targets";

export const cliHandoffDeliverer: HandoffDeliverer = {
  channel: "cli",

  canDeliver() {
    return true;
  },

  async deliver(input, deps) {
    const filePath =
      input.handoffFilePath ??
      (await writeHandoffFile(
        deps.panelHome,
        input.source.kind === "cli" ? input.source.session.provider : input.source.record.provider,
        input.source.kind === "cli" ? input.source.session.id : input.source.record.id,
        input.composedMessage
      ));

    const provider = input.targetProvider as AgentProvider;
    const launchCommand = buildHandoffCliLaunchCommand(
      provider,
      input.projectPath,
      input.composedMessage,
      filePath
    );

    const terminalName = `Handoff → ${getHandoffTargetLabel(provider)}`;
    if (await ensureHerdrForHandoff()) {
      const launched = await launchCommandInHerdr({
        cwd: input.projectPath,
        command: launchCommand,
        name: terminalName,
        labels: input.projectPath ? { workspace: input.projectPath } : undefined
      });
      if (launched.launched) {
        return {
          channel: "cli",
          detail: filePath
        };
      }
    }

    const terminal = vscode.window.createTerminal({
      name: terminalName,
      cwd: input.projectPath || undefined,
      location: terminalLocation()
    });

    terminal.show();
    terminal.sendText(launchCommand, true);

    return {
      channel: "cli",
      detail: filePath
    };
  }
};
