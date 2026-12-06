#!/usr/bin/env node

import assert from "node:assert/strict";
import { buildHandoffMenuContributionBlocks } from "./generate-handoff-menu-contributions.mjs";

const blocks = buildHandoffMenuContributionBlocks();

assert.equal(blocks.handoffSubmenu.id, "agentResume.handoffTo");
assert.equal(blocks.handoffTrigger.length, 1);
assert.equal(blocks.handoffTrigger[0].submenu, "agentResume.handoffTo");
assert.ok(blocks.handoffTrigger[0].when.includes("view == agentResume.sessions"));
assert.ok(blocks.handoffTrigger[0].when.includes("view == agentResume.acpChats"));
assert.equal(blocks.handoffSubmenuItems.length, 17);
assert.ok(blocks.handoffSubmenuItems.every((entry) => entry.command.startsWith("agentResume.handoffTo.")));
assert.ok(
  blocks.handoffSubmenuItems.some(
    (entry) => entry.when.includes("agentResume.session.grok") && entry.command === "agentResume.handoffTo.grok"
  )
);
assert.ok(
  blocks.handoffSubmenuItems.some(
    (entry) => entry.when.includes("agentResume.acpChat.grok") && entry.command === "agentResume.handoffTo.grok"
  )
);
assert.ok(blocks.acpContextEntries.length === 7);
assert.ok(
  blocks.acpContextEntries.some((entry) => entry.command === "agentResume.openSessionNote")
);

console.log("generate-handoff-menu-contributions.test.mjs: ok");
