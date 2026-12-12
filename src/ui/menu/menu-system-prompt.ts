/**
 * menu-system-prompt.ts — System prompt settings menu concern.
 *
 * Uses SettingsList from @earendil-works/pi-tui via ctx.ui.custom.
 *
 * Exports:
 *   - showSystemPromptMenu: system prompt mode, AGENTS.md, skills, extensions, strict schema
 */

import fs from "node:fs";
import path from "node:path";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { SettingsList, type SettingItem } from "@earendil-works/pi-tui";
import { buildSettingsListTheme } from "./helpers.ts";
import { SettingsListWrapper } from "./wrappers/settings-list.ts";
import type { SystemPromptMode } from "../../agents/types.ts";
import { getStore } from "../../shell.ts";
import { CUSTOM_PROMPT_PATH } from "../../config/config-io.ts";

export async function showSystemPromptMenu(ctx: ExtensionCommandContext): Promise<void> {
  const store = getStore();

  const buildItems = (): SettingItem[] => {
    const items: SettingItem[] = [
      {
        id: "systemPromptMode",
        label: "System prompt mode",
        currentValue: store.agent.systemPromptMode,
        values: ["replace", "inherit", "custom"],
        description:
          "inherit (default): parent's prompt. replace: minimal prompt, lower cost and more isolated. custom: ~/.pi/agent/subagents-lite-prompt.md.",
      },
    ];

    // Create prompt file (only when mode is custom and file doesn't exist)
    if (store.agent.systemPromptMode === "custom" && !fs.existsSync(CUSTOM_PROMPT_PATH)) {
      items.push({
        id: "createPromptFile",
        label: "Create prompt file",
        currentValue: CUSTOM_PROMPT_PATH,
        values: ["Create"],
        description: `Create ${CUSTOM_PROMPT_PATH} with a starter template for custom mode.`,
      });
    }

    items.push(
      {
        id: "includeContextFiles",
        label: "Include AGENTS.md",
        currentValue: store.agent.includeContextFiles ? "ON" : "OFF",
        values: ["ON", "OFF"],
        description: "Load project and ~/.pi/agent AGENTS.md as shared <project_context>.",
      },
      {
        id: "loadSkillsImplicitly",
        label: "Load skills implicitly",
        currentValue: store.agent.loadSkillsImplicitly ? "ON" : "OFF",
        values: ["ON", "OFF"],
        description: "Give new agents all skills when frontmatter omits the field.",
      },
      {
        id: "loadExtensionsImplicitly",
        label: "Load extensions implicitly",
        currentValue: store.agent.loadExtensionsImplicitly ? "ON" : "OFF",
        values: ["ON", "OFF"],
        description: "Give new agents all extensions when frontmatter omits the field.",
      },
      {
        id: "loadToolsImplicitly",
        label: "Load tools implicitly",
        currentValue: store.agent.loadToolsImplicitly ? "ON" : "OFF",
        values: ["ON", "OFF"],
        description:
          "ON: pi applies its defaultTools setting to new agents. OFF: new agents start with no tools when frontmatter omits tool fields.",
      },
    );

    return items;
  };

  let items = buildItems();
  let rebuild: ((newItems: SettingItem[]) => void) | null = null;

  const onChange = (id: string, newValue: string) => {
    switch (id) {
      case "systemPromptMode":
        store.mutate.agent.setSystemPromptMode(newValue as SystemPromptMode);
        ctx.ui.notify(`System prompt mode set to ${newValue}`, "info");
        // Rebuild: "custom" adds the create prompt file item, other modes remove it.
        items = buildItems();
        rebuild?.(items);
        break;
      case "createPromptFile":
        try {
          fs.mkdirSync(path.dirname(CUSTOM_PROMPT_PATH), { recursive: true });
          fs.writeFileSync(
            CUSTOM_PROMPT_PATH,
            "You are a Pi, an expert coding sub-agent.\nYou have been invoked to handle a specific task autonomously",
            "utf-8",
          );
          ctx.ui.notify(`Created prompt file: ${CUSTOM_PROMPT_PATH}`, "info");
        } catch (err: any) {
          ctx.ui.notify(`Failed to create prompt file: ${err.message}`, "error");
        }
        return;
      case "includeContextFiles":
        store.mutate.agent.setIncludeContextFiles(newValue === "ON");
        ctx.ui.notify(`Include AGENTS.md set to ${newValue}`, "info");
        break;
      case "loadSkillsImplicitly":
        store.mutate.agent.setLoadSkillsImplicitly(newValue === "ON");
        ctx.ui.notify(`Load skills implicitly set to ${newValue}`, "info");
        break;
      case "loadExtensionsImplicitly":
        store.mutate.agent.setLoadExtensionsImplicitly(newValue === "ON");
        ctx.ui.notify(`Load extensions implicitly set to ${newValue}`, "info");
        break;
      case "loadToolsImplicitly":
        store.mutate.agent.setLoadToolsImplicitly(newValue === "ON");
        ctx.ui.notify(`Load tools implicitly set to ${newValue}`, "info");
        break;
    }
  };

  await ctx.ui.custom((_tui, theme, _kb, done) => {
    const settingsList = new SettingsList(items, 10, buildSettingsListTheme(theme), onChange, () => done(undefined));
    return new SettingsListWrapper(settingsList, {
      title: "System Prompt",
      theme,
      onCancel: () => done(undefined),
      onRebuild: (r) => {
        rebuild = r;
      },
    });
  });
}
