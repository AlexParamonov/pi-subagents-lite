/**
 * menu-widget-settings.test.ts — Tests for showWidgetSettingsMenu.
 *
 * Single flat SettingsList with 3 section headers (Layout, Display, Stats).
 * Behavior items (Finished agent retention, Ctrl+o shortcut) folded into Display.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vite-plus/test";
import type { Component, SettingItem, SettingsListTheme } from "@earendil-works/pi-tui";
import { mockModules, resetConfig } from "../../menu-mock-setup.js";
import { createMockCtx } from "../../menu-test-helpers.js";
import { getAgentConfig } from "../../../src/agents/agent-types.js";
import type { SettingsListWrapperOptions } from "../../../src/ui/menu/wrappers/settings-list.js";

// Capture constructor calls
let settingsListCalls: Array<{
  items: SettingItem[];
  onChange: (id: string, newValue: string) => void;
  onCancel: () => void;
}> = [];
let wrapperCalls: Array<{ title: string }> = [];
let inputInstances: Array<{
  value: string;
  onSubmit?: (value: string) => void;
  onEscape?: () => void;
  setValue: (v: string) => void;
  getValue: () => string;
}> = [];

vi.mock("@earendil-works/pi-tui", () => ({
  SettingsList: class MockSettingsList {
    items: SettingItem[];
    constructor(
      items: SettingItem[],
      _maxVisible: number,
      _theme: SettingsListTheme,
      onChange: (id: string, newValue: string) => void,
      onCancel: () => void,
    ) {
      this.items = items;
      settingsListCalls.push({ items, onChange, onCancel });
    }
  },
  Input: class MockInput {
    value = "";
    onSubmit?: (value: string) => void;
    onEscape?: () => void;
    setValue(v: string) {
      this.value = v;
    }
    getValue() {
      return this.value;
    }
    constructor() {
      inputInstances.push(this);
    }
  },
}));

vi.mock("../../../src/ui/menu/wrappers/settings-list.js", () => ({
  SettingsListWrapper: class MockSettingsListWrapper {
    constructor(_list: Component, options: SettingsListWrapperOptions) {
      wrapperCalls.push({ title: options.title });
    }
  },
}));

// Import AFTER mock setup
import { showWidgetSettingsMenu } from "../../../src/ui/menu/menu-widget-settings.js";

function resetState() {
  settingsListCalls = [];
  wrapperCalls = [];
  inputInstances = [];
}

function setupMockConfig() {
  mockModules.mockConfig.agent = {
    default: null,
    forceBackground: false,
    widgetMaxLines: 12,
    widgetMaxLinesCompact: 6,
    widgetCompact: false,
    showCompletionCards: true,
    widgetShortcut: false,
    widgetDescLengthFull: 50,
    widgetDescLengthCompact: 30,
    showTools: true,
    showTurns: true,
    showInput: true,
    showOutput: true,
    showContext: true,
    showCost: false,
    showTime: true,
    outputThinkingBufferSize: 0,
    finishedRetentionMinutes: 1,
    modelDisplayStyle: "name",
    statusBarFormat: "full",
    widgetShowModel: true,
    widgetShowThinking: true,
    widgetNavHint: true,
  };
  mockModules.mockSessionOverrides.default = null;
  mockModules.mockSessionShowCost = undefined;
}

afterEach(() => resetConfig());

describe("showWidgetSettingsMenu — flat SettingsList", () => {
  beforeEach(() => {
    setupMockConfig();
    vi.clearAllMocks();
    resetState();
    vi.mocked(getAgentConfig).mockImplementation(() => undefined);
  });

  it("compact onChange toggles store", async () => {
    mockModules.mockConfig.agent.widgetCompact = false;
    const ctx = createMockCtx();
    await showWidgetSettingsMenu(ctx);
    settingsListCalls[0].onChange("compact", "ON");
    expect(mockModules.mockConfig.agent.widgetCompact).toBe(true);
  });

  it("showModel onChange toggles store", async () => {
    mockModules.mockConfig.agent.widgetShowModel = true;
    const ctx = createMockCtx();
    await showWidgetSettingsMenu(ctx);
    settingsListCalls[0].onChange("showModel", "OFF");
    expect(mockModules.mockConfig.agent.widgetShowModel).toBe(false);
  });

  it("modelDisplayStyle onChange toggles between id/name", async () => {
    mockModules.mockConfig.agent.modelDisplayStyle = "id";
    const ctx = createMockCtx();
    await showWidgetSettingsMenu(ctx);
    settingsListCalls[0].onChange("modelDisplayStyle", "Name");
    expect(mockModules.mockConfig.agent.modelDisplayStyle).toBe("name");
  });

  it("showThinking onChange toggles store", async () => {
    mockModules.mockConfig.agent.widgetShowThinking = true;
    const ctx = createMockCtx();
    await showWidgetSettingsMenu(ctx);
    settingsListCalls[0].onChange("showThinking", "OFF");
    expect(mockModules.mockConfig.agent.widgetShowThinking).toBe(false);
  });

  it("showBashPrograms onChange toggles store", async () => {
    const ctx = createMockCtx();
    await showWidgetSettingsMenu(ctx);
    settingsListCalls[0].onChange("showBashPrograms", "ON");
    expect(mockModules.mockConfig.agent.widgetShowBashPrograms).toBe(true);
    expect(ctx.ui.notify).toHaveBeenCalledWith("Show bash programs ON", "info");
    settingsListCalls[0].onChange("showBashPrograms", "OFF");
    expect(mockModules.mockConfig.agent.widgetShowBashPrograms).toBe(false);
  });

  it("navHint onChange toggles store", async () => {
    mockModules.mockConfig.agent.widgetNavHint = true;
    const ctx = createMockCtx();
    await showWidgetSettingsMenu(ctx);
    settingsListCalls[0].onChange("navHint", "OFF");
    expect(mockModules.mockConfig.agent.widgetNavHint).toBe(false);
  });

  it("shortcut onChange toggles store (now in Display section)", async () => {
    mockModules.mockConfig.agent.widgetShortcut = false;
    const ctx = createMockCtx();
    await showWidgetSettingsMenu(ctx);
    settingsListCalls[0].onChange("shortcut", "ON");
    expect(mockModules.mockConfig.agent.widgetShortcut).toBe(true);
  });

  it("stat toggles update store", async () => {
    const ctx = createMockCtx();
    await showWidgetSettingsMenu(ctx);
    const onChange = settingsListCalls[0].onChange;

    onChange("showTools", "OFF");
    expect(mockModules.mockConfig.agent.showTools).toBe(false);
    onChange("showCost", "ON");
    expect(mockModules.mockConfig.agent.showCost).toBe(true);
    onChange("showTime", "OFF");
    expect(mockModules.mockConfig.agent.showTime).toBe(false);
  });
});
