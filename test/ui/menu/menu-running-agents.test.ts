/**
 * menu-running-agents.test.ts — Tests for showRunningAgentsMenu using SelectList.
 *
 * Uses ctx.ui.custom (not ctx.ui.select/runMenuLoop).
 * The running agents menu is a SelectList with dynamic agent entries.
 * Selecting an agent opens an actions submenu (also SelectList).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vite-plus/test";
import { mockModules, resetConfig } from "../../menu-mock-setup.js";
import { createMockCtx, type ComponentFactory } from "../../menu-test-helpers.js";
import { asAgentSession, selectListView } from "../../pi-boundaries.js";
import { expectNoTerminalControls } from "../../fixtures.js";
import { defaultTheme } from "../../mock-utils.js";
import type { AgentRecord, AgentDisplayInfo, AgentExecutionState, AgentLifecycle } from "../../../src/types.js";
import type { Component, Input, SelectItem, SelectListTheme } from "@earendil-works/pi-tui";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";

/** The mocked SelectList surface the tests drive: the items the menu built
 * plus the selection state the navigation tests step by hand. */
interface SelectListCapture {
  items: SelectItem[];
  maxVisible: number;
  selectedIndex: number;
  onSelect?: (item: SelectItem) => void;
  onCancel?: () => void;
}

// Capture SelectList constructor calls
let selectListCalls: SelectListCapture[] = [];

vi.mock("@earendil-works/pi-tui", async (importActual) => {
  // The real wrap, not a stand-in: these tests pin how the text a record ends with is laid out at the
  // width it is rendered at, so the wrapping itself must come from the library that does it in pi.
  const actual = await importActual<typeof import("@earendil-works/pi-tui")>();
  return {
    SettingsList: class MockSettingsList {
      constructor() {}
    },
    SelectList: class MockSelectList {
      items: SelectItem[];
      maxVisible: number;
      selectedIndex = 0;
      onSelect?: (item: SelectItem) => void;
      onCancel?: () => void;
      constructor(items: SelectItem[], maxVisible: number, _theme: SelectListTheme) {
        this.items = items;
        this.maxVisible = maxVisible;
        selectListCalls.push(this);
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
    matchesKey: vi.fn((data: string, key: string) => {
      const map: Record<string, string[]> = {
        up: ["\x1b[A", "k"],
        down: ["\x1b[B", "j"],
        pageUp: ["\x1b[5~"],
        pageDown: ["\x1b[6~"],
        home: ["\x1b[H"],
        escape: ["\x1b"],
        q: ["q"],
        s: ["s"],
      };
      return (map[key] ?? [key]).includes(data);
    }),
    truncateToWidth: vi.fn((s: string, w: number) => (s.length > w ? s.slice(0, w - 3) + "..." : s)),
    visibleWidth: vi.fn((s: string) => s.length),
    wrapTextWithAnsi: actual.wrapTextWithAnsi,
  };
});

vi.mock("../../../src/ui/conversation-viewer.js", () => ({
  ConversationViewer: class MockConversationViewer {
    constructor(...args: ViewerArgs) {
      viewerOptions.push(args[5]);
    }
    setModelDisplayStyle() {}
  },
}));

// Import AFTER mock setup
import { showRunningAgentsMenu, buildAgentActionsList } from "../../../src/ui/menu/menu-running-agents.js";

/** Options of the ConversationViewer this entry point builds. The viewer's own suite pins
 * how it renders them; here only the hand-off from the saved preferences matters. */
type ViewerArgs = ConstructorParameters<typeof import("../../../src/ui/conversation-viewer.js").ConversationViewer>;
const viewerOptions: ViewerArgs[5][] = [];

/** Nested-partial overrides the record factory merges over its base record. */
interface RecordOverrides {
  id?: string;
  display?: Partial<AgentDisplayInfo>;
  lifecycle?: Partial<AgentLifecycle>;
  execution?: Partial<AgentExecutionState>;
  result?: string;
  error?: string;
  workflow?: AgentRecord["workflow"];
}

/** A session handle the menu only checks for truthiness; the mocked
 * ConversationViewer would consume it for real. */
function makeMockSession(messages: { role: string; content: string }[]) {
  return asAgentSession({ messages, subscribe: vi.fn(() => () => {}) });
}

function makeRecord(overrides: RecordOverrides = {}): AgentRecord {
  const base: AgentRecord = {
    id: "test-id-123",
    display: { type: "general-purpose", description: "Test agent" },
    lifecycle: { status: "completed", startedAt: Date.now() - 50000, completedAt: Date.now() - 10000, started: true },
    execution: { settled: false, settlementCount: 0 },
    result: "some result",
    error: "",
    stats: {
      lifetimeUsage: { input: 12000, output: 8000, cacheWrite: 3000, cost: 0.024 },
      toolUses: 10,
      turnCount: 15,
      compactionCount: 0,
    },
  };
  return {
    ...base,
    ...overrides,
    display: { ...base.display, ...overrides.display },
    lifecycle: { ...base.lifecycle, ...overrides.lifecycle },
    execution: { ...base.execution, ...overrides.execution },
  };
}
/** The factory's unknown return narrowed at the render boundary: the real
 * showTextViewer builds a plain Component the tests render and feed keys to. */
function asComponent(component: unknown): Component {
  return component as Component;
}

/** The steer branch hands the delegator a pi-tui Input; assert it at the
 * setActive boundary, where Component is the wider declared type. */
function asInput(component: Component): Input {
  return component as Input;
}

afterEach(() => resetConfig());

describe("showRunningAgentsMenu", () => {
  beforeEach(() => {
    selectListCalls = [];
    vi.clearAllMocks();
    mockModules.mockManager.listAgents.mockReset().mockReturnValue([]);
  });

  it("uses ctx.ui.custom (not ctx.ui.select/runMenuLoop)", async () => {
    mockModules.mockManager.listAgents.mockReturnValue([makeRecord()]);
    const ctx = createMockCtx();
    await showRunningAgentsMenu(ctx);
    expect(ctx.ui.custom).toHaveBeenCalled();
    expect(ctx.ui.select).not.toHaveBeenCalled();
  });

  it("shows notification when no agents exist", async () => {
    mockModules.mockManager.listAgents.mockReturnValue([]);
    const ctx = createMockCtx();
    await showRunningAgentsMenu(ctx);
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("No agents have been spawned this session"),
      "info",
    );
    expect(ctx.ui.custom).not.toHaveBeenCalled();
  });

  it("creates a SelectList with agent entries", async () => {
    mockModules.mockManager.listAgents.mockReturnValue([
      makeRecord({ id: "agent-1", display: { type: "general-purpose", description: "First" } }),
      makeRecord({ id: "agent-2", display: { type: "Explore", description: "Second" } }),
    ]);
    const ctx = createMockCtx();
    await showRunningAgentsMenu(ctx);
    expect(selectListCalls.length).toBe(1);
    // Bulk rows (separator, Clear all / Clear done) follow the agent entries
    const agentItems = selectListCalls[0].items.filter((i) => i.value.startsWith("agent-"));
    expect(agentItems.map((i) => i.value)).toEqual(["agent-1", "agent-2"]);
  });

  it("includes agent type in label", async () => {
    mockModules.mockManager.listAgents.mockReturnValue([
      makeRecord({ id: "agent-1", display: { type: "general-purpose", description: "Test" } }),
    ]);
    const ctx = createMockCtx();
    await showRunningAgentsMenu(ctx);
    expect(selectListCalls[0].items[0].label).toContain("general-purpose");
  });
});

describe("buildAgentActionsList — actions submenu", () => {
  beforeEach(() => {
    selectListCalls = [];
    vi.clearAllMocks();
  });

  it("shows View result action for completed agent with result", () => {
    const list = buildAgentActionsList(
      createMockCtx(),
      makeRecord(),
      defaultTheme,
      () => {},
      () => {},
      () => {},
    );
    const values = selectListView(list).items.map((i) => i.value);
    expect(values).toContain("view-result");
  });

  it("shows View error action for agent with error", () => {
    const record = makeRecord({
      lifecycle: { status: "error", startedAt: Date.now() - 30000 },
      result: "",
      error: "something went wrong",
    });
    const list = buildAgentActionsList(
      createMockCtx(),
      record,
      defaultTheme,
      () => {},
      () => {},
      () => {},
    );
    const values = selectListView(list).items.map((i) => i.value);
    expect(values).toContain("view-error");
  });

  it("shows View snapshot action for running agent with session", () => {
    const record = makeRecord({
      lifecycle: { status: "running", startedAt: Date.now() - 20000 },
      execution: { session: makeMockSession([{ role: "user", content: "hi" }]) },
      result: "",
    });
    const list = buildAgentActionsList(
      createMockCtx(),
      record,
      defaultTheme,
      () => {},
      () => {},
      () => {},
    );
    const values = selectListView(list).items.map((i) => i.value);
    expect(values).toContain("view-snapshot");
  });

  it("shows Steer and Stop actions for running agent", () => {
    const record = makeRecord({
      lifecycle: { status: "running", startedAt: Date.now() - 20000 },
      execution: { session: makeMockSession([]) },
      result: "",
    });
    const list = buildAgentActionsList(
      createMockCtx(),
      record,
      defaultTheme,
      () => {},
      () => {},
      () => {},
    );
    const values = selectListView(list).items.map((i) => i.value);
    expect(values).toContain("steer");
    expect(values).toContain("stop");
  });

  it("does not show Steer/Stop for completed agent", () => {
    const list = buildAgentActionsList(
      createMockCtx(),
      makeRecord(),
      defaultTheme,
      () => {},
      () => {},
      () => {},
    );
    const values = selectListView(list).items.map((i) => i.value);
    expect(values).not.toContain("steer");
    expect(values).not.toContain("stop");
  });
});

describe("buildAgentActionsList — a workflow run", () => {
  /** A live remote run whose note says its state is unknown: no session, and still the caller's to stop. */
  function remoteRun(): AgentRecord {
    return makeRecord({
      display: { type: "audit", description: "audit the diff" },
      lifecycle: { status: "running", startedAt: Date.now() - 20000, started: true },
      execution: {},
      result: "",
      error: "",
      workflow: {
        name: "audit",
        remoteId: "wf-1",
        progress: [],
        note: "Workflow run test-id-1 is still running remotely. Its state is unknown after 5 observations.",
      },
    });
  }

  beforeEach(() => {
    selectListCalls = [];
    vi.clearAllMocks();
  });

  it("offers its details and Stop: no Steer and no conversation viewer for a run with no session", () => {
    const list = buildAgentActionsList(
      createMockCtx(),
      remoteRun(),
      defaultTheme,
      () => {},
      () => {},
      () => {},
    );

    expect(selectListView(list).items.map((item) => item.value)).toEqual(["view-details", "stop"]);
  });

  it("offers its details and Clear once it has settled", () => {
    const settled = {
      ...remoteRun(),
      lifecycle: { ...remoteRun().lifecycle, status: "completed" as const, completedAt: Date.now() },
    };
    const list = buildAgentActionsList(
      createMockCtx(),
      settled,
      defaultTheme,
      () => {},
      () => {},
      () => {},
    );

    expect(selectListView(list).items.map((item) => item.value)).toEqual(["view-details", "clear"]);
  });

  it("opens the run's details, for a settled run as for a live one", async () => {
    let opened = 0;
    const ctx = createMockCtx([], [], [], {
      ui: {
        custom: vi.fn(async () => {
          opened += 1;
          return undefined;
        }),
      },
    });

    const list = buildAgentActionsList(
      ctx,
      remoteRun(),
      defaultTheme,
      () => {},
      () => {},
      () => {},
    );
    await list.onSelect!({ value: "view-details", label: "View details" });

    const settled = { ...remoteRun(), lifecycle: { ...remoteRun().lifecycle, status: "completed" as const } };
    const settledList = buildAgentActionsList(
      ctx,
      settled,
      defaultTheme,
      () => {},
      () => {},
      () => {},
    );
    await settledList.onSelect!({ value: "view-details", label: "View details" });

    expect(opened).toBe(2);
  });

  it("requests the stop, and reports the request rather than an outcome", async () => {
    const notify = vi.fn<ExtensionUIContext["notify"]>();
    const ctx = createMockCtx([], [], [], { ui: { notify } });
    const onClose = vi.fn();
    mockModules.mockManager.abort.mockReset();

    const list = buildAgentActionsList(
      ctx,
      remoteRun(),
      defaultTheme,
      () => {},
      () => {},
      onClose,
    );
    await list.onSelect!({ value: "stop", label: "Stop" });

    expect(mockModules.mockManager.abort).toHaveBeenCalledWith("test-id-123", "user");
    expect(notify).toHaveBeenCalledWith(expect.stringContaining("Stop requested"), "info");
    expect(notify.mock.calls[0]![0], "the endpoint's answer decides, not this menu").not.toMatch(/\bstopp?ed\b/i);
    expect(onClose).toHaveBeenCalled();
  });
});

describe("showTextViewer (via buildAgentActionsList)", () => {
  beforeEach(() => {
    selectListCalls = [];
    vi.clearAllMocks();
  });

  it("opens text viewer when selecting view-result", async () => {
    let capturedFactory: ComponentFactory | null = null;
    const record = makeRecord({ result: "hello world\nline 2" });
    const ctx = createMockCtx([], [], [], {
      ui: {
        custom: vi.fn(async (factory) => {
          capturedFactory = factory;
          return undefined;
        }),
      },
    });

    const list = buildAgentActionsList(
      ctx,
      record,
      defaultTheme,
      () => {},
      () => {},
      () => {},
    );
    await list.onSelect!({ value: "view-result", label: "View result" });

    expect(capturedFactory).toBeDefined();
  });

  it("opens text viewer when selecting view-error", async () => {
    let capturedFactory: ComponentFactory | null = null;
    const record = makeRecord({
      lifecycle: { status: "error", startedAt: Date.now() - 30000 },
      result: "",
      error: "something went wrong",
    });
    const ctx = createMockCtx([], [], [], {
      ui: {
        custom: vi.fn(async (factory) => {
          capturedFactory = factory;
          return undefined;
        }),
      },
    });

    const list = buildAgentActionsList(
      ctx,
      record,
      defaultTheme,
      () => {},
      () => {},
      () => {},
    );
    await list.onSelect!({ value: "view-error", label: "View error" });

    expect(capturedFactory).toBeDefined();
  });

  it("opens ConversationViewer when selecting view-snapshot", async () => {
    let capturedFactory: ComponentFactory | null = null;
    const record = makeRecord({
      lifecycle: { status: "running", startedAt: Date.now() - 20000 },
      execution: { session: makeMockSession([{ role: "user", content: "hi" }]) },
      result: "",
    });
    const ctx = createMockCtx([], [], [], {
      ui: {
        custom: vi.fn(async (factory) => {
          capturedFactory = factory;
          return undefined;
        }),
      },
    });

    const list = buildAgentActionsList(
      ctx,
      record,
      defaultTheme,
      () => {},
      () => {},
      () => {},
    );
    await list.onSelect!({ value: "view-snapshot", label: "View snapshot" });

    expect(capturedFactory).toBeDefined();
  });
});

describe("showTextViewer — component behavior", () => {
  beforeEach(() => {
    selectListCalls = [];
    vi.clearAllMocks();
  });

  async function getComponent(record: AgentRecord, kind: "result" | "error", _text: string, rows = 28) {
    let factory: ComponentFactory | null = null;
    const ctx = createMockCtx([], [], [], {
      ui: {
        custom: vi.fn(async (f) => {
          factory = f;
          return undefined;
        }),
      },
    });
    const list = buildAgentActionsList(
      ctx,
      record,
      defaultTheme,
      () => {},
      () => {},
      () => {},
    );
    await list.onSelect!({
      value: kind === "result" ? "view-result" : "view-error",
      label: kind === "result" ? "View result" : "View error",
    });
    // Invoke the factory to get the component
    const doneFn = vi.fn();
    const component = asComponent(
      // 28 rows leaves this viewer 23 content rows, so the fixtures below have something to scroll.
      factory!({ terminal: { rows } }, { fg: (_c: string, t: string) => t, bold: (t: string) => t }, null, doneFn),
    );
    return { component, done: doneFn };
  }

  /** One frame row's own text: its border and the padding round it removed. */
  function rowText(line: string): string {
    return line
      .replace(/^\u2502 /, "")
      .replace(/ \u2502$/, "")
      .trimEnd();
  }

  /** The text this viewer shows: its content window, with the frame above it, its separator, its footer
   * and the blank viewport rows below the text removed. */
  function shownRows(frame: readonly string[]): string[] {
    return frame
      .slice(3, -2)
      .map(rowText)
      .filter((line) => line !== "");
  }

  /** The viewer's own footer row, with the frame's borders removed. */
  function footerRow(frame: readonly string[]): string {
    return rowText(frame.at(-2)!);
  }

  it("paints no terminal control from the text it shows", async () => {
    // One carrier per class the sanitizer claims to close: a DEC private mode
    // (alternate screen), a BEL-terminated string sequence, DEL, the 8-bit CSI
    // encoding, and a bidi override that could reorder the whole row.
    const hostile = "before\u001b[?1049hmiddle\u0007after\u007fdel\u009b31mred\u202eoverride";
    const record = makeRecord({ error: hostile });
    const { component } = await getComponent(record, "error", hostile);
    const frame = component.render(80);

    expectNoTerminalControls(frame);
    const painted = frame.join("\n");
    expect(painted).toContain("before");
    expect(painted).toContain("middle");
    expect(painted).toContain("after");
    expect(painted).toContain("del");
    expect(painted).toContain("red");
    expect(painted).toContain("override");
  });

  it("renders border frame with title", async () => {
    const record = makeRecord({ result: "hello world\nline 2" });
    const { component } = await getComponent(record, "result", "hello world\nline 2");
    const lines = component.render(80);

    expect(lines[0].startsWith("\u256d")).toBe(true); // ╭ top-left corner
    const bottom = lines[lines.length - 1];
    expect(bottom.startsWith("\u2570")).toBe(true); // ╰ bottom-left corner
    expect(bottom.endsWith("\u256f")).toBe(true); // ╯ bottom-right corner
    expect(lines[1]).toContain("general-purpose"); // title contains agent type
    expect(lines[1]).toContain("test-id"); // title contains short id
  });

  it("renders content lines", async () => {
    const record = makeRecord({ result: "line one\nline two\nline three" });
    const { component } = await getComponent(record, "result", "line one\nline two\nline three");
    const lines = component.render(80);
    const text = lines.join("\n");

    expect(text).toContain("line one");
    expect(text).toContain("line two");
    expect(text).toContain("line three");
  });

  it("wraps a long line at the width it renders at, instead of cutting it", async () => {
    const long = "alpha beta gamma delta epsilon zeta eta theta";
    const record = makeRecord({ result: long });
    const { component } = await getComponent(record, "result", long);

    // 40 columns of frame leaves 36 for the text, so the line breaks before `eta`.
    expect(shownRows(component.render(40))).toEqual(["alpha beta gamma delta epsilon zeta", "eta theta"]);
  });

  it("scrolls the wrapped rows a long line becomes, not the source lines it came from", async () => {
    // 20 source lines fit the viewport whole, so only the rows they wrap into can make this view scroll.
    const wide = [...Array.from({ length: 20 }, () => "a".repeat(200)), "last"];
    const record = makeRecord({ result: wide.join("\n") });
    const { component } = await getComponent(record, "result", "");

    expect(shownRows(component.render(40)).at(-1), "the view opens at the end of the text").toBe("last");

    component.handleInput!("\x1b[A"); // up

    expect(shownRows(component.render(40)).at(-1), "one row up uncovers the wrapped row above it").not.toBe("last");
  });

  it("re-wraps its rows and its row count when the frame width changes", async () => {
    const long = "alpha beta gamma delta epsilon zeta eta theta";
    const record = makeRecord({ result: long });
    const { component } = await getComponent(record, "result", long);

    // 40 columns of frame leaves 36 for the text, so the line breaks and the footer counts two rows.
    expect(footerRow(component.render(40))).toMatch(/\b2 lines\b/);

    const wide = component.render(80);

    expect(shownRows(wide), "the same text whole where the wider frame fits it").toEqual([long]);
    expect(footerRow(wide), "and counted as the one row it is").toMatch(/\b1 lines\b/);
  });

  it("renders error viewer with Error suffix", async () => {
    const record = makeRecord({
      lifecycle: { status: "error", startedAt: Date.now() - 30000 },
      result: "",
      error: "something went wrong",
    });
    const { component } = await getComponent(record, "error", "something went wrong");
    const lines = component.render(80);
    const text = lines.join("\n");

    expect(text).toContain("Error");
    expect(text).toContain("something went wrong");
  });

  it("closes on q key", async () => {
    const record = makeRecord({ result: "test" });
    const { component, done } = await getComponent(record, "result", "test");

    component.handleInput!("q");
    expect(done).toHaveBeenCalledTimes(1);
  });

  it("closes on Escape", async () => {
    const record = makeRecord({ result: "test" });
    const { component, done } = await getComponent(record, "result", "test");

    component.handleInput!("\x1b");
    expect(done).toHaveBeenCalledTimes(1);
  });

  it("scrolls through content with up/down", async () => {
    const longText = Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n");
    const record = makeRecord({ result: longText });
    const { component } = await getComponent(record, "result", longText);

    // Initial render auto-scrolls to the bottom of the content
    const initial = component.render(80).join("\n");
    expect(initial).toContain("line 49");

    // Up scrolls the visible window toward the top
    component.handleInput!("\x1b[A"); // up
    component.handleInput!("\x1b[A"); // up again
    const scrolledUp = component.render(80).join("\n");
    expect(scrolledUp).toContain("line 25");
    expect(scrolledUp).not.toContain("line 49");

    // Down scrolls back toward the bottom
    component.handleInput!("\x1b[B"); // down
    const scrolledDown = component.render(80).join("\n");
    expect(scrolledDown).toContain("line 48");
    expect(scrolledDown).not.toContain("line 25");
  });

  it("jumps to top on g", async () => {
    const longText = Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n");
    const record = makeRecord({ result: longText });
    const { component } = await getComponent(record, "result", longText);

    component.render(80); // auto-scrolls to bottom
    component.handleInput!("G"); // jump to bottom
    // Last content line stays visible after G
    expect(component.render(80).join("\n")).toContain("line 49");

    component.handleInput!("g"); // jump to top
    const text = component.render(80).join("\n");
    expect(text).toContain("line 0");
    expect(text).not.toContain("line 49");
  });

  it("handles single-line text gracefully", async () => {
    const record = makeRecord({ result: "single line" });
    const { component } = await getComponent(record, "result", "single line");
    const lines = component.render(80);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join("\n")).toContain("single line");
  });

  // This viewer counts its own chrome, and pi composites a frame taller than the terminal past its last
  // line, which is where this viewer's footer and bottom border would go.
  it("keeps its frame and its footer inside the terminal it is painted on", async () => {
    const longText = Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n");
    const record = makeRecord({ result: longText });
    const frameAt = async (rows: number) => (await getComponent(record, "result", longText, rows)).component.render(80);

    expect((await frameAt(28)).length).toBe(28);

    const short = await frameAt(6); // one content row of its own, so the chrome is what fills the screen
    expect(short.length).toBe(6);
    expect(footerRow(short)).toContain("q/Esc close");

    expect((await frameAt(5)).length, "5 rows is the chrome itself").toBe(5);
  });
});

describe("buildAgentActionsList — stop/steer callback routing", () => {
  beforeEach(() => {
    selectListCalls = [];
    vi.clearAllMocks();
  });

  it("calls manager.abort on stop selection", async () => {
    const record = makeRecord({
      lifecycle: { status: "running", startedAt: Date.now() - 20000 },
      execution: { session: makeMockSession([]) },
      result: "",
    });
    const ctx = createMockCtx();
    const onClose = vi.fn();
    mockModules.mockManager.abort.mockReset();

    const list = buildAgentActionsList(
      ctx,
      record,
      defaultTheme,
      () => {},
      () => {},
      onClose,
    );
    await list.onSelect!({ value: "stop", label: "Stop" });

    expect(mockModules.mockManager.abort).toHaveBeenCalledWith("test-id-123", "user");
    expect(onClose).toHaveBeenCalled();
  });

  it("opens steer input on steer selection", async () => {
    const record = makeRecord({
      lifecycle: { status: "running", startedAt: Date.now() - 20000 },
      execution: { session: makeMockSession([]) },
      result: "",
    });
    const ctx = createMockCtx();
    let capturedInput: Input | null = null;
    const setActive = vi.fn((c: Component) => {
      capturedInput = asInput(c);
    });

    const list = buildAgentActionsList(
      ctx,
      record,
      defaultTheme,
      () => {},
      setActive,
      () => {},
    );
    await list.onSelect!({ value: "steer", label: "Steer" });

    expect(setActive).toHaveBeenCalled();
    expect(capturedInput).toBeTruthy();
    expect(capturedInput!.onSubmit).toBeDefined();
    expect(capturedInput!.onEscape).toBeDefined();
  });

  it("routes steer message to manager.steer on submit", async () => {
    const record = makeRecord({
      lifecycle: { status: "running", startedAt: Date.now() - 20000 },
      execution: { session: makeMockSession([]) },
      result: "",
    });
    const ctx = createMockCtx();
    let capturedInput: Input | null = null;
    const setActive = vi.fn((c: Component) => {
      capturedInput = asInput(c);
    });
    mockModules.mockManager.steer.mockResolvedValue(true);

    const list = buildAgentActionsList(
      ctx,
      record,
      defaultTheme,
      () => {},
      setActive,
      () => {},
    );
    await list.onSelect!({ value: "steer", label: "Steer" });

    // Submit a steer message
    await capturedInput!.onSubmit!("please do this");

    expect(mockModules.mockManager.steer).toHaveBeenCalledWith("test-id-123", "please do this");
    // After submit, should switch back to the list
    expect(setActive).toHaveBeenCalledTimes(2); // steer input + back to list
  });

  it("cancels steer on escape", async () => {
    const record = makeRecord({
      lifecycle: { status: "running", startedAt: Date.now() - 20000 },
      execution: { session: makeMockSession([]) },
      result: "",
    });
    const ctx = createMockCtx();
    let capturedInput: Input | null = null;
    const setActive = vi.fn((c: Component) => {
      capturedInput = asInput(c);
    });

    const list = buildAgentActionsList(
      ctx,
      record,
      defaultTheme,
      () => {},
      setActive,
      () => {},
    );
    await list.onSelect!({ value: "steer", label: "Steer" });

    // Cancel steer
    capturedInput!.onEscape!();

    // setActive should have been called twice: once with Input, once with list
    expect(setActive).toHaveBeenCalledTimes(2);
  });
});

describe("buildAgentActionsList — completed agent with session", () => {
  beforeEach(() => {
    selectListCalls = [];
    vi.clearAllMocks();
    viewerOptions.length = 0;
  });

  it("shows View conversation action for completed agent with session", () => {
    const record = makeRecord({
      lifecycle: { status: "completed", startedAt: Date.now() - 50000, completedAt: Date.now() - 10000 },
      execution: { session: makeMockSession([{ role: "user", content: "hi" }]) },
      result: "done",
    });
    const list = buildAgentActionsList(
      createMockCtx(),
      record,
      defaultTheme,
      () => {},
      () => {},
      () => {},
    );
    const values = selectListView(list).items.map((i) => i.value);
    expect(values).toContain("view-conversation");
  });

  it("shows View conversation for completed agent without result", () => {
    const record = makeRecord({
      lifecycle: { status: "completed", startedAt: Date.now() - 50000, completedAt: Date.now() - 10000 },
      execution: { session: makeMockSession([{ role: "user", content: "hi" }]) },
      result: "",
    });
    const list = buildAgentActionsList(
      createMockCtx(),
      record,
      defaultTheme,
      () => {},
      () => {},
      () => {},
    );
    const values = selectListView(list).items.map((i) => i.value);
    expect(values).toContain("view-conversation");
  });

  it("does not show View conversation for completed agent without session", () => {
    const record = makeRecord({
      lifecycle: { status: "completed", startedAt: Date.now() - 50000, completedAt: Date.now() - 10000 },
      execution: {},
      result: "done",
    });
    const list = buildAgentActionsList(
      createMockCtx(),
      record,
      defaultTheme,
      () => {},
      () => {},
      () => {},
    );
    const values = selectListView(list).items.map((i) => i.value);
    expect(values).not.toContain("view-conversation");
  });

  it("does not show View conversation for running agent (still View snapshot)", () => {
    const record = makeRecord({
      lifecycle: { status: "running", startedAt: Date.now() - 20000 },
      execution: { session: makeMockSession([{ role: "user", content: "hi" }]) },
      result: "",
    });
    const list = buildAgentActionsList(
      createMockCtx(),
      record,
      defaultTheme,
      () => {},
      () => {},
      () => {},
    );
    const values = selectListView(list).items.map((i) => i.value);
    expect(values).not.toContain("view-conversation");
    expect(values).toContain("view-snapshot");
  });

  it("opens ConversationViewer when selecting view-conversation", async () => {
    let capturedFactory: ComponentFactory | null = null;
    const record = makeRecord({
      lifecycle: { status: "completed", startedAt: Date.now() - 50000, completedAt: Date.now() - 10000 },
      execution: { session: makeMockSession([{ role: "user", content: "hi" }]) },
      result: "done",
    });
    const ctx = createMockCtx([], [], [], {
      ui: {
        custom: vi.fn(async (factory) => {
          capturedFactory = factory;
          return undefined;
        }),
      },
    });

    const list = buildAgentActionsList(
      ctx,
      record,
      defaultTheme,
      () => {},
      () => {},
      () => {},
    );
    await list.onSelect!({ value: "view-conversation", label: "View conversation" });

    expect(capturedFactory).toBeDefined();
    // The details open over the menu, at the width record-details asks pi for.
    expect(ctx.ui.custom).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ overlay: true }));
  });

  it("reports a record whose session is gone by the time the row is chosen", async () => {
    const notify = vi.fn<ExtensionUIContext["notify"]>();
    const custom = vi.fn(async () => undefined);
    const ctx = createMockCtx([], [], [], { ui: { notify, custom } });
    const record = makeRecord({
      lifecycle: { status: "completed", startedAt: Date.now() - 50000, completedAt: Date.now() - 10000 },
      execution: { session: makeMockSession([{ role: "user", content: "hi" }]) },
      result: "done",
    });
    // The items were built while the record had a session; Clear/dispose released it before the choice,
    // and pi never awaits a selection callback, so a rejection here would end the process.
    const list = buildAgentActionsList(
      ctx,
      record,
      defaultTheme,
      () => {},
      () => {},
      () => {},
    );
    record.execution.session = undefined;

    await list.onSelect!({ value: "view-conversation", label: "View conversation" });

    expect(notify).toHaveBeenCalledWith(expect.stringContaining("nothing to show"), "error");
    expect(custom).not.toHaveBeenCalled();
  });

  it("hands the saved viewer presentation to the ConversationViewer", async () => {
    mockModules.mockConfig.agent.compactToolCalls = true;
    mockModules.mockConfig.agent.ungroupedTools = ["my_tool"];
    let capturedFactory: ComponentFactory | null = null;
    const record = makeRecord({
      lifecycle: { status: "completed", startedAt: Date.now() - 50000, completedAt: Date.now() - 10000 },
      execution: { session: makeMockSession([{ role: "user", content: "hi" }]) },
      result: "done",
    });
    const ctx = createMockCtx([], [], [], {
      ui: {
        custom: vi.fn(async (factory) => {
          capturedFactory = factory;
          return undefined;
        }),
      },
    });

    const list = buildAgentActionsList(
      ctx,
      record,
      defaultTheme,
      () => {},
      () => {},
      () => {},
    );
    await list.onSelect!({ value: "view-conversation", label: "View conversation" });
    capturedFactory!({ terminal: { rows: 40 } }, defaultTheme, undefined, () => {});

    expect(viewerOptions).toEqual([expect.objectContaining({ compactToolCalls: true, ungroupedTools: ["my_tool"] })]);
  });

  it("shows both View conversation and View result for completed agent with session and result", () => {
    const record = makeRecord({
      lifecycle: { status: "completed", startedAt: Date.now() - 50000, completedAt: Date.now() - 10000 },
      execution: { session: makeMockSession([{ role: "user", content: "hi" }]) },
      result: "done",
    });
    const list = buildAgentActionsList(
      createMockCtx(),
      record,
      defaultTheme,
      () => {},
      () => {},
      () => {},
    );
    const values = selectListView(list).items.map((i) => i.value);
    expect(values).toContain("view-conversation");
    expect(values).toContain("view-result");
  });
});

describe("showRunningAgentsMenu — duration display", () => {
  const NOW = new Date("2025-01-01T00:00:00.000Z").getTime();

  beforeEach(() => {
    selectListCalls = [];
    vi.clearAllMocks();
    mockModules.mockManager.listAgents.mockReset();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Open the menu and return the agent-row labels (bulk rows excluded). */
  async function openAgentLabels(records: AgentRecord[]): Promise<string[]> {
    mockModules.mockManager.listAgents.mockReturnValue(records);
    const ctx = createMockCtx();
    await showRunningAgentsMenu(ctx);
    return selectListCalls[0].items.filter((i) => !i.value.startsWith("__")).map((i) => i.label);
  }

  function runningRecord(startedAgoMs: number, description = "my task"): AgentRecord {
    return makeRecord({
      id: "agent-1",
      display: { type: "general-purpose", description },
      lifecycle: { status: "running", startedAt: NOW - startedAgoMs },
      result: "",
    });
  }

  it("shows a formatted run duration on running rows with no ago suffix", async () => {
    const labels = await openAgentLabels([runningRecord(337_000)]);
    expect(labels).toHaveLength(1);
    expect(labels[0]).toContain("5m 37s");
    expect(labels[0]).not.toContain("337s");
    expect(labels[0]).not.toContain("ago");
  });

  it("shows a frozen run duration plus ago at the end of finished rows", async () => {
    const record = makeRecord({
      id: "agent-1",
      display: { type: "general-purpose", description: "my task" },
      lifecycle: { status: "completed", startedAt: NOW - 400_000, completedAt: NOW - 120_000 },
    });
    const labels = await openAgentLabels([record]);
    expect(labels[0]).toContain("4m 40s");
    expect(labels[0]).not.toContain("6m 40s");
    expect(labels[0].endsWith("\u2014 my task 2m ago")).toBe(true);
  });

  it("shows queued duration on the same path with no ago suffix", async () => {
    const record = makeRecord({
      id: "agent-1",
      display: { type: "general-purpose", description: "queued task" },
      lifecycle: { status: "queued", startedAt: NOW - 500 },
      result: "",
    });
    const labels = await openAgentLabels([record]);
    expect(labels).toHaveLength(1);
    expect(labels[0]).toContain("<1s");
    expect(labels[0]).not.toContain("ago");
  });

  it("falls back to now for duration and ago when completedAt is missing", async () => {
    const record = makeRecord({
      id: "agent-1",
      display: { type: "general-purpose", description: "my task" },
      lifecycle: { status: "completed", startedAt: NOW - 65_000, completedAt: NOW - 10_000 },
      result: "done",
    });
    delete record.lifecycle.completedAt;
    const labels = await openAgentLabels([record]);
    expect(labels[0]).toContain("1m 5s");
    expect(labels[0].endsWith("<1s ago")).toBe(true);
  });

  it("formats long runs with hours", async () => {
    const labels = await openAgentLabels([runningRecord(3_661_000)]);
    expect(labels[0]).toContain("1h 1m 1s");
    expect(labels[0]).not.toContain("ago");
  });

  it.each(["completed", "error", "stopped", "aborted", "turn_limited"] as const)(
    "appends ago for %s rows",
    async (status) => {
      const record = makeRecord({
        id: "agent-1",
        display: { type: "general-purpose", description: "my task" },
        lifecycle: { status, startedAt: NOW - 200_000, completedAt: NOW - 60_000 },
        result: "",
      });
      const labels = await openAgentLabels([record]);
      expect(labels[0]).toContain("2m 20s");
      expect(labels[0].endsWith("1m ago")).toBe(true);
    },
  );

  it("ends finished rows without a headline in the ago stamp", async () => {
    const record = makeRecord({
      id: "agent-1",
      display: { type: "general-purpose", description: "" },
      lifecycle: { status: "error", startedAt: NOW - 200_000, completedAt: NOW - 60_000 },
      result: "",
      error: "boom",
    });
    const labels = await openAgentLabels([record]);
    expect(labels[0]).toContain("2m 20s");
    expect(labels[0].endsWith("1m ago")).toBe(true);
    expect(labels[0]).not.toContain("\u2014");
  });
});

describe("clear actions for finished agents", () => {
  beforeEach(() => {
    selectListCalls = [];
    vi.clearAllMocks();
    mockModules.mockManager.listAgents.mockReset().mockReturnValue([]);
    mockModules.mockManager.clear.mockReset();
    mockModules.mockManager.abort.mockReset();
  });

  it("shows a Clear action for finished records", () => {
    const list = buildAgentActionsList(
      createMockCtx(),
      makeRecord(),
      defaultTheme,
      () => {},
      () => {},
      () => {},
    );
    const values = selectListView(list).items.map((i) => i.value);
    expect(values).toContain("clear");
  });

  it("does not show a Clear action for running or queued records", () => {
    for (const status of ["running", "queued"] as const) {
      const list = buildAgentActionsList(
        createMockCtx(),
        makeRecord({
          lifecycle: { status, startedAt: Date.now() - 20000 },
          execution: { session: makeMockSession([]) },
          result: "",
        }),
        defaultTheme,
        () => {},
        () => {},
        () => {},
      );
      const values = selectListView(list).items.map((i) => i.value);
      expect(values).not.toContain("clear");
      expect(values).toContain("stop");
    }
  });

  it("clears the record through the manager when Clear is selected", async () => {
    const ctx = createMockCtx();
    const onClose = vi.fn();
    const list = buildAgentActionsList(
      ctx,
      makeRecord(),
      defaultTheme,
      () => {},
      () => {},
      onClose,
    );
    await list.onSelect!({ value: "clear", label: "Clear" });
    expect(mockModules.mockManager.clear).toHaveBeenCalledWith("test-id-123");
    expect(onClose).toHaveBeenCalled();
  });

  it("shows a Clear all row when finished records exist", async () => {
    mockModules.mockManager.listAgents.mockReturnValue([
      makeRecord({ id: "agent-1" }),
      makeRecord({ id: "agent-2", lifecycle: { status: "running", startedAt: Date.now() - 20000 }, result: "" }),
    ]);
    const ctx = createMockCtx();
    await showRunningAgentsMenu(ctx);
    const labels = selectListCalls[0].items.map((i) => i.label);
    expect(labels).toContain("Clear all");
  });

  it("hides both bulk clear rows when only active records exist", async () => {
    mockModules.mockManager.listAgents.mockReturnValue([
      makeRecord({ id: "agent-1", lifecycle: { status: "running", startedAt: Date.now() - 20000 }, result: "" }),
      makeRecord({ id: "agent-2", lifecycle: { status: "queued", startedAt: Date.now() - 20000 }, result: "" }),
    ]);
    const ctx = createMockCtx();
    await showRunningAgentsMenu(ctx);
    const labels = selectListCalls[0].items.map((i) => i.label);
    expect(labels).not.toContain("Clear all");
    expect(labels).not.toContain("Clear done");
  });

  it("Clear all removes every terminal record and leaves active ones", async () => {
    mockModules.mockManager.listAgents.mockReturnValue([
      makeRecord({ id: "agent-1" }), // completed
      makeRecord({ id: "agent-2", lifecycle: { status: "stopped", startedAt: Date.now() - 20000 }, result: "" }),
      makeRecord({ id: "agent-3", lifecycle: { status: "error", startedAt: Date.now() - 20000 }, result: "" }),
      makeRecord({ id: "agent-4", lifecycle: { status: "turn_limited", startedAt: Date.now() - 20000 }, result: "" }),
      makeRecord({ id: "agent-5", lifecycle: { status: "aborted", startedAt: Date.now() - 20000 }, result: "" }),
      makeRecord({ id: "agent-6", lifecycle: { status: "running", startedAt: Date.now() - 20000 }, result: "" }),
    ]);
    const ctx = createMockCtx();
    await showRunningAgentsMenu(ctx);

    const row = selectListCalls[0].items.find((i) => i.label === "Clear all")!;
    expect(row).toBeDefined();

    const list = selectListCalls[0];
    await list.onSelect!(row);
    for (const id of ["agent-1", "agent-2", "agent-3", "agent-4", "agent-5"]) {
      expect(mockModules.mockManager.clear).toHaveBeenCalledWith(id);
    }
    expect(mockModules.mockManager.clear).not.toHaveBeenCalledWith("agent-6");
  });

  it("shows a Clear done row when a completed record exists", async () => {
    mockModules.mockManager.listAgents.mockReturnValue([
      makeRecord({ id: "agent-1" }), // completed
      makeRecord({ id: "agent-2", lifecycle: { status: "stopped", startedAt: Date.now() - 20000 }, result: "" }),
    ]);
    const ctx = createMockCtx();
    await showRunningAgentsMenu(ctx);
    const labels = selectListCalls[0].items.map((i) => i.label);
    expect(labels).toContain("Clear all");
    expect(labels).toContain("Clear done");
  });

  it("hides Clear done when no completed record exists", async () => {
    mockModules.mockManager.listAgents.mockReturnValue([
      makeRecord({ id: "agent-1", lifecycle: { status: "stopped", startedAt: Date.now() - 20000 }, result: "" }),
      makeRecord({ id: "agent-2", lifecycle: { status: "running", startedAt: Date.now() - 20000 }, result: "" }),
    ]);
    const ctx = createMockCtx();
    await showRunningAgentsMenu(ctx);
    const labels = selectListCalls[0].items.map((i) => i.label);
    expect(labels).toContain("Clear all");
    expect(labels).not.toContain("Clear done");
  });

  it("Clear done removes only completed records", async () => {
    mockModules.mockManager.listAgents.mockReturnValue([
      makeRecord({ id: "agent-1" }), // completed
      makeRecord({ id: "agent-2", lifecycle: { status: "stopped", startedAt: Date.now() - 20000 }, result: "" }),
      makeRecord({ id: "agent-3", lifecycle: { status: "error", startedAt: Date.now() - 20000 }, result: "" }),
      makeRecord({ id: "agent-4", lifecycle: { status: "turn_limited", startedAt: Date.now() - 20000 }, result: "" }),
      makeRecord({ id: "agent-5", lifecycle: { status: "aborted", startedAt: Date.now() - 20000 }, result: "" }),
      makeRecord({ id: "agent-6", lifecycle: { status: "running", startedAt: Date.now() - 20000 }, result: "" }),
    ]);
    const ctx = createMockCtx();
    await showRunningAgentsMenu(ctx);

    const row = selectListCalls[0].items.find((i) => i.label === "Clear done")!;
    expect(row).toBeDefined();

    const list = selectListCalls[0];
    await list.onSelect!(row);
    expect(mockModules.mockManager.clear).toHaveBeenCalledWith("agent-1");
    for (const id of ["agent-2", "agent-3", "agent-4", "agent-5", "agent-6"]) {
      expect(mockModules.mockManager.clear).not.toHaveBeenCalledWith(id);
    }
  });

  it("Stop all running row stops active records and leaves terminal ones", async () => {
    mockModules.mockManager.listAgents.mockReturnValue([
      makeRecord({ id: "agent-1" }), // completed
      makeRecord({ id: "agent-2", lifecycle: { status: "running", startedAt: Date.now() - 20000 }, result: "" }),
      makeRecord({ id: "agent-3", lifecycle: { status: "queued", startedAt: Date.now() - 20000 }, result: "" }),
    ]);
    const ctx = createMockCtx();
    await showRunningAgentsMenu(ctx);

    const row = selectListCalls[0].items.find((i) => i.label === "Stop 2 running agent(s)")!;
    expect(row).toBeDefined();

    const list = selectListCalls[0];
    await list.onSelect!(row);
    expect(mockModules.mockManager.abort).toHaveBeenCalledWith("agent-2", "user");
    expect(mockModules.mockManager.abort).toHaveBeenCalledWith("agent-3", "user");
    expect(mockModules.mockManager.abort).not.toHaveBeenCalledWith("agent-1", "user");
  });

  describe("bulk action row ordering", () => {
    beforeEach(() => {
      selectListCalls = [];
      vi.clearAllMocks();
      mockModules.mockManager.listAgents.mockReset().mockReturnValue([]);
      mockModules.mockManager.clear.mockReset();
      mockModules.mockManager.abort.mockReset();
    });

    it("orders bulk rows: stop group, then clear group with Clear done before Clear all", async () => {
      mockModules.mockManager.listAgents.mockReturnValue([
        makeRecord({ id: "agent-1" }), // completed
        makeRecord({ id: "agent-2", lifecycle: { status: "running", startedAt: Date.now() - 20000 }, result: "" }),
        makeRecord({ id: "agent-3", lifecycle: { status: "stopped", startedAt: Date.now() - 20000 }, result: "" }),
      ]);
      const ctx = createMockCtx();
      await showRunningAgentsMenu(ctx);
      const values = selectListCalls[0].items.map((i) => i.value);
      expect(values).toEqual([
        "agent-1",
        "agent-2",
        "agent-3",
        "__sep__",
        "__stop-all",
        "__sep__",
        "__clear-done",
        "__clear-all",
      ]);
    });

    it("shows only Clear all in the clear group when no completed agents exist", async () => {
      mockModules.mockManager.listAgents.mockReturnValue([
        makeRecord({ id: "agent-1", lifecycle: { status: "stopped", startedAt: Date.now() - 20000 }, result: "" }),
        makeRecord({ id: "agent-2", lifecycle: { status: "running", startedAt: Date.now() - 20000 }, result: "" }),
      ]);
      const ctx = createMockCtx();
      await showRunningAgentsMenu(ctx);
      const values = selectListCalls[0].items.map((i) => i.value);
      expect(values).toEqual(["agent-1", "agent-2", "__sep__", "__stop-all", "__sep__", "__clear-all"]);
    });
  });
});
