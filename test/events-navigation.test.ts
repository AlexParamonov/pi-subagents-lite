/**
 * events-navigation.test.ts — Tests for the real navigation key handler from events.ts.
 *
 * Drives createNavInputHandler with stubbed shell singletons (getManager, getWidget)
 * and a minimal ctx. Every assertion exercises the actual handler code.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vite-plus/test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { KeyId } from "@earendil-works/pi-tui";
import type { AgentConfig } from "../src/agents/types.js";
import type { AgentRecord } from "../src/types.js";
import { makeAgentRecord } from "./fixtures.js";
import { asAgentSession, asExtensionContext } from "./pi-boundaries.js";

vi.mock("@earendil-works/pi-coding-agent", () => ({
  getAgentDir: () => "/home/test/.pi/agent",
}));
import { createNavInputHandler } from "../src/events.js";

/* ------------------------------------------------------------------ */
/*  Mock setup                                                        */
/* ------------------------------------------------------------------ */

const mockMatchesKey = vi.fn<(data: string, keyId: KeyId) => boolean>();
const mockKeybindingMatches = vi.fn<(data: string, id: string) => boolean>(() => false);
const mockIsKeyRelease = vi.fn<(data: string) => boolean>(() => false);

vi.mock("@earendil-works/pi-tui", () => ({
  matchesKey: (data: string, keyId: KeyId) => mockMatchesKey(data, keyId),
  isKeyRelease: (data: string) => mockIsKeyRelease(data),
  truncateToWidth: (text: string, _width: number) => text,
  Editor: class Editor {},
  Container: class Container {},
  Markdown: class Markdown {},
  Spacer: class Spacer {},
  Text: class Text {},
  getKeybindings: () => ({ matches: (data: string, id: string) => mockKeybindingMatches(data, id) }),
  visibleWidth: (text: string) => text.length,
}));

vi.mock("../src/agents/agent-types.js", () => ({
  getConfig: (type: string) => ({
    displayName: type.charAt(0).toUpperCase() + type.slice(1),
    tools: [],
    maxTurns: undefined,
    thinkingLevel: undefined,
  }),
  registerAgents: vi.fn(),
  getAvailableTypes: vi.fn(() => []),
  setAgentScanDirs: vi.fn(),
}));

vi.mock("../src/agents/default-agents.js", () => ({
  DEFAULT_AGENTS: new Map(),
}));

vi.mock("../src/agents/agent-discovery.js", () => ({
  scanAgentFilesInDir: vi.fn(async () => new Map()),
  mergeAgents: vi.fn((...maps: Map<string, AgentConfig>[]) => {
    const merged = new Map<string, AgentConfig>();
    for (const m of maps) for (const [k, v] of m) merged.set(k, v);
    return merged;
  }),
}));

vi.mock("../src/agents/agent-manager.js", () => ({
  AgentManager: class AgentManager {
    listAgents() {
      return [];
    }
    getAgent() {
      return undefined;
    }
    setConcurrency() {}
    getTotalAgentCost() {
      return 0;
    }
    setOnComplete() {}
    dispose() {
      return Promise.resolve();
    }
  },
}));

vi.mock("../src/ui/agent-widget.js", () => ({
  AgentWidget: class AgentWidget {},
}));

/** Options of every ConversationViewer the entry points construct. Their rendering is
 * pinned in the viewer's own suite; here only what the composition root passes matters. */
type ViewerArgs = ConstructorParameters<typeof import("../src/ui/conversation-viewer.js").ConversationViewer>;
const viewerOptions: ViewerArgs[5][] = [];
vi.mock("../src/ui/conversation-viewer.js", () => ({
  ConversationViewer: class MockConversationViewer {
    constructor(...args: ViewerArgs) {
      viewerOptions.push(args[5]);
    }
    setModelDisplayStyle() {}
  },
}));

vi.mock("../src/ui/result-viewer.js", () => ({
  ResultViewer: class ResultViewer {},
}));

vi.mock("../src/spawn/spawn-coordinator.js", () => ({
  SpawnCoordinator: class SpawnCoordinator {},
}));

vi.mock("../src/agents/tool-execution.js", () => ({
  toolCallListener: vi.fn(),
}));

vi.mock("../src/registration.js", () => ({
  registerAgentTool: vi.fn(),
}));

vi.mock("../src/ui/format.js", () => ({
  formatMs: vi.fn(() => "0s"),
  buildStatsParts: vi.fn(() => []),
  getDisplayName: vi.fn((type: string) => type),
  recordDisplayName: vi.fn((record: AgentRecord, name: string) =>
    record.workflow ? `${record.workflow.name} workflow` : name,
  ),
}));

const mockManager = {
  listAgents: vi.fn(() => []),
  getTotalAgentCost: vi.fn(() => 0),
};

const mockWidget = {
  isViewerOpen: vi.fn(() => false),
  isEditorFocused: vi.fn(() => true),
  isNavActive: vi.fn(() => false),
  navActivate: vi.fn(),
  navUp: vi.fn(),
  navDown: vi.fn(),
  navSelect: vi.fn<() => AgentRecord | null>(() => null),
  navDeactivate: vi.fn(),
  setViewerOpen: vi.fn(),
  highlightedIndex: vi.fn(() => 0),
  hasVisibleAgents: vi.fn(() => true),
  update: vi.fn(),
};

const mockStore = {
  notifyToolsExpanded: vi.fn(),
  agent: { compactToolCalls: false, ungroupedTools: [] as string[], modelDisplayStyle: "id" as const },
};

vi.mock("../src/shell.js", () => ({
  getManager: () => mockManager,
  getWidget: () => mockWidget,
  getStore: () => mockStore,
  getCoordinator: () => ({}),
  getPiInstance: () => ({}),
  getSessionCtx: () => ({}),
  setSessionCtx: vi.fn(),
  setManager: vi.fn(),
  setWidget: vi.fn(),
  setCoordinator: vi.fn(),
}));

/* ------------------------------------------------------------------ */
/*  Tests                                                             */
/* ------------------------------------------------------------------ */

describe("navigation key handler (createNavInputHandler)", () => {
  let ctx: ExtensionContext;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    mockWidget.isViewerOpen.mockReturnValue(false);
    mockWidget.isEditorFocused.mockReturnValue(true);
    mockWidget.isNavActive.mockReturnValue(false);
    mockWidget.highlightedIndex.mockReturnValue(0);
    mockManager.listAgents.mockReturnValue([]);
    mockStore.agent.compactToolCalls = false;
    mockStore.agent.ungroupedTools = [];
    viewerOptions.length = 0;
    mockMatchesKey.mockReturnValue(false);
    mockIsKeyRelease.mockReturnValue(false);
    ctx = asExtensionContext({
      ui: {
        getEditorText: vi.fn(() => ""),
        notify: vi.fn(),
        getToolsExpanded: vi.fn(() => false),
      },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("key release ignored", () => {
    it("returns undefined for key release events", () => {
      mockIsKeyRelease.mockReturnValue(true);
      const handler = createNavInputHandler(ctx);
      const result = handler("some_key");
      expect(result).toBeUndefined();
      expect(mockWidget.navActivate).not.toHaveBeenCalled();
    });
  });

  describe("viewer open guard", () => {
    it("returns undefined when viewer is open", () => {
      mockWidget.isViewerOpen.mockReturnValue(true);
      mockMatchesKey.mockReturnValue(true);
      const handler = createNavInputHandler(ctx);
      const result = handler("down");
      expect(result).toBeUndefined();
      expect(mockWidget.navActivate).not.toHaveBeenCalled();
    });

    it("passes Escape on to the viewer even when nav was armed", () => {
      // Escape is this listener's own "leave nav" key; while a viewer holds the keyboard it belongs to
      // the viewer, or the details stay open and nothing else ever sees the key.
      mockWidget.isViewerOpen.mockReturnValue(true);
      mockWidget.isNavActive.mockReturnValue(true);
      mockMatchesKey.mockImplementation((_d: string, key: KeyId) => key === "escape");
      const handler = createNavInputHandler(ctx);
      const result = handler("\u001b");
      expect(result).toBeUndefined();
      expect(mockWidget.navDeactivate).not.toHaveBeenCalled();
    });
  });

  describe("editor focus check", () => {
    it("deactivates nav and returns undefined when editor not focused", () => {
      mockWidget.isEditorFocused.mockReturnValue(false);
      mockWidget.isNavActive.mockReturnValue(true);
      const handler = createNavInputHandler(ctx);
      const result = handler("down");
      expect(result).toBeUndefined();
      expect(mockWidget.navDeactivate).toHaveBeenCalled();
    });

    it("does nothing when editor not focused and nav inactive", () => {
      mockWidget.isEditorFocused.mockReturnValue(false);
      mockWidget.isNavActive.mockReturnValue(false);
      const handler = createNavInputHandler(ctx);
      const result = handler("down");
      expect(result).toBeUndefined();
      expect(mockWidget.navDeactivate).not.toHaveBeenCalled();
    });
  });

  describe("activation", () => {
    it("activates on down + empty editor + agents exist", () => {
      mockMatchesKey.mockImplementation((_d: string, key: KeyId) => key === "down");
      vi.mocked(ctx.ui.getEditorText).mockReturnValue("");
      const handler = createNavInputHandler(ctx);
      const result = handler("some_data");
      expect(result).toEqual({ consume: true });
      expect(mockWidget.navActivate).toHaveBeenCalled();
    });

    it("does not activate when editor has text", () => {
      mockMatchesKey.mockImplementation((_d: string, key: KeyId) => key === "down");
      vi.mocked(ctx.ui.getEditorText).mockReturnValue("hello");
      const handler = createNavInputHandler(ctx);
      const result = handler("some_data");
      expect(result).toBeUndefined();
      expect(mockWidget.navActivate).not.toHaveBeenCalled();
    });

    it("does not activate when no visible agents", () => {
      mockMatchesKey.mockImplementation((_d: string, key: KeyId) => key === "down");
      mockWidget.hasVisibleAgents.mockReturnValue(false);
      vi.mocked(ctx.ui.getEditorText).mockReturnValue("");
      const handler = createNavInputHandler(ctx);
      const result = handler("some_data");
      expect(result).toBeUndefined();
      expect(mockWidget.navActivate).not.toHaveBeenCalled();
    });

    it("does not activate on non-down key", () => {
      mockMatchesKey.mockReturnValue(false);
      mockWidget.hasVisibleAgents.mockReturnValue(true);
      const handler = createNavInputHandler(ctx);
      const result = handler("some_data");
      expect(result).toBeUndefined();
      expect(mockWidget.navActivate).not.toHaveBeenCalled();
    });
  });

  describe("navigation when active", () => {
    beforeEach(() => {
      mockWidget.isNavActive.mockReturnValue(true);
    });

    it("handles down arrow", () => {
      mockMatchesKey.mockImplementation((_d: string, key: KeyId) => key === "down");
      const handler = createNavInputHandler(ctx);
      const result = handler("some_data");
      expect(result).toEqual({ consume: true });
      expect(mockWidget.navDown).toHaveBeenCalled();
    });

    it("handles up arrow", () => {
      mockMatchesKey.mockImplementation((_d: string, key: KeyId) => key === "up");
      mockWidget.highlightedIndex.mockReturnValue(2);
      const handler = createNavInputHandler(ctx);
      const result = handler("some_data");
      expect(result).toEqual({ consume: true });
      expect(mockWidget.navUp).toHaveBeenCalled();
    });

    it("handles escape", () => {
      mockMatchesKey.mockImplementation((_d: string, key: KeyId) => key === "escape");
      const handler = createNavInputHandler(ctx);
      const result = handler("some_data");
      expect(result).toEqual({ consume: true });
      expect(mockWidget.navDeactivate).toHaveBeenCalled();
    });

    it("handles enter and calls navSelect", () => {
      mockMatchesKey.mockImplementation((_d: string, key: KeyId) => key === "enter");
      const handler = createNavInputHandler(ctx);
      const result = handler("some_data");
      expect(result).toEqual({ consume: true });
      expect(mockWidget.navSelect).toHaveBeenCalled();
    });

    it("opens the viewer with the saved compact-tool-call preferences", async () => {
      mockMatchesKey.mockImplementation((_d: string, key: KeyId) => key === "enter");
      mockWidget.navSelect.mockReturnValueOnce(
        makeAgentRecord({ execution: { session: asAgentSession({ messages: [], subscribe: () => () => {} }) } }),
      );
      mockStore.agent.compactToolCalls = true;
      mockStore.agent.ungroupedTools = ["my_tool"];
      const custom = vi.fn(
        async (factory: (tui: unknown, theme: unknown, kb: unknown, done: () => void) => unknown) => {
          factory({ terminal: { rows: 40, cols: 120 }, requestRender: vi.fn() }, {}, undefined, () => {});
        },
      );
      const viewerCtx = asExtensionContext({ ui: { ...ctx.ui, custom, notify: vi.fn() } });

      createNavInputHandler(viewerCtx)("some_data");
      await vi.runAllTimersAsync(); // openViewer awaits ctx.ui.custom

      expect(viewerOptions).toEqual([expect.objectContaining({ compactToolCalls: true, ungroupedTools: ["my_tool"] })]);
    });

    /** A run record: no session, and the kind tag the viewer needs to open it at all. */
    function workflowRun(status: AgentRecord["lifecycle"]["status"] = "running"): AgentRecord {
      return makeAgentRecord({
        lifecycle: { status, startedAt: 1000, started: true, ...(status === "running" ? {} : { completedAt: 2000 }) },
        execution: { settled: false, settlementCount: 0 },
        workflow: { name: "audit", prompt: "audit the diff", remoteId: "wf-remote-1", items: [] },
      });
    }

    it("opens a details view for a Workflow run instead of doing nothing", async () => {
      mockMatchesKey.mockImplementation((_d: string, key: KeyId) => key === "enter");
      mockWidget.navSelect.mockReturnValueOnce(workflowRun());
      const custom = vi.fn(async () => undefined);
      const runCtx = asExtensionContext({ ui: { ...ctx.ui, custom, notify: vi.fn() } });

      createNavInputHandler(runCtx)("some_data");
      await vi.runAllTimersAsync();

      expect(custom).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ overlay: true }));
    });

    it("opens a details view for a run that has already settled", async () => {
      mockMatchesKey.mockImplementation((_d: string, key: KeyId) => key === "enter");
      mockWidget.navSelect.mockReturnValueOnce(workflowRun("completed"));
      const custom = vi.fn(async () => undefined);
      const runCtx = asExtensionContext({ ui: { ...ctx.ui, custom, notify: vi.fn() } });

      createNavInputHandler(runCtx)("some_data");
      await vi.runAllTimersAsync();

      expect(custom).toHaveBeenCalled();
    });

    it("reports a record with neither a session nor a run, instead of swallowing the keypress", async () => {
      mockMatchesKey.mockImplementation((_d: string, key: KeyId) => key === "enter");
      mockWidget.navSelect.mockReturnValueOnce(makeAgentRecord({ execution: { settled: false, settlementCount: 0 } }));
      const notify = vi.fn();
      const emptyCtx = asExtensionContext({ ui: { ...ctx.ui, custom: vi.fn(async () => undefined), notify } });

      createNavInputHandler(emptyCtx)("some_data");
      await vi.runAllTimersAsync();

      expect(notify).toHaveBeenCalledWith(expect.stringContaining("11111111"), "error");
    });

    it("deactivates on non-navigation key", () => {
      mockMatchesKey.mockReturnValue(false);
      const handler = createNavInputHandler(ctx);
      const result = handler("a");
      expect(result).toBeUndefined();
      expect(mockWidget.navDeactivate).toHaveBeenCalled();
    });
  });

  describe("ctrl+o handler", () => {
    beforeEach(() => {
      mockWidget.isNavActive.mockReturnValue(false);
      mockWidget.isEditorFocused.mockReturnValue(true);
      mockKeybindingMatches.mockImplementation((_data: string, id: string) => id === "app.tools.expand");
    });

    it("resolves the key through pi's keybindings and syncs expanded state", () => {
      vi.mocked(ctx.ui.getToolsExpanded).mockReturnValue(true);
      const handler = createNavInputHandler(ctx);

      // Legacy format: ctrl+o as control character 0x0F
      handler("\u000f");
      vi.advanceTimersByTime(0);

      expect(mockKeybindingMatches).toHaveBeenCalledWith("\u000f", "app.tools.expand");
      expect(mockStore.notifyToolsExpanded).toHaveBeenCalledWith(true);
    });

    it("follows a remapped key: only what pi binds to app.tools.expand syncs", () => {
      mockKeybindingMatches.mockImplementation(
        (data: string, id: string) => id === "app.tools.expand" && data === "\x1be",
      );
      const handler = createNavInputHandler(ctx);

      handler("\u000f"); // the default key, no longer bound
      vi.advanceTimersByTime(0);
      expect(mockStore.notifyToolsExpanded).not.toHaveBeenCalled();

      handler("\x1be");
      vi.advanceTimersByTime(0);
      expect(mockStore.notifyToolsExpanded).toHaveBeenCalledTimes(1);
    });

    it("does not consume ctrl+o input", () => {
      const handler = createNavInputHandler(ctx);

      const result = handler("\u000f");
      expect(result).toBeUndefined();
    });

    it("ignores ctrl+o when viewer is open", () => {
      mockWidget.isViewerOpen.mockReturnValue(true);
      const handler = createNavInputHandler(ctx);

      handler("\u000f");
      expect(mockStore.notifyToolsExpanded).not.toHaveBeenCalled();
    });
  });
});
