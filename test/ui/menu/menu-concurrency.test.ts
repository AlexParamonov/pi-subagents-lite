/**
 * menu-concurrency.test.ts — Tests for showConcurrencySettingsMenu using SettingsList.
 *
 * Uses ctx.ui.custom with SettingsList. Limits are target-level (session/global/
 * project per ADR-0008) with a nested level picker for remove/clear.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vite-plus/test";
import { mockModules, resetConfig, selectDialogInstances } from "../../menu-mock-setup.js";
import { createMockCtx } from "../../menu-test-helpers.js";
import type { Component, SelectItem, SettingItem, SettingsListTheme, SelectListTheme } from "@earendil-works/pi-tui";
import type { SettingsListWrapperOptions } from "../../../src/ui/menu/wrappers/settings-list.js";

let settingsListCalls: Array<{
  items: SettingItem[];
  onChange: (id: string, newValue: string) => void;
  onCancel: () => void;
  submenuComponent: Component | null;
  activate: (id: string) => void;
}> = [];
let inputInstances: Array<{
  value: string;
  onSubmit?: (value: string) => void;
  onEscape?: () => void;
  setValue: (v: string) => void;
  getValue: () => string;
}> = [];
let selectListInstances: Array<{
  items: SelectItem[];
  onSelect?: (item: SelectItem) => void;
  onCancel?: () => void;
}> = [];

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
      activate(id: string) {
        activatePickerRow(this, id);
      }
    },
    SelectList: class MockSelectList {
      items: SelectItem[];
      onSelect?: (item: SelectItem) => void;
      onCancel?: () => void;
      constructor(items: SelectItem[], _maxVisible: number, _theme: SelectListTheme) {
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
      constructor() {
        inputInstances.push(this);
      }
    },
  };
});

vi.mock("../../../src/ui/menu/wrappers/settings-list.js", () => ({
  SettingsListWrapper: class MockSettingsListWrapper {
    constructor(_component: Component, _options: SettingsListWrapperOptions) {}
    render() {
      return [];
    }
    handleInput() {}
    invalidate() {}
  },
}));

// Import AFTER mock setup
import { showConcurrencySettingsMenu } from "../../../src/ui/menu/menu-concurrency.js";

afterEach(() => resetConfig());

function resetMenuState(): void {
  settingsListCalls = [];
  inputInstances = [];
  selectListInstances = [];
  vi.clearAllMocks();
}

describe("showConcurrencySettingsMenu — SettingsList migration", () => {
  beforeEach(() => {
    resetConfig();
    resetMenuState();
  });

  it("sets the default at a target level via the picker", async () => {
    mockModules.mockProjectTargetOffered = true;
    const ctx = createMockCtx();
    await showConcurrencySettingsMenu(ctx, []);
    const item = settingsListCalls[0].items.find((i) => i.id === "defaultConcurrency")!;
    const done = vi.fn();
    item.submenu!("4", done);

    // Set at a target level → value input (no separate mode list)
    const modeList = settingsListCalls[settingsListCalls.length - 1];
    modeList.activate("project");

    const input = inputInstances[inputInstances.length - 1];
    expect(input.value).toBe("4");
    input.onSubmit!("6");

    expect(mockModules.mockProjectConfig.concurrency.default).toBe(6);
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("6"), "info");
    expect(done).toHaveBeenCalledWith("6");
  });

  it("remove default limit — nested target pick removes at the picked level", async () => {
    mockModules.mockProjectTargetOffered = true;
    mockModules.mockConfig.concurrency = { default: 4 };
    mockModules.mockProjectConfig.concurrency.default = 8;
    const ctx = createMockCtx();
    await showConcurrencySettingsMenu(ctx, []);
    const item = settingsListCalls[0].items.find((i) => i.id === "defaultConcurrency")!;
    const done = vi.fn();
    item.submenu!("8", done);
    const modeList = settingsListCalls[settingsListCalls.length - 1];
    modeList.activate("clear");

    const targetList = settingsListCalls[settingsListCalls.length - 1];
    targetList.activate("project");

    expect(mockModules.mockProjectConfig.concurrency.default).toBeUndefined();
    expect(mockModules.mockConfig.concurrency.default).toBe(4);
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.any(String), "info");
    expect(done).toHaveBeenCalledWith("project");
  });
});

describe("showConcurrencySettingsMenu — per-provider limits", () => {
  beforeEach(() => {
    resetConfig();
    resetMenuState();
  });

  it("remove provider limit — nested target pick removes at the picked level", async () => {
    mockModules.mockProjectTargetOffered = true;
    mockModules.mockConfig.concurrency = { default: 4, providers: { llamacpp: 2 } };
    mockModules.mockProjectConfig.concurrency.providers = { llamacpp: 3 };
    const ctx = createMockCtx();
    await showConcurrencySettingsMenu(ctx, ["llamacpp/4b"]);
    const item = settingsListCalls[0].items.find((i) => i.id === "provider:llamacpp")!;
    const done = vi.fn();
    item.submenu!("2", done);
    const modeList = settingsListCalls[settingsListCalls.length - 1];
    modeList.activate("clear");

    const targetList = settingsListCalls[settingsListCalls.length - 1];
    targetList.activate("project");

    expect(mockModules.mockProjectConfig.concurrency.providers!.llamacpp).toBeUndefined();
    expect(mockModules.mockConfig.concurrency.providers!.llamacpp).toBe(2);
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.any(String), "info");
    expect(done).toHaveBeenCalledWith("project");
  });

  it("edit provider limit — target pick then Input applies at the picked level", async () => {
    mockModules.mockConfig.concurrency = { default: 4, providers: { llamacpp: 2 } };
    const ctx = createMockCtx();
    await showConcurrencySettingsMenu(ctx, ["llamacpp/4b"]);
    const item = settingsListCalls[0].items.find((i) => i.id === "provider:llamacpp")!;
    const done = vi.fn();
    item.submenu!("2", done);

    const modeList = settingsListCalls[settingsListCalls.length - 1];
    modeList.activate("session");

    const input = inputInstances[inputInstances.length - 1];
    expect(input).toBeDefined();
    expect(input.value).toBe("2");

    input.onSubmit!("5");
    expect(mockModules.mockSessionConcurrency.providers!.llamacpp).toBe(5);
    expect(mockModules.mockConfig.concurrency.providers!.llamacpp).toBe(2);
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.any(String), "info");
    expect(done).toHaveBeenCalledWith("5");
  });

  it("add provider limit — pick, target, then value", async () => {
    mockModules.mockProjectTargetOffered = true;
    const ctx = createMockCtx();
    await showConcurrencySettingsMenu(ctx, ["llamacpp/4b"]);
    const item = settingsListCalls[0].items.find((i) => i.id === "addProviderLimit")!;
    const done = vi.fn();
    item.submenu!("", done);

    const selector = selectDialogInstances[selectDialogInstances.length - 1];
    selector.callbacks.onSelect("llamacpp");

    const targetList = settingsListCalls[settingsListCalls.length - 1];
    targetList.activate("project");

    const input = inputInstances[inputInstances.length - 1];
    input.onSubmit!("3");

    expect(mockModules.mockProjectConfig.concurrency.providers!.llamacpp).toBe(3);
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.any(String), "info");
    expect(done).toHaveBeenCalledWith("3");
  });
});

describe("showConcurrencySettingsMenu — per-model limits", () => {
  beforeEach(() => {
    resetConfig();
    resetMenuState();
  });

  it("edit model limit — target pick then Input applies at the picked level", async () => {
    mockModules.mockConfig.concurrency = { default: 4, models: { "llamacpp/4b": 1 } };
    const ctx = createMockCtx();
    await showConcurrencySettingsMenu(ctx, ["llamacpp/4b"]);
    const item = settingsListCalls[0].items.find((i) => i.id === "model:llamacpp/4b")!;
    const done = vi.fn();
    item.submenu!("1", done);

    const modeList = settingsListCalls[settingsListCalls.length - 1];
    modeList.activate("global");

    const input = inputInstances[inputInstances.length - 1];
    expect(input.value).toBe("1");

    input.onSubmit!("8");
    expect(mockModules.mockConfig.concurrency.models!["llamacpp/4b"]).toBe(8);
    expect(done).toHaveBeenCalledWith("8");
  });
});

describe("showConcurrencySettingsMenu — clear all limits per target", () => {
  beforeEach(() => {
    resetConfig();
    resetMenuState();
  });

  it("clear all — target pick then confirm clears the picked level", async () => {
    mockModules.mockConfig.concurrency = {
      default: 4,
      providers: { llamacpp: 2, openai: 5 },
      models: { "llamacpp/4b": 3, "openai/gpt-4o": 1 },
    };
    const ctx = createMockCtx();
    await showConcurrencySettingsMenu(ctx, ["llamacpp/4b", "openai/gpt-4o"]);
    const item = settingsListCalls[0].items.find((i) => i.id === "resetAll")!;
    const done = vi.fn();
    item.submenu!("", done);
    const targetList = settingsListCalls[settingsListCalls.length - 1];
    targetList.activate("global");

    const confirmList = selectListInstances[selectListInstances.length - 1];
    expect(confirmList).toBeDefined();
    confirmList.onSelect!({ value: "Yes", label: "Yes" });

    expect(mockModules.mockConfig.concurrency).toEqual({});
    expect(mockModules.mockSessionConcurrency).toEqual({});
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.any(String), "info");
  });

  it("clear all at project clears only the project layer", async () => {
    mockModules.mockProjectTargetOffered = true;
    mockModules.mockConfig.concurrency = { default: 4, providers: { llamacpp: 2 } };
    mockModules.mockProjectConfig.concurrency = { default: 8, providers: { llamacpp: 3 } };
    const ctx = createMockCtx();
    await showConcurrencySettingsMenu(ctx, ["llamacpp/4b"]);
    const item = settingsListCalls[0].items.find((i) => i.id === "resetAll")!;
    const done = vi.fn();
    item.submenu!("", done);
    const targetList = settingsListCalls[settingsListCalls.length - 1];
    targetList.activate("project");
    const confirmList = selectListInstances[selectListInstances.length - 1];
    confirmList.onSelect!({ value: "Yes", label: "Yes" });

    expect(mockModules.mockProjectConfig.concurrency).toEqual({});
    expect(mockModules.mockConfig.concurrency).toEqual({ default: 4, providers: { llamacpp: 2 } });
  });

  it("clear all at session clears only the session layer", async () => {
    mockModules.mockSessionConcurrency = { default: 9, providers: { llamacpp: 3 } };
    const ctx = createMockCtx();
    await showConcurrencySettingsMenu(ctx, ["llamacpp/4b"]);
    const item = settingsListCalls[0].items.find((i) => i.id === "resetAll")!;
    const done = vi.fn();
    item.submenu!("", done);
    const targetList = settingsListCalls[settingsListCalls.length - 1];
    targetList.activate("session");
    const confirmList = selectListInstances[selectListInstances.length - 1];
    confirmList.onSelect!({ value: "Yes", label: "Yes" });

    expect(mockModules.mockSessionConcurrency).toEqual({});
    expect(mockModules.mockConfig.concurrency).toEqual({ default: 4 });
  });
});
