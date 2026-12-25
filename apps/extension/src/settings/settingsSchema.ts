import { providerRegistry, getPluginHomeSettingKey, getPluginSettingPhysicalKey } from "@agent-resume/core/extension";
import type { AgentSettingDef } from "@agent-resume/core/extension";
import { t } from "../i18n";
import { OUTPUT_LANGUAGE_AUTO, OUTPUT_LANGUAGE_OPTIONS } from "../i18n/locales";
import { getOutputLanguageOptionLabel, getUiLanguageOptionLabel } from "../i18n";
import { UI_LANGUAGE_OPTIONS } from "../i18n/locales";

type SettingFieldType = "string" | "number" | "boolean" | "enum" | "stringArray";

export type SettingTier = "general" | "advanced";

type SettingVisibilityValue = string | number | boolean;

export type SettingVisibility =
  | {
      key: string;
      equals?: SettingVisibilityValue;
      notEquals?: SettingVisibilityValue;
      in?: SettingVisibilityValue[];
      notIn?: SettingVisibilityValue[];
    }
  | { allOf: SettingVisibility[] }
  | { anyOf: SettingVisibility[] }
  | { not: SettingVisibility };

export interface SettingField {
  key: string;
  label: string;
  description: string;
  type: SettingFieldType;
  default: string | number | boolean | string[];
  enum?: string[];
  enumLabels?: Record<string, string>;
  minimum?: number;
  maximum?: number;
  tier?: SettingTier;
  visibleWhen?: SettingVisibility;
}

interface SettingGroup {
  id: string;
  title: string;
  description?: string;
  fields: SettingField[];
}

export interface SettingSection {
  id: string;
  title: string;
  description?: string;
  tier?: SettingTier;
  fields?: SettingField[];
  groups?: SettingGroup[];
}

function getSectionFields(section: SettingSection): SettingField[] {
  if (section.groups?.length) {
    return section.groups.flatMap((group) => group.fields);
  }
  return section.fields ?? [];
}

function pluginText(i18nKey: string | undefined, fallback: string): string {
  return i18nKey ? t(i18nKey) : fallback;
}

function buildDataPathFields(): SettingField[] {
  const fields: SettingField[] = [];
  for (const plugin of providerRegistry.syncable()) {
    const home = plugin.manifest.home;
    if (!home) {
      continue;
    }
    fields.push({
      key: getPluginHomeSettingKey(plugin.manifest)!,
      label: home.labelKey
        ? t(home.labelKey)
        : home.label?.trim() || plugin.manifest.label,
      description: home.descriptionKey
        ? t(home.descriptionKey)
        : home.description?.trim() || "",
      type: "string",
      default: home.settingDefault ?? home.defaultPath
    });
  }
  return fields;
}

function settingFieldType(def: AgentSettingDef): SettingFieldType {
  if (def.type) {
    return def.type;
  }
  if (typeof def.defaultValue === "boolean") {
    return "boolean";
  }
  if (typeof def.defaultValue === "number") {
    return "number";
  }
  if (Array.isArray(def.defaultValue)) {
    return "stringArray";
  }
  return "string";
}

function buildFilterFields(): SettingField[] {
  const fields: SettingField[] = [];
  for (const plugin of providerRegistry.all()) {
    for (const def of plugin.manifest.settings ?? []) {
      const fallbackLabel = `${plugin.manifest.label} · ${def.key}`;
      fields.push({
        key: getPluginSettingPhysicalKey(def),
        label: pluginText(def.labelKey, def.label?.trim() || fallbackLabel),
        description: pluginText(def.descriptionKey, def.description?.trim() || ""),
        type: settingFieldType(def),
        default: def.defaultValue,
        ...(def.enum ? { enum: [...def.enum] } : {}),
        ...(def.enumLabels ? { enumLabels: { ...def.enumLabels } } : {}),
        ...(def.minimum !== undefined ? { minimum: def.minimum } : {}),
        ...(def.maximum !== undefined ? { maximum: def.maximum } : {})
      });
    }
  }
  return fields;
}

function buildAcpAgentGroups(): SettingGroup[] {
  const groups: SettingGroup[] = [];
  for (const plugin of providerRegistry.acpPlugins()) {
    const acp = plugin.manifest.acp;
    if (!acp) {
      continue;
    }
    const fallbackDescription = plugin.source === "external" ? acp.description : "";
    groups.push({
      id: plugin.manifest.id,
      title: acp.settingsTitleKey ? t(acp.settingsTitleKey) : plugin.manifest.label,
      ...(acp.settingsDescriptionKey
        ? { description: t(acp.settingsDescriptionKey) }
        : plugin.source === "external"
          ? { description: acp.description }
          : {}),
      fields: [
        {
          key: `acp.agents.${plugin.manifest.id}.command`,
          label: t("settings.fieldAcpLaunchCommandLabel"),
          description: acp.settingsCommandDescriptionKey
            ? t(acp.settingsCommandDescriptionKey)
            : fallbackDescription,
          type: "string",
          default: acp.launch.command
        },
        {
          key: `acp.agents.${plugin.manifest.id}.args`,
          label: t("settings.fieldAcpLaunchArgsLabel"),
          description: acp.settingsArgsDescriptionKey
            ? t(acp.settingsArgsDescriptionKey)
            : fallbackDescription,
          type: "stringArray",
          default: [...acp.launch.args]
        }
      ]
    });
  }
  return groups;
}

export function getSettingSections(): SettingSection[] {
  return [
    {
      id: "general",
      title: t("settings.sectionGeneralTitle"),
      description: t("settings.sectionGeneralDescription"),
      fields: [
        {
          key: "uiLanguage",
          label: t("settings.fieldUiLanguageLabel"),
          description: t("settings.fieldUiLanguageDescription"),
          type: "enum",
          default: "auto",
          enum: [...UI_LANGUAGE_OPTIONS],
          enumLabels: Object.fromEntries(UI_LANGUAGE_OPTIONS.map((value) => [value, getUiLanguageOptionLabel(value)]))
        },
        {
          key: "nestProjectsByDirectory",
          label: t("settings.fieldNestProjectsByDirectoryLabel"),
          description: t("settings.fieldNestProjectsByDirectoryDescription"),
          type: "boolean",
          default: true
        },
        {
          key: "editorNewSessionProvider",
          label: t("settings.fieldEditorNewSessionProviderLabel"),
          description: t("settings.fieldEditorNewSessionProviderDescription"),
          type: "enum",
          default: providerRegistry.defaultNewSessionProviderId(),
          enum: [
            ...providerRegistry.newSessionPlugins().map((p) => p.manifest.id),
            "acp",
            ...providerRegistry.acpPlugins().map((p) => `acp:${p.manifest.id}`)
          ],
          enumLabels: {
            ...Object.fromEntries(
              providerRegistry.newSessionPlugins().map((p) => [
                p.manifest.id,
                p.manifest.editorNewSessionLabelKey
                  ? t(p.manifest.editorNewSessionLabelKey)
                  : p.manifest.label
              ])
            ),
            acp: t("settings.enum.editorNewSessionProviderAcp"),
            ...Object.fromEntries(
              providerRegistry.acpPlugins().map((p) => [`acp:${p.manifest.id}`, `ACP · ${p.manifest.label}`])
            )
          }
        },
        {
          key: "agentTerminalNewSession",
          label: t("settings.fieldAgentTerminalNewSessionLabel"),
          description: t("settings.fieldAgentTerminalNewSessionDescription"),
          type: "enum",
          default: "defaultAgent",
          enum: ["terminal", "defaultAgent"],
          enumLabels: {
            terminal: t("settings.enum.agentTerminalNewSessionTerminal"),
            defaultAgent: t("settings.enum.agentTerminalNewSessionDefaultAgent")
          }
        }
      ]
    },
    {
      id: "catalog",
      title: t("settings.sectionCatalogTitle"),
      tier: "advanced",
      description: t("settings.sectionCatalogDescription"),
      fields: [
        {
          key: "catalog.dbPath",
          label: t("settings.fieldCatalogDbPathLabel"),
          description: t("settings.fieldCatalogDbPathDescription"),
          type: "string",
          default: ""
        },
        {
          key: "catalog.stalePolicy",
          label: t("settings.fieldCatalogStalePolicyLabel"),
          description: t("settings.fieldCatalogStalePolicyDescription"),
          type: "enum",
          default: "off",
          enum: ["off", "purge"],
          enumLabels: {
            off: t("settings.enum.catalogStalePolicyOff"),
            purge: t("settings.enum.catalogStalePolicyPurge")
          }
        }
      ]
    },
    {
      id: "dataPaths",
      title: t("settings.sectionDataPathsTitle"),
      tier: "advanced",
      description: t("settings.sectionDataPathsDescription"),
      fields: buildDataPathFields()
    },
    {
      id: "filters",
      title: t("settings.sectionFiltersTitle"),
      tier: "advanced",
      description: t("settings.sectionFiltersDescription"),
      fields: buildFilterFields()
    },
    {
      id: "resume",
      title: t("settings.sectionResumeTitle"),
      description: t("settings.sectionResumeDescription"),
      fields: [
        {
          key: "claudeResumeMode",
          label: t("settings.fieldClaudeResumeModeLabel"),
          description: t("settings.fieldClaudeResumeModeDescription"),
          type: "enum",
          default: "panel",
          enum: ["terminal", "panel"],
          enumLabels: {
            terminal: t("settings.enum.claudeResumeModeTerminal"),
            panel: t("settings.enum.claudeResumeModePanel")
          }
        },
        {
          key: "codexResumeMode",
          label: t("settings.fieldCodexResumeModeLabel"),
          description: t("settings.fieldCodexResumeModeDescription"),
          type: "enum",
          default: "terminal",
          enum: ["terminal", "panel", "app"],
          enumLabels: {
            terminal: t("settings.enum.codexResumeModeTerminal"),
            panel: t("settings.enum.codexResumeModePanel"),
            app: t("settings.enum.codexResumeModeApp")
          }
        },
        {
          key: "codexIdePanelResume.enabled",
          label: t("settings.fieldCodexIdePanelResumeEnabledLabel"),
          description: t("settings.fieldCodexIdePanelResumeEnabledDescription"),
          type: "boolean",
          default: true
        },
        {
          key: "codexIdePanelResume.implementationVersion",
          label: t("settings.fieldCodexIdePanelResumeImplementationVersionLabel"),
          description: t("settings.fieldCodexIdePanelResumeImplementationVersionDescription"),
          type: "number",
          default: 1,
          minimum: 1,
          maximum: 99,
          tier: "advanced"
        }
      ]
    },
    {
      id: "terminal",
      title: t("settings.sectionTerminalTitle"),
      description: t("settings.sectionTerminalDescription"),
      groups: [
        {
          id: "terminalDefaults",
          title: t("settings.groupTerminalDefaultsTitle"),
          fields: [
            {
              key: "terminalMode",
              label: t("settings.fieldTerminalModeLabel"),
              description: t("settings.fieldTerminalModeDescription"),
              type: "enum",
              default: "newPerSession",
              enum: ["newPerSession"],
              enumLabels: {
                newPerSession: t("settings.enum.terminalModeNewPerSession")
              }
            },
            {
              key: "terminalLocation",
              label: t("settings.fieldTerminalLocationLabel"),
              description: t("settings.fieldTerminalLocationDescription"),
              type: "enum",
              default: "editorBeside",
              enum: ["editorBeside", "panel"],
              enumLabels: {
                editorBeside: t("settings.enum.terminalLocationEditorBeside"),
                panel: t("settings.enum.terminalLocationPanel")
              }
            },
            {
              key: "resumeTerminal",
              label: t("settings.fieldResumeTerminalLabel"),
              description: t("settings.fieldResumeTerminalDescription"),
              type: "enum",
              default: "webview",
              enum: ["vscode", "webview", "ghostty"],
              enumLabels: {
                vscode: t("settings.enum.resumeTerminalVscode"),
                webview: t("settings.enum.resumeTerminalWebview"),
                ghostty: t("settings.enum.resumeTerminalGhostty")
              }
            },
            {
              key: "acpChatLocation",
              label: t("settings.fieldAcpChatLocationLabel"),
              description: t("settings.fieldAcpChatLocationDescription"),
              type: "enum",
              default: "webviewTab",
              enum: ["webviewTab", "editorPanel"],
              enumLabels: {
                webviewTab: t("settings.enum.acpChatLocationWebviewTab"),
                editorPanel: t("settings.enum.acpChatLocationEditorPanel")
              }
            },
            {
              key: "enableVsCodeTerminalImagesHint",
              label: t("settings.fieldEnableVsCodeTerminalImagesHintLabel"),
              description: t("settings.fieldEnableVsCodeTerminalImagesHintDescription"),
              type: "boolean",
              default: true
            }
          ]
        },
        {
          id: "webviewTerminal",
          title: t("settings.groupWebviewTerminalTitle"),
          fields: [
            {
              key: "webviewTerminal.fontSize",
              label: t("settings.fieldWebviewTerminalFontSizeLabel"),
              description: t("settings.fieldWebviewTerminalFontSizeDescription"),
              type: "number",
              default: 0,
              minimum: 0,
              maximum: 48
            },
            {
              key: "webviewTerminal.fontFamily",
              label: t("settings.fieldWebviewTerminalFontFamilyLabel"),
              description: t("settings.fieldWebviewTerminalFontFamilyDescription"),
              type: "string",
              default: ""
            },
            {
              key: "webviewTerminal.renderer",
              label: t("settings.fieldWebviewTerminalRendererLabel"),
              description: t("settings.fieldWebviewTerminalRendererDescription"),
              type: "enum",
              default: "auto",
              enum: ["auto", "webgpu", "webgl2"],
              enumLabels: {
                auto: t("settings.enum.webviewTerminalRendererAuto"),
                webgpu: t("settings.enum.webviewTerminalRendererWebgpu"),
                webgl2: t("settings.enum.webviewTerminalRendererWebgl2")
              }
            },
            {
              key: "webviewTerminal.ligatures",
              label: t("settings.fieldWebviewTerminalLigaturesLabel"),
              description: t("settings.fieldWebviewTerminalLigaturesDescription"),
              type: "boolean",
              default: true
            },
            {
              key: "webviewTerminal.fontHinting",
              label: t("settings.fieldWebviewTerminalFontHintingLabel"),
              description: t("settings.fieldWebviewTerminalFontHintingDescription"),
              type: "boolean",
              default: false
            },
            {
              key: "webviewTerminal.maxScrollbackMB",
              label: t("settings.fieldWebviewTerminalMaxScrollbackMBLabel"),
              description: t("settings.fieldWebviewTerminalMaxScrollbackMBDescription"),
              type: "number",
              default: 10,
              minimum: 1,
              maximum: 100
            }
          ]
        },
        {
          id: "ghostty",
          title: t("settings.groupGhosttyTitle"),
          fields: [
            {
              key: "ghosttyExecutable",
              label: t("settings.fieldGhosttyExecutableLabel"),
              description: t("settings.fieldGhosttyExecutableDescription"),
              type: "string",
              default: "Ghostty"
            },
            {
              key: "ghosttyLaunchMode",
              label: t("settings.fieldGhosttyLaunchModeLabel"),
              description: t("settings.fieldGhosttyLaunchModeDescription"),
              type: "enum",
              default: "executeCommand",
              enum: ["pasteCommand", "copyCommand", "executeCommand"],
              enumLabels: {
                pasteCommand: t("settings.enum.ghosttyLaunchModePasteCommand"),
                copyCommand: t("settings.enum.ghosttyLaunchModeCopyCommand"),
                executeCommand: t("settings.enum.ghosttyLaunchModeExecuteCommand")
              }
            },
            {
              key: "ghosttyAutoPasteDelayMs",
              label: t("settings.fieldGhosttyAutoPasteDelayMsLabel"),
              description: t("settings.fieldGhosttyAutoPasteDelayMsDescription"),
              type: "number",
              default: 900,
              minimum: 100,
              maximum: 5000,
              visibleWhen: { key: "ghosttyLaunchMode", equals: "pasteCommand" }
            }
          ]
        },
        {
          id: "herdr",
          title: t("settings.groupHerdrTitle"),
          fields: [
            {
              key: "herdrEnabled",
              label: t("settings.fieldHerdrEnabledLabel"),
              description: t("settings.fieldHerdrEnabledDescription"),
              type: "boolean",
              default: true
            },
            {
              key: "herdrAutoStartDaemon",
              label: t("settings.fieldHerdrAutoStartDaemonLabel"),
              description: t("settings.fieldHerdrAutoStartDaemonDescription"),
              type: "boolean",
              default: true,
              visibleWhen: { key: "herdrEnabled", equals: true }
            },
            {
              key: "autoResumeHerdrSessions",
              label: t("settings.fieldAutoResumeHerdrSessionsLabel"),
              description: t("settings.fieldAutoResumeHerdrSessionsDescription"),
              type: "boolean",
              default: true,
              visibleWhen: { key: "herdrEnabled", equals: true }
            },
            {
              key: "herdrResumeDisplay",
              label: t("settings.fieldHerdrResumeDisplayLabel"),
              description: t("settings.fieldHerdrResumeDisplayDescription"),
              type: "enum",
              default: "auto",
              enum: ["auto", "vscode", "webview", "herdrApp", "ghostty"],
              enumLabels: {
                auto: t("settings.enum.herdrResumeDisplayAuto"),
                vscode: t("settings.enum.herdrResumeDisplayVscode"),
                webview: t("settings.enum.herdrResumeDisplayWebview"),
                herdrApp: t("settings.enum.herdrResumeDisplayHerdrApp"),
                ghostty: t("settings.enum.herdrResumeDisplayGhostty")
              },
              visibleWhen: { key: "herdrEnabled", equals: true }
            },
            {
              key: "herdrSocketPath",
              label: t("settings.fieldHerdrSocketPathLabel"),
              description: t("settings.fieldHerdrSocketPathDescription"),
              type: "string",
              default: "",
              visibleWhen: { key: "herdrEnabled", equals: true }
            },
            {
              key: "herdrHandoff",
              label: t("settings.fieldHerdrHandoffLabel"),
              description: t("settings.fieldHerdrHandoffDescription"),
              type: "boolean",
              default: true,
              visibleWhen: { key: "herdrEnabled", equals: true }
            },
            {
              key: "herdrNewSessionMode",
              label: t("settings.fieldHerdrNewSessionModeLabel"),
              description: t("settings.fieldHerdrNewSessionModeDescription"),
              type: "enum",
              default: "auto",
              enum: ["auto", "always", "never"],
              enumLabels: {
                auto: t("settings.enum.herdrNewSessionModeAuto"),
                always: t("settings.enum.herdrNewSessionModeAlways"),
                never: t("settings.enum.herdrNewSessionModeNever")
              },
              visibleWhen: { key: "herdrEnabled", equals: true }
            }
          ]
        }
      ]
    },
    {
      id: "acp",
      title: t("settings.sectionAcpTitle"),
      description: t("settings.sectionAcpDescription"),
      tier: "advanced",
      groups: [
        {
          id: "general",
          title: t("settings.groupAcpGeneralTitle"),
          fields: [
            {
              key: "panelHome",
              label: t("settings.fieldPanelHomeLabel"),
              description: t("settings.fieldPanelHomeDescription"),
              type: "string",
              default: "~/.agent-resume-panel"
            },
            {
              key: "acp.autoApprovePermissions",
              label: t("settings.fieldAcpAutoApprovePermissionsLabel"),
              description: t("settings.fieldAcpAutoApprovePermissionsDescription"),
              type: "enum",
              default: "ask",
              enum: ["ask", "allowAll"],
              enumLabels: {
                ask: t("settings.enum.acpAutoApprovePermissionsAsk"),
                allowAll: t("settings.enum.acpAutoApprovePermissionsAllowAll")
              }
            }
          ]
        },
        ...buildAcpAgentGroups()
      ]
    },
    {
      id: "llm",
      title: t("settings.sectionLlmTitle"),
      description: t("settings.sectionLlmDescription"),
      fields: [
        {
          key: "llm.baseUrl",
          label: t("settings.fieldLlmBaseUrlLabel"),
          description: t("settings.fieldLlmBaseUrlDescription"),
          type: "string",
          default: "https://api.openai.com/v1"
        },
        {
          key: "llm.model",
          label: t("settings.fieldLlmModelLabel"),
          description: t("settings.fieldLlmModelDescription"),
          type: "string",
          default: "gpt-4o-mini"
        },
        {
          key: "llm.outputLanguage",
          label: t("settings.fieldLlmOutputLanguageLabel"),
          description: t("settings.fieldLlmOutputLanguageDescription"),
          type: "enum",
          default: OUTPUT_LANGUAGE_AUTO,
          enum: [...OUTPUT_LANGUAGE_OPTIONS],
          enumLabels: Object.fromEntries(
            OUTPUT_LANGUAGE_OPTIONS.map((value) => [value, getOutputLanguageOptionLabel(value)])
          )
        },
        {
          key: "llm.maxContextChars",
          label: t("settings.fieldLlmMaxContextCharsLabel"),
          description: t("settings.fieldLlmMaxContextCharsDescription"),
          type: "number",
          default: 120000,
          minimum: 1000,
          maximum: 500000,
          tier: "advanced"
        },
        {
          key: "llm.autoRenameBackground",
          label: t("settings.fieldLlmAutoRenameBackgroundLabel"),
          description: t("settings.fieldLlmAutoRenameBackgroundDescription"),
          type: "boolean",
          default: false,
          tier: "advanced"
        },
        {
          key: "llm.autoRenameIdleMinutes",
          label: t("settings.fieldLlmAutoRenameIdleMinutesLabel"),
          description: t("settings.fieldLlmAutoRenameIdleMinutesDescription"),
          type: "number",
          default: 10,
          minimum: 0,
          maximum: 1440,
          tier: "advanced",
          visibleWhen: { key: "llm.autoRenameBackground", equals: true }
        }
      ]
    },
    {
      id: "handoff",
      title: t("settings.sectionHandoffTitle"),
      description: t("settings.sectionHandoffDescription"),
      tier: "advanced",
      fields: [
        {
          key: "handoff.attachRecentVerbatim",
          label: t("settings.fieldHandoffAttachRecentVerbatimLabel"),
          description: t("settings.fieldHandoffAttachRecentVerbatimDescription"),
          type: "number",
          default: 5,
          minimum: 0,
          maximum: 20
        },
        {
          key: "handoff.maxBriefTokens",
          label: t("settings.fieldHandoffMaxBriefTokensLabel"),
          description: t("settings.fieldHandoffMaxBriefTokensDescription"),
          type: "number",
          default: 4000,
          minimum: 500,
          maximum: 8000
        }
      ]
    }
  ];
}

export function findSettingField(key: string): SettingField | undefined {
  for (const section of getSettingSections()) {
    const field = getSectionFields(section).find((entry) => entry.key === key);
    if (field) {
      return field;
    }
  }
  return undefined;
}

export const LLM_API_KEY_SECRET = "agentResume.llm.apiKey";

export function getAllSettingKeys(): string[] {
  return getSettingSections().flatMap((section) => getSectionFields(section).map((field) => field.key));
}
