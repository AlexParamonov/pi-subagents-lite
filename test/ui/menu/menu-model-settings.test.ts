/**
 * menu-model-settings.test.ts — Tests for showModelSettingsMenu using SettingsList.
 *
 * Uses ctx.ui.custom with SettingsList. Model overrides go through target-level
 * submenus (session/global/project, nested per-level clear) per ADR-0008.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vite-plus/test";
import { mockModules, resetConfig, selectDialogInstances } from "../../menu-mock-setup.js";
import { createMockCtx } from "../../menu-test-helpers.js";
import { ConfigStore } from "../../../src/config/config-store.js";
import { memIO } from "../../config/config-store-helpers.js";
import { getAgentConfig, getAllTypes } from "../../../src/agents/agent-types.js";
import type { SettingsListWrapperOptions } from "../../../src/ui/menu/wrappers/settings-list.js";
import type { Component, SelectItem, SettingItem, SettingsListTheme } from "@earendil-works/pi-tui";
import type { ThinkingLevel } from "../../../src/types.js";
import type { PiSettingsScope } from "../../../src/pi-settings.js";

const piSettingsMock = vi.hoisted(() => ({
  getPiDefaultThinkingLevel: vi.fn<(cwd: string, scope?: PiSettingsScope) => ThinkingLevel | undefined>(
    () => undefined,
  ),
  getPiModelThinkingLevel: vi.fn<
    (cwd: string, provider: string, modelId: string, scope?: PiSettingsScope) => ThinkingLevel | undefined
  >(() => undefined),
  getPiModelThinkingLevels: vi.fn<(cwd: string, scope?: PiSettingsScope) => Record<string, ThinkingLevel>>(() => ({})),
}));

let settingsListCalls: Array<{
  items: SettingItem[];
  onChange: (id: string, newValue: string) => void;
  onCancel: () => void;
  submenuComponent: Component | null;
  activate: (id: string) => void;
}> = [];
let selectListInstances: Array<{
  items: SelectItem[];
  onSelect?: (item: SelectItem) => void;
  onCancel?: () => void;
}> = [];
let settingsListWrapperCalls: Array<{ component: Component; options: SettingsListWrapperOptions }> = [];

vi.mock("@earendil-works/pi-tui", async () => {
  const { activatePickerRow } = await import("../../menu-picker-helpers.js");
  return {
    SettingsList: class MockSettingsList {
      items: SettingItem[];
      onChange: (id: string, newValue: string) => void;
      onCancel: () => void;
      submenuComponent: Component | null = null;
      constructor(
        items: SettingItem[],
        _max: number,
        _theme: SettingsListTheme,
        onChange: (id: string, newValue: string) => void,
        onCancel: () => void,
      ) {
        this.items = items;
        this.onChange = onChange;
        this.onCancel = onCancel;
        settingsListCalls.push(this);
      }
      render() {
        return this.submenuComponent ? this.submenuComponent.render(80) : [];
      }
      handleInput() {}
      updateValue() {}
      activate(id: string) {
        activatePickerRow(this, id);
      }
    },
    SelectList: class MockSelectList {
      items: SelectItem[];
      onSelect?: (item: SelectItem) => void;
      onCancel?: () => void;
      constructor(items: SelectItem[]) {
        this.items = items;
        selectListInstances.push(this);
      }
      render() {
        return [];
      }
      handleInput() {}
    },
    Input: class MockInput {
      value = "";
      onSubmit?: (v: string) => void;
      onEscape?: () => void;
      setValue(v: string) {
        this.value = v;
      }
      getValue() {
        return this.value;
      }
    },
  };
});

vi.mock("../../../src/ui/menu/wrappers/settings-list.js", () => ({
  SettingsListWrapper: class MockSettingsListWrapper {
    constructor(component: Component, options: SettingsListWrapperOptions) {
      settingsListWrapperCalls.push({ component, options });
    }
    render() {
      return [];
    }
    handleInput() {}
    invalidate() {}
  },
}));

import { showModelSettingsMenu } from "../../../src/ui/menu/menu-model-settings.js";

vi.mock("../../../src/pi-settings.js", () => piSettingsMock);

function resetAgentState(): void {
  mockModules.mockConfig.agent = { default: null, forceBackground: false };
  mockModules.mockProjectConfig.agent = {};
  mockModules.mockSessionOverrides = { default: null };
  mockModules.mockSessionShowCost = undefined;
  mockModules.mockProjectTargetOffered = false;
}

/** True for group-header rows (bare model id section titles). The kind
 * marker is set by src on the SettingItem instance; the in-check keeps the
 * predicate honest against the public SettingItem type. */
const isGroupHeader = (item: SettingItem): item is SettingItem & { kind: "group-header" } =>
  "kind" in item && item.kind === "group-header";
/** Group-header rows of the last built item list. */
const groupHeaders = () => settingsListCalls[0].items.filter(isGroupHeader);
/** Index of the group header for a model id, or -1. */
const groupHeaderIndex = (modelId: string) =>
  settingsListCalls[0].items.findIndex((i) => isGroupHeader(i) && i.label === modelId);
/** The item with this id from the last built item list. */
const row = (id: string) => settingsListCalls[0].items.find((i) => i.id === id);

afterEach(() => {
  resetConfig();
  piSettingsMock.getPiDefaultThinkingLevel.mockReturnValue(undefined);
  piSettingsMock.getPiModelThinkingLevels.mockReturnValue({});
});

describe("showModelSettingsMenu — SettingsList migration", () => {
  beforeEach(() => {
    resetAgentState();
    settingsListCalls = [];
    selectListInstances = [];
    settingsListWrapperCalls = [];
    vi.clearAllMocks();
    vi.mocked(getAgentConfig).mockImplementation(() => undefined);
  });

  it("shows exactly one tag on the default row when multiple layers carry the key", async () => {
    mockModules.mockConfig.agent.default = "g/default";
    mockModules.mockProjectConfig.agent.default = "p/default";
    mockModules.mockSessionOverrides.default = "s/default";
    const ctx = createMockCtx();
    await showModelSettingsMenu(ctx, []);
    const item = settingsListCalls[0].items.find((i) => i.id === "defaultModel")!;
    expect(item.currentValue).toBe("s/default [session]");
  });
});

describe("showModelSettingsMenu — per-type overrides", () => {
  beforeEach(() => {
    resetAgentState();
    settingsListCalls = [];
    selectListInstances = [];
    settingsListWrapperCalls = [];
    vi.clearAllMocks();
    vi.mocked(getAgentConfig).mockImplementation((name: string) => {
      if (name === "Explore") return { name: "Explore", description: "", model: "openai/gpt-4o", systemPrompt: "" };
      if (name === "general-purpose")
        return {
          name: "general-purpose",
          description: "",
          model: "anthropic/claude-sonnet-4-20250514",
          systemPrompt: "",
        };
      return undefined;
    });
    vi.mocked(getAllTypes).mockReturnValue(["general-purpose", "Explore"]);
  });

  // The session default is a session-wide override: it beats the project
  // per-type key, so the row shows the session value and the [session] tag
  // instead of the stale project value.
  it("lists a shadowed project per-type override under a set session default with [session]", async () => {
    mockModules.mockProjectConfig.agent["Explore"] = "openai/gpt-4o";
    mockModules.mockSessionOverrides.default = "s/default";
    const ctx = createMockCtx();
    await showModelSettingsMenu(ctx, ["anthropic/claude-sonnet-4-20250514", "openai/gpt-4o"]);
    const item = settingsListCalls[0].items.find((i) => i.id === "type:Explore")!;
    expect(item).toBeDefined();
    expect(item.currentValue).toBe("medium (pi default) [session]");
    // frontmatter-only general-purpose stays hidden even though its model
    // (claude-sonnet) differs from the session default.
    const ids = settingsListCalls[0].items.map((i) => i.id);
    expect(ids).not.toContain("type:general-purpose");
  });
  it("keeps a session per-type override ahead of the session default", async () => {
    mockModules.mockSessionOverrides.default = "s/default";
    mockModules.mockSessionOverrides["Explore"] = "openai/gpt-4o";
    const ctx = createMockCtx();
    await showModelSettingsMenu(ctx, ["anthropic/claude-sonnet-4-20250514", "openai/gpt-4o"]);
    const items = settingsListCalls[0].items;
    const exploreRow = items.find((i) => i.id === "type:Explore")!;
    // Explore resolves to its session per-type override (gpt-4o, known →
    // thinking clamped to off), not the session default.
    expect(groupHeaderIndex("openai/gpt-4o")).toBeLessThan(items.indexOf(exploreRow));
    expect(exploreRow?.currentValue).toBe("off (pi default) [session]");
  });

  it("sets a per-type model at project level via the submenu", async () => {
    mockModules.mockProjectTargetOffered = true;
    mockModules.mockConfig.agent["Explore"] = "anthropic/claude-sonnet-4-20250514";
    const ctx = createMockCtx();
    await showModelSettingsMenu(ctx, ["anthropic/claude-sonnet-4-20250514", "openai/gpt-4o"]);
    const item = settingsListCalls[0].items.find((i) => i.id === "type:Explore")!;
    const done = vi.fn();
    item.submenu!("", done);

    const modeList = settingsListCalls[settingsListCalls.length - 1];
    modeList.activate("project");

    const selector = selectDialogInstances[selectDialogInstances.length - 1];
    selector.callbacks.onSelect("openai/gpt-4o");

    expect(mockModules.mockProjectConfig.agent["Explore"]).toBe("openai/gpt-4o");
    expect(mockModules.mockConfig.agent["Explore"]).toBe("anthropic/claude-sonnet-4-20250514");
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("openai/gpt-4o"), "info");
    expect(done).toHaveBeenCalledWith("openai/gpt-4o");
  });

  it("clears a per-type override at the global level via the nested picker", async () => {
    mockModules.mockConfig.agent["Explore"] = "anthropic/claude-sonnet-4-20250514";
    const ctx = createMockCtx();
    await showModelSettingsMenu(ctx, ["anthropic/claude-sonnet-4-20250514"]);
    const item = settingsListCalls[0].items.find((i) => i.id === "type:Explore")!;
    const done = vi.fn();
    item.submenu!("", done);
    const modeList = settingsListCalls[settingsListCalls.length - 1];
    modeList.activate("clear");

    const targetList = settingsListCalls[settingsListCalls.length - 1];
    targetList.activate("global");

    expect(mockModules.mockConfig.agent["Explore"]).toBeUndefined();
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("cleared"), "info");
    expect(done).toHaveBeenCalledWith("global");
  });

  it("per-type clear offers 'All levels' when two levels carry the key", async () => {
    mockModules.mockConfig.agent["Explore"] = "anthropic/claude-sonnet-4-20250514";
    mockModules.mockSessionOverrides["Explore"] = "s/explore";
    const ctx = createMockCtx();
    await showModelSettingsMenu(ctx, ["anthropic/claude-sonnet-4-20250514"]);
    const item = settingsListCalls[0].items.find((i) => i.id === "type:Explore")!;
    const done = vi.fn();
    item.submenu!("", done);
    const modeList = settingsListCalls[settingsListCalls.length - 1];
    modeList.activate("clear");

    const targetList = settingsListCalls[settingsListCalls.length - 1];
    expect(targetList.items.map((i) => i.id)).toEqual(["session", "global", "all"]);
    targetList.activate("session");

    expect(mockModules.mockSessionOverrides["Explore"]).toBeUndefined();
    expect(mockModules.mockConfig.agent["Explore"]).toBe("anthropic/claude-sonnet-4-20250514");
  });
});

describe("showModelSettingsMenu — model groups", () => {
  // Mirrors the issue's manual-test fixture: scout has a frontmatter model +
  // thinking, worker a frontmatter model (non-reasoning), plain inherits.
  beforeEach(() => {
    resetAgentState();
    settingsListCalls = [];
    selectListInstances = [];
    settingsListWrapperCalls = [];
    vi.clearAllMocks();
    piSettingsMock.getPiDefaultThinkingLevel.mockReturnValue(undefined);
    vi.mocked(getAgentConfig).mockImplementation((name: string) => {
      if (name === "scout")
        return {
          name: "scout",
          description: "",
          model: "anthropic/claude-sonnet-4-20250514",
          thinkingLevel: "high",
          systemPrompt: "",
        };
      if (name === "worker") return { name: "worker", description: "", model: "openai/gpt-4o", systemPrompt: "" };
      if (name === "plain") return { name: "plain", description: "", systemPrompt: "" };
      return undefined;
    });
    vi.mocked(getAllTypes).mockReturnValue(["scout", "worker", "plain"]);
  });

  it("renders one group header per non-default resolved model, alphabetical by model id", async () => {
    mockModules.mockConfig.agent["scout"] = "anthropic/claude-sonnet-4-20250514";
    mockModules.mockConfig.agent["worker"] = "openai/gpt-4o";
    const ctx = createMockCtx();
    await showModelSettingsMenu(ctx, ["anthropic/claude-sonnet-4-20250514", "openai/gpt-4o"]);
    expect(groupHeaders().map((h) => h.label)).toEqual(["anthropic/claude-sonnet-4-20250514", "openai/gpt-4o"]);
  });

  it("lists each non-default type once with name, clamped thinking, and provenance tag", async () => {
    mockModules.mockConfig.agent["scout"] = "anthropic/claude-sonnet-4-20250514";
    mockModules.mockConfig.agent["worker"] = "openai/gpt-4o";
    const ctx = createMockCtx();
    await showModelSettingsMenu(ctx, ["anthropic/claude-sonnet-4-20250514", "openai/gpt-4o"]);
    // scout: frontmatter thinking high, reasoning model → unclamped.
    expect(row("type:scout")?.label).toBe("scout");
    expect(row("type:scout")?.currentValue).toBe("high (frontmatter)");
    // worker: no thinking set → medium, clamped to off by the non-reasoning model.
    expect(row("type:worker")?.currentValue).toBe("off (pi default)");
    // plain resolves to the parent (effective default) → not listed.
    expect(row("type:plain")).toBeUndefined();
  });

  it("never lists frontmatter-only types even when their model differs from the effective default", async () => {
    const ctx = createMockCtx();
    await showModelSettingsMenu(ctx, ["anthropic/claude-sonnet-4-20250514", "openai/gpt-4o"]);
    // scout (opus) and worker (gpt-4o) carry frontmatter models but no
    // per-type override; plain inherits. None of them gets a row.
    expect(groupHeaders()).toEqual([]);
    expect(row("type:scout")).toBeUndefined();
    expect(row("type:worker")).toBeUndefined();
    expect(row("type:plain")).toBeUndefined();
  });

  it("tags rows by provenance: [project] for a project-layer override, untagged for global", async () => {
    // worker: project layer wins over global → [project].
    mockModules.mockProjectConfig.agent["worker"] = "openai/gpt-4o";
    mockModules.mockConfig.agent["worker"] = "anthropic/claude-sonnet-4-20250514";
    const ctx = createMockCtx();
    await showModelSettingsMenu(ctx, ["anthropic/claude-sonnet-4-20250514", "openai/gpt-4o"]);
    expect(row("type:worker")?.currentValue).toBe("off (pi default) [project]");

    // global-only override → untagged (the global layer is the default source).
    delete mockModules.mockProjectConfig.agent["worker"];
    mockModules.mockConfig.agent["worker"] = "openai/gpt-4o";
    await showModelSettingsMenu(ctx, ["anthropic/claude-sonnet-4-20250514", "openai/gpt-4o"]);
    expect(settingsListCalls[1].items.find((i) => i.id === "type:worker")?.currentValue).toBe("off (pi default)");
  });

  it("lists a per-type override equal to the default under the default's group with the winning tag", async () => {
    mockModules.mockConfig.agent.default = "openai/gpt-4o";
    mockModules.mockConfig.agent["plain"] = "openai/gpt-4o";
    const ctx = createMockCtx();
    await showModelSettingsMenu(ctx, ["anthropic/claude-sonnet-4-20250514", "openai/gpt-4o"]);
    // Only the default model's group renders: the frontmatter-only types are
    // never listed regardless of their resolved model.
    expect(groupHeaders().map((h) => h.label)).toEqual(["openai/gpt-4o"]);
    // plain: explicit global override equal to the default → listed, untagged.
    expect(row("type:plain")?.currentValue).toBe("off (pi default)");
    // worker: frontmatter gpt-4o equals the default, no override → stays hidden.
    expect(row("type:worker")).toBeUndefined();
    // scout: frontmatter opus differs from the default, no override → stays hidden.
    expect(row("type:scout")).toBeUndefined();
  });

  it("tags a session per-type override with [session] and clamps its thinking", async () => {
    mockModules.mockSessionOverrides["scout"] = "openai/gpt-4o";
    const ctx = createMockCtx();
    await showModelSettingsMenu(ctx, ["anthropic/claude-sonnet-4-20250514", "openai/gpt-4o"]);
    // scout's frontmatter thinking (high) clamps to off on the non-reasoning model.
    expect(row("type:scout")?.currentValue).toBe("off (frontmatter) [session]");
  });

  it("annotates an agent file holding `parent` as parent, not frontmatter", async () => {
    vi.mocked(getAgentConfig).mockImplementation((name: string) =>
      name === "plain" ? { name, description: "", systemPrompt: "", thinkingLevel: "parent" } : undefined,
    );
    mockModules.mockSessionOverrides["plain"] = "anthropic/claude-sonnet-4-20250514";
    const ctx = createMockCtx();
    ctx.thinkingLevel = "minimal";
    await showModelSettingsMenu(ctx, ["anthropic/claude-sonnet-4-20250514"]);
    expect(row("type:plain")?.currentValue).toBe("minimal (parent) [session]");
  });

  it("takes the parent level from the context the menu runs in, not the stored session context", async () => {
    // The shell's stored session context is set at session_start; the Agent tool
    // resolves `parent` against the context pi hands it. The row must explain the
    // level the run uses, so it reads the same context the runtime does.
    mockModules.mockSessionCtx.thinkingLevel = "high" as ThinkingLevel;
    vi.mocked(getAgentConfig).mockImplementation((name: string) =>
      name === "plain" ? { name, description: "", systemPrompt: "", thinkingLevel: "parent" } : undefined,
    );
    mockModules.mockSessionOverrides["plain"] = "anthropic/claude-sonnet-4-20250514";
    const ctx = createMockCtx();
    ctx.thinkingLevel = "minimal";
    await showModelSettingsMenu(ctx, ["anthropic/claude-sonnet-4-20250514"]);
    expect(row("type:plain")?.currentValue).toBe("minimal (parent) [session]");
  });

  it("shows the effective defaultThinking when frontmatter thinking is unset", async () => {
    mockModules.mockConfig.agent.defaultThinking = "low";
    mockModules.mockSessionOverrides["plain"] = "anthropic/claude-sonnet-4-20250514";
    const ctx = createMockCtx();
    await showModelSettingsMenu(ctx, ["anthropic/claude-sonnet-4-20250514"]);
    expect(row("type:plain")?.currentValue).toBe("low (subagent default) [session]");
  });

  it("shows pi's defaultThinkingLevel when no thinking source is set", async () => {
    piSettingsMock.getPiDefaultThinkingLevel.mockReturnValue("low");
    mockModules.mockSessionOverrides["plain"] = "anthropic/claude-sonnet-4-20250514";
    const ctx = createMockCtx();
    await showModelSettingsMenu(ctx, ["anthropic/claude-sonnet-4-20250514"]);
    expect(row("type:plain")?.currentValue).toBe("low (pi default) [session]");
  });

  it("shows the per-model level (clamped) when it is the effective source", async () => {
    piSettingsMock.getPiModelThinkingLevels.mockReturnValue({ "anthropic/claude-sonnet-4-20250514": "high" });
    mockModules.mockSessionOverrides["plain"] = "anthropic/claude-sonnet-4-20250514";
    const ctx = createMockCtx();
    await showModelSettingsMenu(ctx, ["anthropic/claude-sonnet-4-20250514"]);
    expect(row("type:plain")?.currentValue).toBe("high (pi per-model) [session]");
  });

  it("clamps the per-model level to the group model's supported levels", async () => {
    piSettingsMock.getPiModelThinkingLevels.mockReturnValue({ "openai/gpt-4o": "max" });
    mockModules.mockSessionOverrides["worker"] = "openai/gpt-4o";
    const ctx = createMockCtx();
    await showModelSettingsMenu(ctx, ["anthropic/claude-sonnet-4-20250514", "openai/gpt-4o"]);
    expect(row("type:worker")?.currentValue).toBe("off (pi per-model) [session]");
  });

  it("frontmatter thinking beats the per-model level in the menu", async () => {
    piSettingsMock.getPiModelThinkingLevels.mockReturnValue({ "anthropic/claude-sonnet-4-20250514": "high" });
    vi.mocked(getAgentConfig).mockImplementation((name: string) =>
      name === "plain" ? { name, description: "", systemPrompt: "", thinkingLevel: "low" as const } : undefined,
    );
    mockModules.mockSessionOverrides["plain"] = "anthropic/claude-sonnet-4-20250514";
    const ctx = createMockCtx();
    await showModelSettingsMenu(ctx, ["anthropic/claude-sonnet-4-20250514"]);
    expect(row("type:plain")?.currentValue).toBe("low (frontmatter) [session]");
  });

  it("per-model beats defaultThinking in the menu", async () => {
    piSettingsMock.getPiModelThinkingLevels.mockReturnValue({ "anthropic/claude-sonnet-4-20250514": "low" });
    mockModules.mockConfig.agent.defaultThinking = "max";
    mockModules.mockSessionOverrides["plain"] = "anthropic/claude-sonnet-4-20250514";
    const ctx = createMockCtx();
    await showModelSettingsMenu(ctx, ["anthropic/claude-sonnet-4-20250514"]);
    expect(row("type:plain")?.currentValue).toBe("low (pi per-model) [session]");
  });

  it("falls through to the old chain when the resolved model has no per-model entry", async () => {
    piSettingsMock.getPiModelThinkingLevels.mockReturnValue({ "openai/gpt-4o": "high" });
    mockModules.mockConfig.agent.defaultThinking = "low";
    mockModules.mockSessionOverrides["plain"] = "anthropic/claude-sonnet-4-20250514";
    const ctx = createMockCtx();
    await showModelSettingsMenu(ctx, ["anthropic/claude-sonnet-4-20250514"]);
    expect(row("type:plain")?.currentValue).toBe("low (subagent default) [session]");
  });

  it("lists an empty-string per-type override with a clear path to its carrying level", async () => {
    mockModules.mockConfig.agent["scout"] = "";
    const ctx = createMockCtx();
    await showModelSettingsMenu(ctx, ["anthropic/claude-sonnet-4-20250514", "openai/gpt-4o"]);
    const scout = row("type:scout")!;
    expect(scout).toBeDefined();
    const done = vi.fn();
    scout.submenu!("", done);
    const modeList = settingsListCalls[settingsListCalls.length - 1];
    modeList.activate("clear");
    const targetList = settingsListCalls[settingsListCalls.length - 1];
    expect(targetList.items.map((i) => i.id)).toContain("global");
  });

  it("groups an unknown resolved model by its raw id without clamping", async () => {
    vi.mocked(getAgentConfig).mockImplementation((name: string) =>
      name === "scout"
        ? { name, description: "", systemPrompt: "", thinkingLevel: "high" }
        : { name, description: "", systemPrompt: "" },
    );
    mockModules.mockConfig.agent["scout"] = "custom/unknown-1";
    const ctx = createMockCtx();
    await showModelSettingsMenu(ctx, []);
    expect(groupHeaders().map((h) => h.label)).toContain("custom/unknown-1");
    expect(row("type:scout")?.currentValue).toBe("high (frontmatter)");
  });

  it("re-groups a row under the new model with [session] tag after a session override", async () => {
    mockModules.mockConfig.agent["scout"] = "anthropic/claude-sonnet-4-20250514";
    const ctx = createMockCtx();
    await showModelSettingsMenu(ctx, ["anthropic/claude-sonnet-4-20250514", "openai/gpt-4o"]);
    const scout = row("type:scout")!;
    expect(scout).toBeDefined();
    const done = vi.fn();
    scout.submenu!("", done);
    const modeList = settingsListCalls[settingsListCalls.length - 1];
    modeList.activate("session");
    const selector = selectDialogInstances[selectDialogInstances.length - 1];
    selector.callbacks.onSelect("openai/gpt-4o");
    expect(mockModules.mockSessionOverrides["scout"]).toBe("openai/gpt-4o");
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("session"), "info");

    // Reopen: scout sits under the new model's group with the [session] tag.
    settingsListCalls = [];
    await showModelSettingsMenu(ctx, ["anthropic/claude-sonnet-4-20250514", "openai/gpt-4o"]);
    const reopened = settingsListCalls[0].items;
    const scoutRow = reopened.find((i) => i.id === "type:scout")!;
    expect(scoutRow.currentValue).toBe("off (frontmatter) [session]");
    expect(reopened.filter(isGroupHeader).map((i) => i.label)).toEqual(["openai/gpt-4o"]);
  });
});

describe("showModelSettingsMenu — clear all overrides per target", () => {
  beforeEach(() => {
    resetAgentState();
    settingsListCalls = [];
    selectListInstances = [];
    settingsListWrapperCalls = [];
    vi.clearAllMocks();
    vi.mocked(getAgentConfig).mockImplementation(() => undefined);
    vi.mocked(getAllTypes).mockReturnValue(["general-purpose", "Explore"]);
  });

  it("clear-all at global clears config overrides after target pick + confirm", async () => {
    mockModules.mockConfig.agent["Explore"] = "openai/gpt-4o";
    mockModules.mockConfig.agent.default = "anthropic/claude-sonnet-4-20250514";
    const ctx = createMockCtx();
    await showModelSettingsMenu(ctx, []);
    const item = settingsListCalls[0].items.find((i) => i.id === "clearAll")!;
    const done = vi.fn();
    item.submenu!("", done);
    const targetList = settingsListCalls[settingsListCalls.length - 1];
    targetList.activate("global");

    const confirmList = selectListInstances[selectListInstances.length - 1];
    confirmList.onSelect!({ value: "Yes", label: "Yes" });

    expect(mockModules.mockConfig.agent["Explore"]).toBeUndefined();
    // The model family clears too (default is a model key).
    expect(mockModules.mockConfig.agent.default).toBeUndefined();
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("cleared"), "info");
  });

  it("clear-all at project clears the project layer only", async () => {
    mockModules.mockProjectTargetOffered = true;
    mockModules.mockProjectConfig.agent["Explore"] = "openai/gpt-4o";
    mockModules.mockConfig.agent["Explore"] = "anthropic/claude-sonnet-4-20250514";
    const ctx = createMockCtx();
    await showModelSettingsMenu(ctx, []);
    const item = settingsListCalls[0].items.find((i) => i.id === "clearAll")!;
    const done = vi.fn();
    item.submenu!("", done);
    const targetList = settingsListCalls[settingsListCalls.length - 1];
    targetList.activate("project");
    const confirmList = selectListInstances[selectListInstances.length - 1];
    confirmList.onSelect!({ value: "Yes", label: "Yes" });

    expect(mockModules.mockProjectConfig.agent["Explore"]).toBeUndefined();
    expect(mockModules.mockConfig.agent["Explore"]).toBe("anthropic/claude-sonnet-4-20250514");
  });

  it("clear-all at all levels clears session, global and project", async () => {
    mockModules.mockProjectTargetOffered = true;
    mockModules.mockSessionOverrides["Explore"] = "s/explore";
    mockModules.mockConfig.agent["Explore"] = "g/explore";
    mockModules.mockProjectConfig.agent["Explore"] = "p/explore";
    const ctx = createMockCtx();
    await showModelSettingsMenu(ctx, []);
    const item = settingsListCalls[0].items.find((i) => i.id === "clearAll")!;
    const done = vi.fn();
    item.submenu!("", done);
    const targetList = settingsListCalls[settingsListCalls.length - 1];
    targetList.activate("all");
    const confirmList = selectListInstances[selectListInstances.length - 1];
    confirmList.onSelect!({ value: "Yes", label: "Yes" });

    expect(mockModules.mockSessionOverrides).toEqual({ default: null });
    expect(mockModules.mockConfig.agent["Explore"]).toBeUndefined();
    expect(mockModules.mockProjectConfig.agent["Explore"]).toBeUndefined();
  });

  it("clear-all at session resets session overrides", async () => {
    mockModules.mockSessionOverrides["Explore"] = "s/explore";
    const ctx = createMockCtx();
    await showModelSettingsMenu(ctx, []);
    const item = settingsListCalls[0].items.find((i) => i.id === "clearAll")!;
    const done = vi.fn();
    item.submenu!("", done);
    const targetList = settingsListCalls[settingsListCalls.length - 1];
    targetList.activate("session");
    const confirmList = selectListInstances[selectListInstances.length - 1];
    confirmList.onSelect!({ value: "Yes", label: "Yes" });

    expect(mockModules.mockSessionOverrides).toEqual({ default: null });
  });
});

describe("showModelSettingsMenu — '(inherits parent)' clears the picked layer (real ConfigStore)", () => {
  beforeEach(() => {
    resetAgentState();
    settingsListCalls = [];
    selectListInstances = [];
    settingsListWrapperCalls = [];
    vi.clearAllMocks();
    vi.mocked(getAgentConfig).mockImplementation(() => undefined);
  });

  // Regression: the picker returns the literal "(inherits parent)" string (never
  // null). Selecting it must delete the key at the picked layer (ADR-0008 delete
  // semantics), not store the sentinel as a model value. Driven through the real
  // ConfigStore so the mock-store mirror cannot hide the bug.
  it("at the global target deletes the global key and modelFor falls through to parent", async () => {
    const store = new ConfigStore(memIO({ global: { agent: { default: "g/default" } }, projectStatus: "loaded" }).io);
    mockModules.mockStoreOverride = store;
    const ctx = createMockCtx();
    await showModelSettingsMenu(ctx, ["openai/gpt-4o"]);

    const item = settingsListCalls[0].items.find((i) => i.id === "defaultModel")!;
    const done = vi.fn();
    item.submenu!("", done);
    settingsListCalls[settingsListCalls.length - 1].activate("global");
    selectDialogInstances[selectDialogInstances.length - 1].callbacks.onSelect("(inherits parent)");

    expect(store.hasGlobalModelKey("default")).toBe(false);
    expect(store.agent.defaultModel).toBeNull();
    expect(store.modelFor("Explore", "parent-id")).toBe("parent-id");
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("inherits parent"), "info");
  });

  it("at the project target deletes only the project key and the global value applies again", async () => {
    const store = new ConfigStore(
      memIO({
        global: { agent: { default: "g/default" } },
        project: { agent: { default: "p/default" } },
        projectStatus: "loaded",
      }).io,
    );
    mockModules.mockStoreOverride = store;
    const ctx = createMockCtx();
    await showModelSettingsMenu(ctx, ["openai/gpt-4o"]);

    const item = settingsListCalls[0].items.find((i) => i.id === "defaultModel")!;
    const done = vi.fn();
    item.submenu!("", done);
    settingsListCalls[settingsListCalls.length - 1].activate("project");
    selectDialogInstances[selectDialogInstances.length - 1].callbacks.onSelect("(inherits parent)");

    expect(store.hasProjectModelKey("default")).toBe(false);
    expect(store.hasGlobalModelKey("default")).toBe(true);
    expect(store.agent.defaultModel).toBe("g/default");
    expect(store.modelFor("Explore", "parent-id")).toBe("g/default");
  });

  it("at the session target clears the session override and the config value applies again", async () => {
    const store = new ConfigStore(memIO({ global: { agent: { default: "g/default" } }, projectStatus: "loaded" }).io);
    store.mutate.session.setOverride("default", "s/default");
    mockModules.mockStoreOverride = store;
    const ctx = createMockCtx();
    await showModelSettingsMenu(ctx, ["openai/gpt-4o"]);

    const item = settingsListCalls[0].items.find((i) => i.id === "defaultModel")!;
    const done = vi.fn();
    item.submenu!("", done);
    settingsListCalls[settingsListCalls.length - 1].activate("session");
    selectDialogInstances[selectDialogInstances.length - 1].callbacks.onSelect("(inherits parent)");

    expect(store.sessionDefaultModel).toBeNull();
    expect(store.modelFor("Explore", "parent-id")).toBe("g/default");
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("inherits parent"), "info");
  });
});
