/**
 * Tests for createConfirmSubmenu — yes/no dialog for destructive actions.
 */

import { describe, it, expect, vi, beforeEach } from "vite-plus/test";
import type { SelectItem } from "@earendil-works/pi-tui";
import type { Theme } from "../../../../src/ui/types.js";

let selectListInstances: Array<{
  items: SelectItem[];
  onSelect?: (item: SelectItem) => void;
  onCancel?: () => void;
  render: (w: number) => string[];
  handleInput: (d: string) => void;
}> = [];

vi.mock("@earendil-works/pi-tui", () => ({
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
}));

// Avoid loading the real menu-helpers (which pulls in searchable-select and its
// full pi-tui dep graph). Only buildSelectListTheme is needed here.
vi.mock("../../../../src/ui/menu/helpers.js", () => ({
  buildSelectListTheme: () => ({ selectedPrefix: () => "" }),
}));

import { createConfirmSubmenu } from "../../../../src/ui/menu/submenus/confirm.js";

describe("createConfirmSubmenu", () => {
  beforeEach(() => {
    selectListInstances = [];
  });

  const mockTheme: Theme = {
    fg: (_c: string, t: string) => t,
    bg: (_c: string, t: string) => t,
    bold: (t: string) => t,
    italic: (t: string) => t,
  };

  it("calls onConfirm and done when Yes is selected", () => {
    const onConfirm = vi.fn();
    const done = vi.fn();
    const factory = createConfirmSubmenu({ message: "Are you sure?", theme: mockTheme, onConfirm });
    factory("", done);
    selectListInstances[0].onSelect!({ value: "Yes", label: "Yes" });
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(done).toHaveBeenCalledWith("Yes");
  });

  it("calls done without onConfirm when No is selected", () => {
    const onConfirm = vi.fn();
    const done = vi.fn();
    const factory = createConfirmSubmenu({ message: "Are you sure?", theme: mockTheme, onConfirm });
    factory("", done);
    selectListInstances[0].onSelect!({ value: "No", label: "No" });
    expect(onConfirm).not.toHaveBeenCalled();
    expect(done).toHaveBeenCalledWith();
  });

  it("calls done without onConfirm on cancel (Escape)", () => {
    const onConfirm = vi.fn();
    const done = vi.fn();
    const factory = createConfirmSubmenu({ message: "Are you sure?", theme: mockTheme, onConfirm });
    factory("", done);
    selectListInstances[0].onCancel!();
    expect(onConfirm).not.toHaveBeenCalled();
    expect(done).toHaveBeenCalledWith();
  });
});
