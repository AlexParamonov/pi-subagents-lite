/**
 * record-details-viewer-flag.test.ts — A details viewer owns the keyboard for as long as it is up.
 *
 * The plugin's terminal-input listener asks the widget whether a viewer is open before it touches a
 * key; only the overlay's own host can see the overlay, so `openRecordDetails` marks the widget from
 * the one place every caller goes through — the widget's Enter key and `/agents` alike. This pins
 * that bracket: held while pi's `ui.custom` is pending, released when it answers, and released when
 * the open fails.
 */

import { describe, it, expect, beforeEach, vi } from "vite-plus/test";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { StatsVisibility } from "../../src/ui/format.js";
import type { SubagentsConfig } from "../../src/models/model-precedence.js";
import { makeAgentRecord, shellMock } from "../fixtures.js";
import { asUiCustom } from "../pi-boundaries.js";
import { openRecordDetails } from "../../src/ui/record-details.js";

const { mockWidget, mockStore } = vi.hoisted(() => {
  const state = { open: false };
  return {
    mockWidget: {
      isViewerOpen: () => state.open,
      setViewerOpen: (open: boolean) => {
        state.open = open;
      },
    },
    mockStore: {
      agent: {} as Partial<SubagentsConfig["agent"]>,
      statsVisibility: undefined as StatsVisibility | undefined,
    },
  };
});

vi.mock("../../src/shell.js", () =>
  shellMock({
    manager: { abort: vi.fn(), getRecord: vi.fn(), listAgents: vi.fn(() => []) },
    store: mockStore,
    widget: mockWidget as never,
  }),
);
vi.mock("../../src/pi-settings.js", () => ({
  getHideThinkingBlock: vi.fn(() => false),
  readPiSettings: vi.fn(),
}));

/** A `ui.custom` whose viewer stays up until the test closes it, the way pi's answers on `done()`. */
function uiHoldingViewer(): { ui: ExtensionUIContext; closeViewer: () => void } {
  let close: (() => void) | undefined;
  const ui = {
    getToolsExpanded: () => false,
    setToolsExpanded: () => {},
    custom: asUiCustom(
      () =>
        new Promise<unknown>((resolve) => {
          close = () => resolve(undefined);
        }),
    ),
  } as unknown as ExtensionUIContext;
  return {
    ui,
    closeViewer: () => {
      if (!close) throw new Error("no viewer was opened");
      close();
    },
  };
}

/** A Workflow run's record: the details viewer a run opens, with no session behind it. */
function runRecord() {
  return makeAgentRecord({
    id: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
    display: { type: "audit" as never, description: "http://127.0.0.1:4100" },
    execution: { settled: false, settlementCount: 0 },
    workflow: { name: "audit", remoteId: "wf-remote-1", prompt: "audit the diff", items: [] },
  });
}

describe("openRecordDetails owns the widget's viewer-open flag", () => {
  beforeEach(() => {
    mockWidget.setViewerOpen(false);
  });

  it("holds the flag while the viewer is up and releases it when the viewer closes", async () => {
    const { ui, closeViewer } = uiHoldingViewer();

    const opening = openRecordDetails(ui, runRecord());
    expect(mockWidget.isViewerOpen()).toBe(true);

    closeViewer();
    await opening;
    expect(mockWidget.isViewerOpen()).toBe(false);
  });

  it("releases the flag when the record has nothing to show", async () => {
    const { ui } = uiHoldingViewer();

    await expect(openRecordDetails(ui, makeAgentRecord())).rejects.toThrow(/has nothing to show/);
    expect(mockWidget.isViewerOpen()).toBe(false);
  });
});
