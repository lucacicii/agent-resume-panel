import { t } from "../i18n";
import { OUTPUT_LANGUAGE_AUTO, OUTPUT_LANGUAGE_OPTIONS } from "../i18n/locales";
import { getOutputLanguageOptionLabel, getUiLanguageOptionLabel } from "../i18n";
import { UI_LANGUAGE_OPTIONS } from "../i18n/locales";

type SettingFieldType = "string" | "number" | "boolean" | "enum" | "stringArray";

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
  fields?: SettingField[];
  groups?: SettingGroup[];
}

function getSectionFields(section: SettingSection): SettingField[] {
  if (section.groups?.length) {
    return section.groups.flatMap((group) => group.fields);
  }
  return section.fields ?? [];
}

export function getSettingSections(): SettingSection[] {
  return [
    {
      id: "general",
      title: t("settings.sectionGeneralTitle"),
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
          key: "sidebarViewMode",
          label: t("settings.fieldSidebarViewModeLabel"),
          description: t("settings.fieldSidebarViewModeDescription"),
          type: "enum",
          default: "webview",
          enum: ["webview", "tree", "both"],
          enumLabels: {
            webview: t("settings.enum.sidebarViewModeWebview"),
            tree: t("settings.enum.sidebarViewModeTree"),
            both: t("settings.enum.sidebarViewModeBoth")
          }
        },
        {
          key: "editorNewSessionProvider",
          label: t("settings.fieldEditorNewSessionProviderLabel"),
          description: t("settings.fieldEditorNewSessionProviderDescription"),
          type: "enum",
          default: "codex",
          enum: [
            "codex",
            "claude",
            "agy",
            "grok",
            "opencode",
            "pi",
            "prime",
            "omp",
            "cursor",
            "alma",
            "acp",
            "acp:codex",
            "acp:claude",
            "acp:agy",
            "acp:grok",
            "acp:opencode",
            "acp:pi",
            "acp:prime",
            "acp:omp"
          ],
          enumLabels: {
            codex: t("settings.enum.editorNewSessionProviderCodex"),
            claude: t("settings.enum.editorNewSessionProviderClaude"),
            agy: t("settings.enum.editorNewSessionProviderAgy"),
            grok: t("settings.enum.editorNewSessionProviderGrok"),
            opencode: t("settings.enum.editorNewSessionProviderOpencode"),
            pi: t("settings.enum.editorNewSessionProviderPi"),
            prime: t("settings.enum.editorNewSessionProviderPrime"),
            omp: t("settings.enum.editorNewSessionProviderOmp"),
            cursor: "Cursor CLI",
            alma: t("settings.enum.editorNewSessionProviderAlma"),
            acp: t("settings.enum.editorNewSessionProviderAcp"),
            "acp:codex": "ACP · Codex",
            "acp:claude": "ACP · Claude",
            "acp:agy": "ACP · Antigravity",
            "acp:grok": "ACP · Grok Build",
            "acp:opencode": "ACP · OpenCode",
            "acp:pi": "ACP · Pi",
            "acp:prime": "ACP · Prime Agent",
            "acp:omp": "ACP · OMP"
          }
        }
      ]
    },
    {
      id: "catalog",
      title: t("settings.sectionCatalogTitle"),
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
      fields: [
        {
          key: "codexHome",
          label: t("settings.fieldCodexHomeLabel"),
          description: t("settings.fieldCodexHomeDescription"),
          type: "string",
          default: "~/.codex"
        },
        {
          key: "claudeHome",
          label: t("settings.fieldClaudeHomeLabel"),
          description: t("settings.fieldClaudeHomeDescription"),
          type: "string",
          default: "~/.claude"
        },
        {
          key: "antigravityHome",
          label: t("settings.fieldAntigravityHomeLabel"),
          description: t("settings.fieldAntigravityHomeDescription"),
          type: "string",
          default: "~/.gemini"
        },
        {
          key: "grokHome",
          label: t("settings.fieldGrokHomeLabel"),
          description: t("settings.fieldGrokHomeDescription"),
          type: "string",
          default: "~/.grok"
        },
        {
          key: "opencodeHome",
          label: t("settings.fieldOpencodeHomeLabel"),
          description: t("settings.fieldOpencodeHomeDescription"),
          type: "string",
          default: "~/.local/share/opencode"
        },
        {
          key: "piHome",
          label: t("settings.fieldPiHomeLabel"),
          description: t("settings.fieldPiHomeDescription"),
          type: "string",
          default: "~/.pi/agent"
        },
        {
          key: "primeHome",
          label: t("settings.fieldPrimeHomeLabel"),
          description: t("settings.fieldPrimeHomeDescription"),
          type: "string",
          default: "~/.prime/agent"
        },
        {
          key: "ompHome",
          label: t("settings.fieldOmpHomeLabel"),
          description: t("settings.fieldOmpHomeDescription"),
          type: "string",
          default: "~/.omp/agent"
        },
        {
          key: "cursorHome",
          label: "Cursor CLI home",
          description: "Cursor CLI data directory containing chats and agent transcripts.",
          type: "string",
          default: "~/.cursor"
        },
        {
          key: "cursorIdeUserDataHome",
          label: "Grok Build Desktop (Cursor) user data home",
          description: "Grok Build Desktop / Cursor User directory containing composer headers (auto-detects GrokBuild/User then Cursor/User). IDE chat bodies are not imported.",
          type: "string",
          default: ""
        },
        {
          key: "almaHome",
          label: t("settings.fieldAlmaHomeLabel"),
          description: t("settings.fieldAlmaHomeDescription"),
          type: "string",
          default: ""
        }
      ]
    },
    {
      id: "filters",
      title: t("settings.sectionFiltersTitle"),
      fields: [
        {
          key: "showArchivedCodex",
          label: t("settings.fieldShowArchivedCodexLabel"),
          description: t("settings.fieldShowArchivedCodexDescription"),
          type: "boolean",
          default: false
        },
        {
          key: "showSubagentCodex",
          label: t("settings.fieldShowSubagentCodexLabel"),
          description: t("settings.fieldShowSubagentCodexDescription"),
          type: "boolean",
          default: false
        },
        {
          key: "showSubagentClaude",
          label: t("settings.fieldShowSubagentClaudeLabel"),
          description: t("settings.fieldShowSubagentClaudeDescription"),
          type: "boolean",
          default: false
        },
        {
          key: "showArchivedOpenCode",
          label: t("settings.fieldShowArchivedOpenCodeLabel"),
          description: t("settings.fieldShowArchivedOpenCodeDescription"),
          type: "boolean",
          default: false
        },
        {
          key: "showSubagentOpenCode",
          label: t("settings.fieldShowSubagentOpenCodeLabel"),
          description: t("settings.fieldShowSubagentOpenCodeDescription"),
          type: "boolean",
          default: false
        },
        {
          key: "showSubagentGrok",
          label: t("settings.fieldShowSubagentGrokLabel"),
          description: t("settings.fieldShowSubagentGrokDescription"),
          type: "boolean",
          default: false
        },
        {
          key: "showSubagentPi",
          label: t("settings.fieldShowSubagentPiLabel"),
          description: t("settings.fieldShowSubagentPiDescription"),
          type: "boolean",
          default: false
        },
        {
          key: "showSubagentPrime",
          label: t("settings.fieldShowSubagentPrimeLabel"),
          description: t("settings.fieldShowSubagentPrimeDescription"),
          type: "boolean",
          default: false
        },
        {
          key: "showSubagentOmp",
          label: t("settings.fieldShowSubagentOmpLabel"),
          description: t("settings.fieldShowSubagentOmpDescription"),
          type: "boolean",
          default: false
        },
        {
          key: "showArchivedCursorIde",
          label: "Show archived Grok Build Desktop (Cursor) chats",
          description: "Show archived Grok Build Desktop / Cursor composer headers.",
          type: "boolean",
          default: false
        },
        {
          key: "showSubagentCursorIde",
          label: "Show Grok Build Desktop (Cursor) subagent chats",
          description: "Show Grok Build Desktop / Cursor subagent composer headers.",
          type: "boolean",
          default: false
        },
        {
          key: "showIncognitoAlma",
          label: t("settings.fieldShowIncognitoAlmaLabel"),
          description: t("settings.fieldShowIncognitoAlmaDescription"),
          type: "boolean",
          default: false
        },
        {
          key: "showSubagentAlma",
          label: t("settings.fieldShowSubagentAlmaLabel"),
          description: t("settings.fieldShowSubagentAlmaDescription"),
          type: "boolean",
          default: false
        },
        {
          key: "showTempWorkspaceAlma",
          label: t("settings.fieldShowTempWorkspaceAlmaLabel"),
          description: t("settings.fieldShowTempWorkspaceAlmaDescription"),
          type: "boolean",
          default: false
        }
      ]
    },
    {
      id: "resume",
      title: t("settings.sectionResumeTitle"),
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
          maximum: 99
        }
      ]
    },
    {
      id: "terminal",
      title: t("settings.sectionTerminalTitle"),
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
          key: "enableVsCodeTerminalImagesHint",
          label: t("settings.fieldEnableVsCodeTerminalImagesHintLabel"),
          description: t("settings.fieldEnableVsCodeTerminalImagesHintDescription"),
          type: "boolean",
          default: true
        },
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
          default: "pasteCommand",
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
          maximum: 5000
        },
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
          default: true
        },
        {
          key: "autoResumeHerdrSessions",
          label: t("settings.fieldAutoResumeHerdrSessionsLabel"),
          description: t("settings.fieldAutoResumeHerdrSessionsDescription"),
          type: "boolean",
          default: true
        },
        {
          key: "herdrResumeDisplay",
          label: t("settings.fieldHerdrResumeDisplayLabel"),
          description: t("settings.fieldHerdrResumeDisplayDescription"),
          type: "enum",
          default: "auto",
          enum: ["auto", "vscode", "herdrApp"],
          enumLabels: {
            auto: t("settings.enum.herdrResumeDisplayAuto"),
            vscode: t("settings.enum.herdrResumeDisplayVscode"),
            herdrApp: t("settings.enum.herdrResumeDisplayHerdrApp")
          }
        },
        {
          key: "herdrSocketPath",
          label: t("settings.fieldHerdrSocketPathLabel"),
          description: t("settings.fieldHerdrSocketPathDescription"),
          type: "string",
          default: ""
        },
        {
          key: "herdrHandoff",
          label: t("settings.fieldHerdrHandoffLabel"),
          description: t("settings.fieldHerdrHandoffDescription"),
          type: "boolean",
          default: true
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
          }
        }
      ]
    },
    {
      id: "acp",
      title: t("settings.sectionAcpTitle"),
      description: t("settings.sectionAcpDescription"),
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
        {
          id: "codex",
          title: t("settings.groupAcpCodexTitle"),
          fields: [
            {
              key: "acp.agents.codex.command",
              label: t("settings.fieldAcpLaunchCommandLabel"),
              description: t("settings.fieldAcpCodexLaunchCommandDescription"),
              type: "string",
              default: "npx"
            },
            {
              key: "acp.agents.codex.args",
              label: t("settings.fieldAcpLaunchArgsLabel"),
              description: t("settings.fieldAcpCodexLaunchArgsDescription"),
              type: "stringArray",
              default: ["-y", "@agentclientprotocol/codex-acp@latest"]
            }
          ]
        },
        {
          id: "claude",
          title: t("settings.groupAcpClaudeTitle"),
          fields: [
            {
              key: "acp.agents.claude.command",
              label: t("settings.fieldAcpLaunchCommandLabel"),
              description: t("settings.fieldAcpClaudeLaunchCommandDescription"),
              type: "string",
              default: "npx"
            },
            {
              key: "acp.agents.claude.args",
              label: t("settings.fieldAcpLaunchArgsLabel"),
              description: t("settings.fieldAcpClaudeLaunchArgsDescription"),
              type: "stringArray",
              default: ["-y", "@agentclientprotocol/claude-agent-acp@latest"]
            }
          ]
        },
        {
          id: "agy",
          title: t("settings.groupAcpAgyTitle"),
          fields: [
            {
              key: "acp.agents.agy.command",
              label: t("settings.fieldAcpLaunchCommandLabel"),
              description: t("settings.fieldAcpAgyLaunchCommandDescription"),
              type: "string",
              default: "agy"
            },
            {
              key: "acp.agents.agy.args",
              label: t("settings.fieldAcpLaunchArgsLabel"),
              description: t("settings.fieldAcpAgyLaunchArgsDescription"),
              type: "stringArray",
              default: ["acp"]
            }
          ]
        },
        {
          id: "grok",
          title: t("settings.groupAcpGrokTitle"),
          description: t("settings.groupAcpGrokDescription"),
          fields: [
            {
              key: "acp.agents.grok.command",
              label: t("settings.fieldAcpLaunchCommandLabel"),
              description: t("settings.fieldAcpGrokLaunchCommandDescription"),
              type: "string",
              default: "grok"
            },
            {
              key: "acp.agents.grok.args",
              label: t("settings.fieldAcpLaunchArgsLabel"),
              description: t("settings.fieldAcpGrokLaunchArgsDescription"),
              type: "stringArray",
              default: ["agent", "stdio"]
            }
          ]
        },
        {
          id: "opencode",
          title: t("settings.groupAcpOpenCodeTitle"),
          fields: [
            {
              key: "acp.agents.opencode.command",
              label: t("settings.fieldAcpLaunchCommandLabel"),
              description: t("settings.fieldAcpOpenCodeLaunchCommandDescription"),
              type: "string",
              default: "npx"
            },
            {
              key: "acp.agents.opencode.args",
              label: t("settings.fieldAcpLaunchArgsLabel"),
              description: t("settings.fieldAcpOpenCodeLaunchArgsDescription"),
              type: "stringArray",
              default: ["-y", "opencode-ai@latest", "acp"]
            }
          ]
        },
        {
          id: "pi",
          title: t("settings.groupAcpPiTitle"),
          fields: [
            {
              key: "acp.agents.pi.command",
              label: t("settings.fieldAcpLaunchCommandLabel"),
              description: t("settings.fieldAcpPiLaunchCommandDescription"),
              type: "string",
              default: "npx"
            },
            {
              key: "acp.agents.pi.args",
              label: t("settings.fieldAcpLaunchArgsLabel"),
              description: t("settings.fieldAcpPiLaunchArgsDescription"),
              type: "stringArray",
              default: ["-y", "pi-acp"]
            }
          ]
        },
        {
          id: "prime",
          title: t("settings.groupAcpPrimeTitle"),
          fields: [
            {
              key: "acp.agents.prime.command",
              label: t("settings.fieldAcpLaunchCommandLabel"),
              description: t("settings.fieldAcpPrimeLaunchCommandDescription"),
              type: "string",
              default: "prime-agent"
            },
            {
              key: "acp.agents.prime.args",
              label: t("settings.fieldAcpLaunchArgsLabel"),
              description: t("settings.fieldAcpPrimeLaunchArgsDescription"),
              type: "stringArray",
              default: ["--mode", "acp"]
            }
          ]
        },
        {
          id: "omp",
          title: t("settings.groupAcpOmpTitle"),
          fields: [
            {
              key: "acp.agents.omp.command",
              label: t("settings.fieldAcpLaunchCommandLabel"),
              description: t("settings.fieldAcpOmpLaunchCommandDescription"),
              type: "string",
              default: "omp"
            },
            {
              key: "acp.agents.omp.args",
              label: t("settings.fieldAcpLaunchArgsLabel"),
              description: t("settings.fieldAcpOmpLaunchArgsDescription"),
              type: "stringArray",
              default: ["acp"]
            }
          ]
        }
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
          maximum: 500000
        },
        {
          key: "llm.autoRenameBackground",
          label: t("settings.fieldLlmAutoRenameBackgroundLabel"),
          description: t("settings.fieldLlmAutoRenameBackgroundDescription"),
          type: "boolean",
          default: false
        },
        {
          key: "llm.autoRenameIdleMinutes",
          label: t("settings.fieldLlmAutoRenameIdleMinutesLabel"),
          description: t("settings.fieldLlmAutoRenameIdleMinutesDescription"),
          type: "number",
          default: 10,
          minimum: 0,
          maximum: 1440
        }
      ]
    },
    {
      id: "handoff",
      title: t("settings.sectionHandoffTitle"),
      description: t("settings.sectionHandoffDescription"),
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
