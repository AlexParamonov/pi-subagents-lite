/**
 * menus.test.ts — Tests for the dispatcher (showAgentsMainMenu).
 *
 * Uses SelectList via ctx.ui.custom. The dispatcher's job is to hand the
 * chosen entry to its submenu, so the test follows one choice all the way to
 * the action that choice performs.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vite-plus/test";
import { resetConfig } from "../../menu-mock-setup.js";
import { createMockCtx, type ComponentFactory } from "../../menu-test-helpers.js";
import { getAllTypes } from "../../../src/agents/agent-types.js";
import type { SelectItem, SettingItem, SettingsListTheme, SelectListTheme } from "@earendil-works/pi-tui";

let selectListCalls: Array<{
  items: SelectItem[];
  onSelect?: (item: SelectItem) => void;
  onCancel?: () => void;
}> = [];

vi.mock("@earendil-works/pi-tui", () => ({
  SettingsList: class MockSettingsList {
    items: SettingItem[];
    constructor(
      items: SettingItem[],
      _maxVisible: number,
      _theme: SettingsListTheme,
      _onChange: (id: string, newValue: string) => void,
      _onCancel: () => void,
    ) {
      this.items = items;
    }
  },
  SelectList: class MockSelectList {
    items: SelectItem[];
    maxVisible: number;
    onSelect?: (item: SelectItem) => void;
    onCancel?: () => void;
    constructor(items: SelectItem[], maxVisible: number, _theme: SelectListTheme) {
      this.items = items;
      this.maxVisible = maxVisible;
      selectListCalls.push(this);
    }
  },
  Input: class MockInput {},
}));

import { showAgentsMainMenu } from "../../../src/ui/menu/menus.js";

afterEach(() => resetConfig());

describe("showAgentsMainMenu dispatch", () => {
  beforeEach(() => {
    selectListCalls = [];
    vi.clearAllMocks();
    vi.mocked(getAllTypes).mockReturnValue([]);
  });

  it("hands the debug choice to the debug menu, whose action runs", async () => {
    let customCalls = 0;
    let debugList: (typeof selectListCalls)[number] | undefined;
    const ctx = createMockCtx([], [], [], {
      ui: {
        custom: vi.fn(async (factory: ComponentFactory) => {
          customCalls++;
          factory(
            { terminal: { rows: 40 } },
            { fg: (_c: string, t: string) => t, bold: (t: string) => t },
            null,
            () => {},
          );
          if (customCalls === 2) debugList = selectListCalls[1];
          return customCalls === 1 ? "debug" : undefined;
        }),
      },
    });

    await showAgentsMainMenu(ctx, ["anthropic/claude-sonnet-4-20250514"]);
    await debugList!.onSelect!({ value: "agent-types", label: "Agent types" });

    expect(ctx.ui.notify).toHaveBeenCalledWith("No agent types available", "info");
  });
});
