#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildHandoffMenuContributionBlocks } from "./generate-handoff-menu-contributions.mjs";
import { buildProjectMenuContributionBlocks } from "./generate-project-menu-contributions.mjs";
import { buildSessionMenuContributionBlocks } from "./generate-session-menu-contributions.mjs";
import {
  UI_LOCALES,
  buildLocalizedContextMenuCommands,
  buildLocalizedContextSubmenus,
  expandMenuEntriesForLocales,
  localizedSubmenuId,
  loadAllLocaleCatalogs
} from "./menu-i18n.mjs";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const extensionRoot = path.join(scriptDir, "..");
const manifestDir = path.join(extensionRoot, "manifest");

function loadWorkspacePackage() {
  const base = JSON.parse(fs.readFileSync(path.join(manifestDir, "base.openvsx.json"), "utf8"));
  const generated = JSON.parse(fs.readFileSync(path.join(manifestDir, "contributes.generated.json"), "utf8"));
  return {
    base,
    generated,
    pkg: {
      ...base,
      contributes: {
        configuration: base.contributes?.configuration,
        viewsContainers: base.contributes?.viewsContainers,
        views: base.contributes?.views,
        commands: [...(base.contributes?.commands ?? []), ...(generated.commands ?? [])],
        submenus: generated.submenus ?? [],
        menus: generated.menus ?? {}
      }
    }
  };
}

// Guard against fossil menu keys: a previous generation of this pipeline shipped
// 10 locales; 7 of them (.de/.es/.fr/.it/.ko/.pt-br/.ru) are gone but their menu
// arrays survived every regeneration as dead weight (~4.6MB, 16k entries, zero
// references). Only base + current UI_LOCALES variants of the generated menu
// families are ever valid — drop anything else on save.
const GENERATED_MENU_FAMILIES = [
  "agentResume.projectMore",
  "agentResume.projectSort",
  "agentResume.sessionMore",
  "agentResume.sessionSort"
];

function pruneStaleMenuFamilies(menus) {
  const pruned = {};
  for (const [key, entries] of Object.entries(menus)) {
    const family = GENERATED_MENU_FAMILIES.find(
      (f) => key === f || key.startsWith(`${f}.`)
    );
    if (!family) {
      pruned[key] = entries;
      continue;
    }
    const locale = key === family ? undefined : key.slice(family.length + 1);
    if (locale === undefined || UI_LOCALES.includes(locale)) {
      pruned[key] = entries;
    }
  }
  return pruned;
}

function saveWorkspacePackage(base, generated, pkg) {
  generated.commands = (pkg.contributes.commands ?? []).filter((entry) =>
    /^agentResume\.(zh-cn|ja)\./.test(entry.command)
  );
  generated.submenus = pkg.contributes.submenus ?? [];
  generated.menus = pruneStaleMenuFamilies(pkg.contributes.menus ?? {});
  base.contributes = {
    configuration: pkg.contributes.configuration,
    viewsContainers: pkg.contributes.viewsContainers,
    views: pkg.contributes.views,
    commands: (pkg.contributes.commands ?? []).filter(
      (entry) => !/^agentResume\.(zh-cn|ja)\./.test(entry.command)
    )
  };
  fs.writeFileSync(path.join(manifestDir, "base.openvsx.json"), `${JSON.stringify(base, null, 2)}\n`);
  fs.writeFileSync(path.join(manifestDir, "contributes.generated.json"), `${JSON.stringify(generated, null, 2)}\n`);
}

function expandBlock(entries) {
  return expandMenuEntriesForLocales(entries);
}

function assignLocalizedSubmenus(pkg, baseId, entries) {
  for (const locale of UI_LOCALES) {
    pkg.contributes.menus[localizedSubmenuId(baseId, locale)] = expandBlock(entries);
  }
}

function patchManifest() {
  const { base, generated, pkg } = loadWorkspacePackage();
  const catalogs = loadAllLocaleCatalogs(extensionRoot);
  const handoffBlocks = buildHandoffMenuContributionBlocks();
  const projectBlocks = buildProjectMenuContributionBlocks();
  const sessionBlocks = buildSessionMenuContributionBlocks();

  const projectMoreTrigger = {
    submenu: "agentResume.projectMore",
    when: "view == agentResume.sessions && viewItem =~ /agentResume\\.project/ && viewItem != agentResume.project.archived",
    group: "navigation@50"
  };

  const archivedProjectEntries = [
    {
      command: "agentResume.openFolder",
      when: "view == agentResume.sessions && viewItem == agentResume.project.archived",
      group: "navigation@0"
    },
    {
      command: "agentResume.unarchiveProject",
      when: "view == agentResume.sessions && viewItem == agentResume.project.archived",
      group: "navigation@1"
    },
    {
      command: "agentResume.openProjectNote",
      when: "view == agentResume.sessions && viewItem == agentResume.project.archived",
      group: "navigation@2"
    }
  ];

  const notesContextEntries = [
    {
      command: "agentResume.openNote",
      when: "(view == agentResume.notes || view == agentResume.gtd) && (viewItem == agentResume.notes.note || viewItem == agentResume.notes.note.archived)",
      group: "inline@1"
    },
    {
      command: "agentResume.unarchiveNote",
      when: "view == agentResume.notes && viewItem == agentResume.notes.note.archived",
      group: "inline@2"
    },
    {
      command: "agentResume.setNoteGtdStatus",
      when: "(view == agentResume.notes || view == agentResume.gtd) && (viewItem == agentResume.notes.note || viewItem == agentResume.notes.note.archived)",
      group: "1_notes@1"
    },
    {
      command: "agentResume.renameNote",
      when: "(view == agentResume.notes || view == agentResume.gtd) && (viewItem == agentResume.notes.note || viewItem == agentResume.notes.note.archived)",
      group: "1_notes@2"
    },
    {
      command: "agentResume.archiveNote",
      when: "(view == agentResume.notes || view == agentResume.gtd) && viewItem == agentResume.notes.note",
      group: "1_notes@2a"
    },
    {
      command: "agentResume.unarchiveNote",
      when: "view == agentResume.notes && viewItem == agentResume.notes.note.archived",
      group: "1_notes@2a"
    },
    {
      command: "agentResume.deleteNote",
      when: "(view == agentResume.notes || view == agentResume.gtd) && (viewItem == agentResume.notes.note || viewItem == agentResume.notes.note.archived)",
      group: "1_notes@3"
    },
    {
      command: "agentResume.revealNoteInOS",
      when: "(view == agentResume.notes || view == agentResume.gtd) && (viewItem == agentResume.notes.note || viewItem == agentResume.notes.note.archived)",
      group: "1_notes@4"
    },
    {
      command: "agentResume.copyNotePath",
      when: "(view == agentResume.notes || view == agentResume.gtd) && (viewItem == agentResume.notes.note || viewItem == agentResume.notes.note.archived)",
      group: "1_notes@5"
    },
    {
      command: "agentResume.sendNoteToHerdr",
      when: "(view == agentResume.notes || view == agentResume.gtd) && (viewItem == agentResume.notes.note || viewItem == agentResume.notes.note.archived)",
      group: "1_notes@6"
    },
    {
      command: "agentResume.newNote",
      when:
        "view == agentResume.notes && (viewItem == agentResume.notes.libraryRoot || viewItem == agentResume.notes.project || viewItem == agentResume.notes.session || viewItem == agentResume.notes.folder)",
      group: "inline@1"
    },
    {
      command: "agentResume.newNoteFolder",
      when:
        "view == agentResume.notes && (viewItem == agentResume.notes.libraryRoot || viewItem == agentResume.notes.project || viewItem == agentResume.notes.session || viewItem == agentResume.notes.folder)",
      group: "inline@2"
    },
    {
      command: "agentResume.unarchiveNoteFolder",
      when:
        "view == agentResume.notes && (viewItem == agentResume.notes.project.archived || viewItem == agentResume.notes.session.archived || viewItem == agentResume.notes.folder.archived)",
      group: "inline@1"
    },
    {
      command: "agentResume.renameNoteFolder",
      when: "view == agentResume.notes && viewItem == agentResume.notes.folder",
      group: "1_notes@folder1"
    },
    {
      command: "agentResume.archiveNoteFolder",
      when:
        "view == agentResume.notes && (viewItem == agentResume.notes.project || viewItem == agentResume.notes.session || viewItem == agentResume.notes.folder)",
      group: "1_notes@folder2"
    },
    {
      command: "agentResume.unarchiveNoteFolder",
      when:
        "view == agentResume.notes && (viewItem == agentResume.notes.project.archived || viewItem == agentResume.notes.session.archived || viewItem == agentResume.notes.folder.archived)",
      group: "1_notes@folder2"
    },
    {
      command: "agentResume.deleteNoteFolder",
      when:
        "view == agentResume.notes && (viewItem == agentResume.notes.folder || viewItem == agentResume.notes.folder.archived)",
      group: "1_notes@folder3"
    },
    {
      command: "agentResume.importNotes",
      when:
        "view == agentResume.notes && (viewItem == agentResume.notes.libraryRoot || viewItem == agentResume.notes.project || viewItem == agentResume.notes.session || viewItem == agentResume.notes.folder || viewItem == agentResume.notes.note)",
      group: "1_notes@import"
    }
  ];

  const notesTitleEntries = [
    { command: "agentResume.filterNotes", when: "view == agentResume.notes", group: "navigation@0" },
    { command: "agentResume.clearNotesFilter", when: "view == agentResume.notes", group: "navigation@1" },
    { command: "agentResume.newNote", when: "view == agentResume.notes", group: "navigation@2" },
    { command: "agentResume.newNoteFolder", when: "view == agentResume.notes", group: "navigation@2b" },
    { command: "agentResume.importNotes", when: "view == agentResume.notes", group: "navigation@3" },
    { command: "agentResume.refreshNotes", when: "view == agentResume.notes", group: "navigation@4" },
    { command: "agentResume.openNotesFolder", when: "view == agentResume.notes", group: "navigation@5" }
  ];

  const gtdContextEntries = [
    {
      command: "agentResume.clearDoneGtdStatus",
      when: "view == agentResume.gtd && viewItem == agentResume.gtdStatus.done",
      group: "inline@1"
    },
    {
      command: "agentResume.clearDoneGtdStatus",
      when: "view == agentResume.gtd && viewItem == agentResume.gtdStatus.done",
      group: "1_gtd@1"
    }
  ];

  pkg.contributes.menus["view/item/context"] = [
    ...expandBlock(gtdContextEntries),
    ...expandBlock(notesContextEntries),
    ...expandBlock(sessionBlocks.sessionMenuPrefix),
    ...expandBlock(sessionBlocks.mainSessionMenu),
    ...expandBlock(sessionBlocks.sessionMoreTrigger),
    ...expandBlock(sessionBlocks.sessionMenuSuffix),
    ...handoffBlocks.sessionHandoffTrigger,
    ...handoffBlocks.acpContextEntries,
    ...handoffBlocks.acpHandoffTrigger,
    ...expandBlock(archivedProjectEntries),
    ...expandBlock(projectBlocks.mainProjectMenu),
    ...expandBlock(sessionBlocks.projectSortExtras),
    ...expandBlock([projectMoreTrigger])
  ];

  const currentProjectFilterTitleEntries = [
    "agentResume.sessions",
    "agentResume.acpChats",
    "agentResume.gtd",
    "agentResume.notes"
  ].flatMap((viewId) => [
    {
      command: "agentResume.enableCurrentProjectFilter",
      when: `view == ${viewId} && !agentResume.currentProjectFilter.enabled`,
      group: "navigation@-1"
    },
    {
      command: "agentResume.disableCurrentProjectFilter",
      when: `view == ${viewId} && agentResume.currentProjectFilter.enabled`,
      group: "navigation@-1"
    }
  ]);

  const previousTitle = pkg.contributes.menus["view/title"] ?? [];
  pkg.contributes.menus["view/title"] = [
    ...previousTitle.filter((entry) => {
      const when = String(entry.when ?? "");
      const cmd = String(entry.command ?? "");
      return (
        !when.includes("view == agentResume.notes") &&
        !/^agentResume\.(?:(?:zh-cn|ja)\.)?(?:enable|disable)CurrentProjectFilter$/.test(cmd)
      );
    }),
    ...expandBlock(currentProjectFilterTitleEntries),
    ...expandBlock(notesTitleEntries),
    {
      command: "agentResume.openSettings",
      when: "view == agentResume.notes",
      group: "navigation@6"
    }
  ];

  assignLocalizedSubmenus(pkg, "agentResume.projectMore", projectBlocks.moreProjectMenu);
  assignLocalizedSubmenus(pkg, "agentResume.sessionMore", sessionBlocks.moreSessionMenu);
  assignLocalizedSubmenus(pkg, "agentResume.sessionSort", sessionBlocks.sessionSortMenu);
  assignLocalizedSubmenus(pkg, "agentResume.projectSort", sessionBlocks.projectSortMenu);

  pkg.contributes.menus[handoffBlocks.handoffSubmenu.id] = handoffBlocks.handoffSubmenuItems;

  ensureSubmenus(pkg, handoffBlocks.handoffSubmenu, catalogs);
  ensureLocalizedContextMenuCommands(pkg, catalogs);
  ensureHandoffCommands(pkg, handoffBlocks.handoffCommands);
  ensureSessionConfiguration(pkg);
  ensureHandoffConfiguration(pkg, handoffBlocks.handoffConfiguration);

  saveWorkspacePackage(base, generated, pkg);
  console.log("Patched manifest/contributes.generated.json and base.openvsx.json");
}

function ensureSubmenus(pkg, handoffSubmenu, catalogs) {
  const localized = buildLocalizedContextSubmenus(catalogs);
  const submenus = (pkg.contributes.submenus ?? []).filter(
    (item) =>
      item.id !== handoffSubmenu.id &&
      !/^agentResume\.(projectMore|sessionMore|sessionSort|projectSort)(\.|$)/.test(item.id)
  );
  submenus.push(...localized, handoffSubmenu);
  pkg.contributes.submenus = submenus;
}

function ensureLocalizedContextMenuCommands(pkg, catalogs) {
  const localized = buildLocalizedContextMenuCommands(catalogs);
  const localizedIds = new Set(localized.map((entry) => entry.command));
  const commands = (pkg.contributes.commands ?? []).filter((entry) => !localizedIds.has(entry.command));
  commands.push(...localized);
  pkg.contributes.commands = commands;
}

function ensureHandoffCommands(pkg, handoffCommands) {
  const commands = pkg.contributes.commands ?? [];
  for (const entry of handoffCommands) {
    const existing = commands.find((item) => item.command === entry.command && item.title === entry.title);
    if (!existing) {
      commands.push(entry);
    }
  }
  pkg.contributes.commands = commands;
}

function ensureHandoffConfiguration(pkg, handoffConfiguration) {
  const properties = pkg.contributes.configuration.properties;
  delete properties["agentResume.handoff.defaultDelivery"];
  for (const [key, value] of Object.entries(handoffConfiguration)) {
    if (!properties[key]) {
      properties[key] = value;
    }
  }
}

function ensureSessionConfiguration(pkg) {
  const properties = pkg.contributes.configuration.properties;
  if (!properties["agentResume.sessionMenu.mainActions"]) {
    properties["agentResume.sessionMenu.mainActions"] = {
      type: "array",
      items: {
        type: "string",
        enum: [
          "copyResumeCommand",
          "openProject",
          "openInGhostty",
          "previewSession",
          "renameSession",
          "archiveSession",
          "autoRenameSession"
        ]
      },
      default: ["copyResumeCommand", "openProject", "previewSession", "renameSession"],
      description:
        "Session context menu items shown outside Show More. Array order is the preferred sequence. Open Folder is always visible."
    };
  }

  if (!properties["agentResume.sessionMenu.itemOrder"]) {
    properties["agentResume.sessionMenu.itemOrder"] = {
      type: "array",
      items: {
        type: "string",
        enum: [
          "copyResumeCommand",
          "openProject",
          "openInGhostty",
          "previewSession",
          "renameSession",
          "archiveSession",
          "autoRenameSession"
        ]
      },
      default: [
        "copyResumeCommand",
        "openProject",
        "openInGhostty",
        "previewSession",
        "renameSession",
        "archiveSession",
        "autoRenameSession"
      ],
      description: "Preferred display order for all configurable session context menu actions."
    };
  }
}

import { execSync } from "node:child_process";

patchManifest();
execSync("node scripts/merge-extension-manifest.mjs", { cwd: extensionRoot, stdio: "inherit" });
