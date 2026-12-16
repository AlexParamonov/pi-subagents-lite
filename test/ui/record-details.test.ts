/**
 * record-details.test.ts — Opening a record's details from the widget or from `/agents`.
 *
 * The seam is `openRecordDetails` driven through a `ui.custom` that keeps the component pi was given,
 * with a theme that records the colour role each row was painted with. A Workflow run has no session,
 * so what it gets is the viewer's own scroll, keys and footer over its snapshot: its replies and calls
 * shown as the conversation they are, with a marker row for each node and transition — the same viewer
 * an agent record opens in.
 */

import { describe, it, expect, vi, beforeEach } from "vite-plus/test";
import type { AgentSession, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { AgentRecord, AgentStatus } from "../../src/types.js";
import { StreamView, type WorkflowDisplayItem } from "../../src/workflows/stream-view.js";
import { SseParser } from "../../src/workflows/sse.js";
import type { Theme } from "../../src/ui/types.js";
import type { ConversationViewer } from "../../src/ui/conversation-viewer.js";
import type { StatsVisibility } from "../../src/ui/format.js";
import type { SubagentsConfig } from "../../src/models/model-precedence.js";
import { makeAgentRecord, shellMock } from "../fixtures.js";
import { asAgentSession, asTui, asUiCustom } from "../pi-boundaries.js";
import { plainText } from "../../src/ui/sanitize.js";
import { openRecordDetails } from "../../src/ui/record-details.js";
import { AgentWidget } from "../../src/ui/agent-widget.js";
import { makeMockManager, renderWidgetLines } from "./widget-helpers.js";
import { DISPATCH, RECORDED, recorded } from "../workflows/fixtures.js";

const { mockSteer, mockAbort, mockStore } = vi.hoisted(() => ({
  mockSteer: vi.fn(),
  mockAbort: vi.fn(),
  // Filled per test: what `viewerPresentation` reads off the store when the details open.
  mockStore: {
    agent: {} as Partial<SubagentsConfig["agent"]>,
    statsVisibility: undefined as StatsVisibility | undefined,
  },
}));

vi.mock("../../src/shell.js", () =>
  shellMock({
    manager: { steer: mockSteer, abort: mockAbort },
    store: mockStore,
  }),
);
vi.mock("../../src/pi-settings.js", () => ({
  getHideThinkingBlock: vi.fn(() => false),
  readPiSettings: vi.fn(),
}));

/** The shipped ungrouped list, pinned here: a run's details read it too, so a selected call folds there. */
const UNGROUPED_TOOLS = ["write", "edit", "replace", "bash", "codemode", "Agent", "StopAgent", "MessageAgent"];

/**
 * Colour as these surfaces apply it: a theme that answers with the text alone and records the role it
 * was asked for, so a row's colour is pinned apart from its text (and no role is an escape sequence).
 * pi's Markdown probes a colour function with a control-character sentinel to learn its escape prefix,
 * so a call that paints no character of the record is no fact about it and goes unrecorded.
 */
const paint: { roles: string[]; theme: Theme } = {
  roles: [],
  theme: {
    fg: (role, text) => {
      if (plainText(text).trim() !== "") paint.roles.push(`fg ${role} ${text.trimEnd()}`);
      return text;
    },
    bg: (role, text) => {
      if (plainText(text).trim() !== "") paint.roles.push(`bg ${role} ${text.trimEnd()}`);
      return text;
    },
    bold: (text) => text,
  },
};

const requestRender = vi.fn<() => void>();
let shown: ConversationViewer | undefined;
let closed = 0;
let customOptions: unknown[] = [];
/** pi's global tool-output flag, in the holder the viewer reads, and the setter it calls. */
const expandFlag = { expanded: false, set: vi.fn<(expanded: boolean) => void>() };

/** The `ui.custom` the open path is handed: it keeps the component pi was given. */
function uiWith(theme: Theme, rows = 40): ExtensionUIContext {
  return {
    getToolsExpanded: () => expandFlag.expanded,
    setToolsExpanded: (expanded: boolean) => {
      expandFlag.expanded = expanded;
      expandFlag.set(expanded);
    },
    custom: asUiCustom(async (factory: unknown, options?: unknown) => {
      customOptions = [factory, options];
      shown = (factory as (tui: unknown, th: Theme, kb: unknown, done: () => void) => ConversationViewer)(
        asTui({ terminal: { rows, cols: 120 }, requestRender }),
        theme,
        undefined,
        () => {
          closed += 1;
        },
      );
      return undefined;
    }),
  } as unknown as ExtensionUIContext;
}

/** The frame at `width`: border, padding and colour removed, trailing padding trimmed. */
function plainFrame(width: number): string[] {
  return shown!.render(width).map((line) =>
    line
      .replace(/^\u2502 /, "")
      .replace(/ \u2502$/, "")
      // oxlint-disable-next-line no-control-regex
      .replace(/\u001b\[[0-9;]*m/g, "")
      .trimEnd(),
  );
}

/** A separator is a run of rules, however the truncator cut it. */
function separatorsOf(frame: string[]): number[] {
  return frame.flatMap((line, index) => (/^\u2500{10,}/.test(line) ? [index] : []));
}

/** The viewer's own content rows at the width pi renders it at, blank viewport rows kept. */
function contentLines(width = 120): string[] {
  const frame = plainFrame(width);
  const separators = separatorsOf(frame);
  return frame.slice(separators[0]! + 1, separators[1]);
}

/** Content rows with the viewer's blank viewport rows dropped. */
function contentRows(width = 120): string[] {
  return contentLines(width).filter((line) => line !== "");
}

/** Content rows holding `needle`, in the order they are drawn. */
function rowsWith(needle: string, width = 120): string[] {
  return contentRows(width).filter((row) => row.includes(needle));
}

/** Whether some content row shows `needle`. */
function shows(needle: string, width = 120): boolean {
  return rowsWith(needle, width).length > 0;
}

/** The first content row holding `needle`. */
function rowWith(needle: string, width = 120): string {
  const row = rowsWith(needle, width)[0];
  expect(row, `no content row holds ${needle}`).toBeDefined();
  return row!;
}

/** Whether the visit marked `node` is folded, saying what it hides. */
function folded(node: string): boolean {
  return rowsWith(node).some((row) => row.includes("hidden"));
}

/** The header rows the viewer drew for its record: one row, or the record's own plus its metadata. */
function headerRows(width = 120): string[] {
  const frame = plainFrame(width);
  return frame.slice(1, separatorsOf(frame)[0]);
}

const frame = () => shown!.render(120).join("\n");

const SNAPSHOT: WorkflowDisplayItem[] = [
  { type: "node-status", node: "analysis", status: "dispatched" },
  { type: "activity", node: "analysis", activity: "read_file" },
  { type: "text", node: "analysis", text: "Inspecting the diff." },
  { type: "node-status", node: "report", status: "retry" },
  { type: "text", node: null, text: "a chunk naming no node" },
];

/** What the snapshot must show: each node header, its entries, and the ungrouped chunk. */
const SNAPSHOT_TOKENS = ["analysis", "read_file", "Inspecting the diff.", "report retrying", "a chunk naming no node"];

/**
 * A live Workflow run: no session, the snapshot the monitor last published, and the watch its own
 * publish path attaches. `publish` changes the snapshot the way that path does.
 */
function liveRun(items: WorkflowDisplayItem[] = SNAPSHOT, description = "http://127.0.0.1:4100", prompt = "") {
  const watchers = new Set<() => void>();
  const record = makeAgentRecord({
    id: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
    display: { type: "audit" as AgentRecord["display"]["type"], description },
    lifecycle: { status: "running", startedAt: 1000, started: true },
    execution: { settled: false, settlementCount: 0 },
    // A run's record carries no usage and no turn count: its work is the server's.
    stats: {
      lifetimeUsage: { input: 0, output: 0, cacheWrite: 0, cost: 0 },
      toolUses: 0,
      turnCount: undefined,
      compactionCount: 0,
    },
    workflow: { name: "audit", remoteId: "wf-remote-1", prompt, progress: ["analysis dispatched"], items },
  });
  record.execution.watchSnapshot = (onChange) => {
    watchers.add(onChange);
    return () => {
      watchers.delete(onChange);
    };
  };
  return {
    record,
    watchers,
    publish(next: WorkflowDisplayItem[]): void {
      record.workflow!.items = next;
      for (const watch of watchers) watch();
    },
    /** What the run's settlement writes, and tells: an error settlement carries its reason. */
    settle(status: AgentStatus = "completed", reason?: string): void {
      record.lifecycle.status = status;
      record.lifecycle.completedAt = 9000;
      if (status === "error") record.error = reason;
      for (const watch of watchers) watch();
    },
  };
}

/** A record whose agent has a session of its own, with the transcript the viewer reads. */
function sessionRecord(messages: unknown[] = [{ role: "user", content: "review the diff" }]): AgentRecord {
  const session = asAgentSession({ messages, subscribe: () => () => {} });
  return makeAgentRecord({ execution: { settled: false, settlementCount: 0, session: session as AgentSession } });
}

/**
 * A settled agent whose session reports its model and thinking level, with usage, a worktree and an
 * output file — the record a card and the viewer's header must show the same fields of.
 */
function settledAgent(opts: { status?: AgentStatus; error?: string } = {}): AgentRecord {
  const session = asAgentSession({
    messages: [{ role: "user", content: "review the diff" }],
    subscribe: () => () => {},
    model: { id: "anthropic/claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
    thinkingLevel: "high",
  });
  return makeAgentRecord({
    lifecycle: { status: opts.status ?? "completed", startedAt: 1000, completedAt: 9000, started: true },
    display: { description: "review the diff", worktreeLabel: "feat-x", outputFile: "/tmp/agent.log" },
    execution: { settled: true, settlementCount: 1, session: session as AgentSession },
    stats: {
      toolUses: 3,
      turnCount: 2,
      lifetimeUsage: { input: 1200, output: 800, cacheWrite: 0, cost: 0.25 },
    },
    ...(opts.error === undefined ? {} : { error: opts.error }),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  shown = undefined;
  closed = 0;
  customOptions = [];
  expandFlag.expanded = false;
  mockStore.agent = { ungroupedTools: UNGROUPED_TOOLS, modelDisplayStyle: "name", modelThinkingPlacement: "header" };
  // The two flags the card starts hidden: the header must hide them too unless a test says otherwise.
  mockStore.statsVisibility = { showTools: false, showCost: false };
});

/** Hand the viewer the keys a reader presses, one at a time as the terminal does. */
function press(...keys: string[]): void {
  for (const key of keys.join("")) shown!.handleInput(key);
}

/** Click the first painted row holding `needle`, at the width the reader sees it. */
function clickRowWith(needle: string): void {
  const rows = shown!.render(120);
  const y = rows.findIndex((line) => line.includes(needle));
  expect(y, `no painted row holds ${needle}`).toBeGreaterThan(0);
  expect(
    shown!.handleMouse({
      type: "click",
      button: "left",
      x: 5,
      y,
      screenX: 5,
      screenY: y,
      width: 120,
      height: rows.length,
      shift: false,
      alt: false,
      ctrl: false,
    }),
  ).toEqual({ handled: true });
}

/**
 * Make a change and let the viewer's coalesced repaint reach the TUI: the repaint is scheduled behind
 * the viewer's own debounce, so the window is stepped rather than raced.
 */
async function repainted(change: () => void): Promise<void> {
  vi.useFakeTimers();
  try {
    change();
    await vi.advanceTimersByTimeAsync(200);
  } finally {
    vi.useRealTimers();
  }
}

describe("a Workflow run's details", () => {
  it("keeps the prompt first and once when a snapshot or settlement rebuilds the rows", async () => {
    const prompt = "Review the diff, then summarise";
    const run = liveRun(SNAPSHOT, undefined, prompt);
    const opened = openRecordDetails(uiWith(paint.theme), run.record);
    contentRows();
    requestRender.mockClear();

    await repainted(() => run.publish([{ type: "node-status", node: "analysis", status: "completed" }]));
    expect(requestRender).toHaveBeenCalled();
    expect(rowsWith(prompt), "the prompt is one row").toHaveLength(1);
    expect(contentRows()[0]).toContain(prompt);
    expect(shows("✓ analysis")).toBe(true);

    await repainted(() => run.settle("completed"));
    expect(rowsWith(prompt), "and it stays first and once after settlement").toHaveLength(1);
    expect(contentRows()[0]).toContain(prompt);
    await opened;
  });

  it("toggles only the current node with Ctrl+O while the viewer owns the key", async () => {
    const done: WorkflowDisplayItem[] = [
      { type: "node-status", node: "first", status: "completed", durationMs: 900, summary: "first result" },
      { type: "text", node: "first", text: "first result" },
      { type: "node-status", node: "second", status: "completed", durationMs: 1200, summary: "second result" },
      { type: "text", node: "second", text: "second result" },
    ];
    const opened = openRecordDetails(uiWith(paint.theme), liveRun(done).record);
    // The first visit folded when the second started; the newest visit is the one still open.
    expect(folded("✓ first")).toBe(true);
    expect(folded("✓ second")).toBe(false);
    expect(shows("second result")).toBe(true);

    clickRowWith("first");
    expect(folded("✓ first")).toBe(false);
    expect(shows("first result")).toBe(true);
    expandFlag.set.mockClear();

    press("\u000f");
    expect(folded("✓ first"), "the clicked node stays the current one").toBe(true);
    expect(folded("✓ second")).toBe(false);
    expect(expandFlag.set, "no global collapse-all").not.toHaveBeenCalled();

    clickRowWith("first"); // open the first again, so the keyboard toggle answers the second
    clickRowWith("second");
    expect(folded("✓ second"), "clicking the open second visit folds it").toBe(true);
    press("\u000f");
    expect(folded("✓ first")).toBe(false);
    expect(folded("✓ second"), "the key answers the current node").toBe(false);
    expect(expandFlag.set, "no global collapse-all").not.toHaveBeenCalled();
    await opened;
  });

  it("shows arguments from a workflow tool call when individual calls are shown", async () => {
    const stream = new StreamView();
    for (const frame of new SseParser().push(DISPATCH + recorded("node-progress-frames.sse"))) stream.apply(frame);
    expandFlag.expanded = true;

    await openRecordDetails(uiWith(paint.theme), liveRun(stream.snapshot()).record);

    expect(rowWith("read_file")).toContain('path="src/index.ts"');
  });

  it("shows the reason a run failed as its own row, after the rows its snapshot published", async () => {
    const run = liveRun();
    run.settle("error", "Workflow run failed: connection refused");
    const opened = openRecordDetails(uiWith(paint.theme), run.record);

    for (const token of SNAPSHOT_TOKENS) expect(shows(token), token).toBe(true);
    expect(rowWith("connection refused")).toContain("Workflow run failed");
    await opened;
  });

  it("shows the reason instead of the empty-run line when a failed run published nothing", async () => {
    const run = liveRun([]);
    run.settle("error", "Workflow run failed: Stream failed\ntransport: connection refused");
    const opened = openRecordDetails(uiWith(paint.theme), run.record);

    expect(shows("Stream failed")).toBe(true);
    expect(shows("transport: connection refused")).toBe(true);
    expect(frame()).not.toContain("delivered no entries");
    await opened;
  });

  it("says so when the run settles while the view is open on nothing", async () => {
    const run = liveRun([]);
    const opened = openRecordDetails(uiWith(paint.theme), run.record);
    expect(frame()).toMatch(/waiting/i);
    requestRender.mockClear();

    await repainted(() => run.settle());
    expect(requestRender).toHaveBeenCalled();
    expect(shows("delivered no entries")).toBe(true);
    await opened;
  });

  it("repaints when the run publishes, in place or a newer snapshot", async () => {
    const items: WorkflowDisplayItem[] = [];
    const run = liveRun(items);
    const opened = openRecordDetails(uiWith(paint.theme), run.record);
    items.push({ type: "node-status", node: "analysis", status: "dispatched" });
    requestRender.mockClear();

    await repainted(() => run.publish(items));
    expect(requestRender).toHaveBeenCalled();
    expect(shows("analysis")).toBe(true);

    await repainted(() => run.publish([{ type: "node-status", node: "analysis", status: "completed" }]));
    expect(requestRender).toHaveBeenCalled();
    expect(shows("✓ analysis"), "the newest visit is the last one, so it stays open").toBe(true);
    expect(shows("dispatched"), "the older snapshot's rows are replaced").toBe(false);
    await opened;
  });

  it("hears the run no more once the reader has left", async () => {
    const run = liveRun();
    const opened = openRecordDetails(uiWith(paint.theme), run.record);
    contentRows();
    expect(run.watchers, "the view watches the run it shows").toHaveLength(1);
    requestRender.mockClear();

    shown!.handleInput("q");
    run.publish([{ type: "node-status", node: "analysis", status: "completed" }]);
    expect(requestRender).not.toHaveBeenCalled();
    expect(closed, "q answers the reader's close").toBe(1);

    shown!.dispose();
    expect(run.watchers).toHaveLength(0);
    await opened;
  });

  it("shows nested tool calls from any workflow tool's details through the same call renderer", async () => {
    const calls = [
      { name: "read", args: '{"path":"src/index.ts"}', status: "ok", durationMs: 4 },
      { name: "write", args: '{"path":"out/result.ts"}', status: "ok", durationMs: 2 },
    ];
    const opened = openRecordDetails(
      uiWith(paint.theme),
      liveRun([
        { type: "node-status", node: "analysis", status: "completed" },
        { type: "activity", node: "analysis", activity: "batch", details: { calls } },
      ]).record,
    );

    expect(shows("src/index.ts")).toBe(true);
    expect(shows("out/result.ts")).toBe(true);
    await opened;
  });

  it("honours the compact-tool-calls preference for a run", async () => {
    mockStore.agent = { ...mockStore.agent, compactToolCalls: false };
    const calls: WorkflowDisplayItem[] = [
      { type: "node-status", node: "analysis", status: "completed" },
      { type: "activity", node: "analysis", activity: RECORDED.toolName },
      { type: "activity", node: "analysis", activity: "grep" },
    ];
    const opened = openRecordDetails(uiWith(paint.theme), liveRun(calls).record);

    expect(shows("tools (")).toBe(false);
    expect(rowsWith(RECORDED.toolName).length).toBeGreaterThan(0);
    expect(rowsWith("grep").length).toBeGreaterThan(0);
    await opened;
  });

  it("shows nested calls individually and toggles a nested-call tool's code by click", async () => {
    const calls = [
      { name: "git", args: '{"op":"status"}', status: "ok", durationMs: 4 },
      { name: "git", args: '{"op":"log","count":1}', status: "ok", durationMs: 2 },
    ];
    const code = "local log = Git.log(1)";
    const opened = openRecordDetails(
      uiWith(paint.theme),
      liveRun([
        { type: "node-status", node: "analysis", status: "completed" },
        { type: "activity", node: "analysis", activity: "codemode", args: { code }, details: { calls } },
      ]).record,
    );

    expect(rowsWith("tools (")).toHaveLength(0);
    expect(rowsWith('op="status"')).toHaveLength(1);
    expect(rowsWith('op="log"')).toHaveLength(1);
    expect(shows(code)).toBe(false);

    clickRowWith("codemode");
    expect(shows(code)).toBe(true);
    expect(rowsWith('op="status"')).toHaveLength(1);

    clickRowWith("codemode");
    expect(shows(code)).toBe(false);
    expect(rowsWith('op="status"')).toHaveLength(1);
    await opened;
  });

  it("toggles a node from its own header, even when the node is still running", async () => {
    const opened = openRecordDetails(uiWith(paint.theme), liveRun().record);
    for (const token of SNAPSHOT_TOKENS) expect(shows(token), token).toBe(true);

    clickRowWith("analysis");
    expect(folded("analysis"), "the node folds its two entries").toBe(true);
    expect(shows("read_file")).toBe(false);
    expect(shows("Inspecting the diff.")).toBe(false);
    expect(shows("a chunk naming no node"), "the ungrouped chunk is not the node's").toBe(true);

    clickRowWith("analysis");
    expect(folded("analysis")).toBe(false);
    expect(shows("read_file")).toBe(true);
    await opened;
  });

  it("expands a summarized tool run when its row is clicked", async () => {
    const calls: WorkflowDisplayItem[] = [
      { type: "node-status", node: "analysis", status: "completed" },
      { type: "activity", node: "analysis", activity: RECORDED.toolName },
      { type: "activity", node: "analysis", activity: "grep" },
      { type: "activity", node: "analysis", activity: RECORDED.toolName },
    ];
    const opened = openRecordDetails(uiWith(paint.theme), liveRun(calls).record);
    expect(shows("3 tools")).toBe(true);
    expect(rowsWith(RECORDED.toolName), "the summary names them without their rows").toHaveLength(1);

    clickRowWith("3 tools");

    expect(rowsWith(RECORDED.toolName)).toHaveLength(3);
    expect(shows("grep")).toBe(true);
    expect(expandFlag.set, "the clicked run expands locally").not.toHaveBeenCalled();
    await opened;
  });

  it("shows every call itself once the reader unfolds the tool rows", async () => {
    const calls: WorkflowDisplayItem[] = [
      { type: "node-status", node: "analysis", status: "completed" },
      { type: "activity", node: "analysis", activity: RECORDED.toolName },
      { type: "activity", node: "analysis", activity: "bash" },
      { type: "activity", node: "analysis", activity: RECORDED.toolName },
    ];
    expandFlag.expanded = true;
    const opened = openRecordDetails(uiWith(paint.theme), liveRun(calls).record);

    // A call the run named is all the run said about it: no argument, no result, no duration.
    expect(rowsWith(RECORDED.toolName)).toHaveLength(2);
    expect(rowsWith("bash")).toHaveLength(1);
    expect(shows("tools (")).toBe(false);
    await opened;
  });

  it("reads the store's ungrouped list, so a run's selected calls never join a summary", async () => {
    const parts: WorkflowDisplayItem[] = [
      { type: "node-status", node: "analysis", status: "dispatched" },
      { type: "activity", node: "analysis", activity: "read_file" },
      { type: "activity", node: "analysis", activity: "grep" },
      { type: "activity", node: "analysis", activity: "bash" },
      { type: "activity", node: "analysis", activity: "bash" },
    ];
    const opened = openRecordDetails(uiWith(paint.theme), liveRun(parts).record);
    const rows = contentRows();

    const summary = rows.find((row) => row.includes("tools ("));
    expect(summary).toContain("read_file");
    expect(summary).toContain("grep");
    expect(summary, "a selected call ends the run rather than joining it").not.toContain("bash");
    expect(
      rows.filter((row) => row.includes("bash")),
      "and each one keeps its own row",
    ).toHaveLength(2);
    await opened;
  });

  it("keeps a completed node open until the next one starts", async () => {
    const running: WorkflowDisplayItem[] = [
      { type: "node-status", node: "analysis", status: "dispatched" },
      { type: "text", node: "analysis", text: "working" },
    ];
    const done: WorkflowDisplayItem[] = [
      { type: "node-status", node: "analysis", status: "completed", durationMs: 900, summary: "done" },
      { type: "text", node: "analysis", text: "working" },
    ];
    const run = liveRun(running);
    const opened = openRecordDetails(uiWith(paint.theme), run.record);
    expect(shows("working")).toBe(true);
    expect(folded("analysis")).toBe(false);

    await repainted(() => run.publish(done));
    expect(shows("working"), "the newest visit stays open once it completes").toBe(true);
    expect(folded("analysis")).toBe(false);

    await repainted(() => run.publish([...done, { type: "node-status", node: "report", status: "dispatched" }]));
    expect(folded("analysis"), "the visit folds when the next one starts").toBe(true);
    expect(shows("working")).toBe(false);

    clickRowWith("analysis");
    expect(shows("working"), "a node the reader opened stays open").toBe(true);

    await repainted(() => run.publish([...done, { type: "node-status", node: "report", status: "dispatched" }]));
    expect(shows("working"), "even when the run publishes again").toBe(true);
    await opened;
  });

  it("gives each visit to the same node its own section, in the order the run made them", async () => {
    const visits: WorkflowDisplayItem[] = [
      { type: "node-status", node: "analysis", status: "completed" },
      { type: "activity", node: "analysis", activity: "read_file" },
      { type: "edge", node: null, from: "analysis", to: "report", condition: null },
      { type: "node-status", node: "analysis", status: "dispatched" },
      { type: "activity", node: "analysis", activity: "bash" },
    ];
    const opened = openRecordDetails(uiWith(paint.theme), liveRun(visits).record);
    clickRowWith("analysis");
    const rows = contentRows();

    // The loop came back to the same node, and the first visit's call stays where it happened: above
    // the transition that moved the run on, and above the section the second visit opened.
    expect(rows.filter((row) => row.includes("analysis") && !row.includes("→"))).toHaveLength(2);
    expect(rows.findIndex((row) => row.includes("read_file"))).toBeLessThan(
      rows.findIndex((row) => row.includes("analysis → report")),
    );
    expect(rows.findIndex((row) => row.includes("analysis → report"))).toBeLessThan(
      rows.findIndex((row) => row.includes("bash")),
    );
    await opened;
  });

  it("gives a run's call row no click target, because the run names no call to open", async () => {
    const calls: WorkflowDisplayItem[] = [
      { type: "node-status", node: "analysis", status: "completed" },
      { type: "activity", node: "analysis", activity: RECORDED.toolName },
    ];
    expandFlag.expanded = true;
    const opened = openRecordDetails(uiWith(paint.theme), liveRun(calls).record);
    const rows = shown!.render(120);
    const y = rows.findIndex((line) => line.includes(RECORDED.toolName));
    expect(y, "the call's own row is on screen").toBeGreaterThan(0);

    const click = shown!.handleMouse({
      type: "click",
      button: "left",
      x: 5,
      y,
      screenX: 5,
      screenY: y,
      width: 120,
      height: rows.length,
      shift: false,
      alt: false,
      ctrl: false,
    });

    expect(click, "a call the run named has no result to open and no timing of its own").toBeUndefined();
    await opened;
  });

  it("clicking a folded call header reveals its nested visits without the global fold", async () => {
    const composed: WorkflowDisplayItem[] = [
      { type: "node-status", node: "build", status: "completed", sectionId: 0 },
      { type: "node-status", node: "build.review", status: "completed", section: 0 },
      { type: "text", node: "build.review", text: "**Finding**\n\n- one", section: 0 },
      { type: "activity", node: "build.review", activity: RECORDED.toolName, section: 0 },
      { type: "node-status", node: "build.verify", status: "completed", section: 0 },
    ];
    const opened = openRecordDetails(uiWith(paint.theme), liveRun(composed).record);

    // The visit the section made last is the one still open; the earlier one folded when it started.
    expect(folded("build.review")).toBe(true);
    expect(folded("build.verify")).toBe(false);
    clickRowWith("build.review");

    expect(folded("build.review")).toBe(false);
    expect(shows("Finding")).toBe(true);
    expect(shows(RECORDED.toolName)).toBe(true);
    expect(folded("build.verify")).toBe(false);
    expect(expandFlag.set, "the click is local to this section").not.toHaveBeenCalled();
    await opened;
  });

  it("reads a node's model reply as Markdown, not as the markup it arrived in", async () => {
    const reply: WorkflowDisplayItem[] = [
      { type: "node-status", node: "report", status: "completed" },
      { type: "text", node: "report", text: "**Summary**\n\n- one finding" },
    ];
    const opened = openRecordDetails(uiWith(paint.theme), liveRun(reply).record);

    expect(shows("Summary")).toBe(true);
    expect(shows("- one finding")).toBe(true);
    expect(frame()).not.toContain("**Summary**");
    await opened;
  });

  it("keeps a reply's fenced block whole, and its own lines separate from the next reply", async () => {
    const parts: WorkflowDisplayItem[] = [
      { type: "node-status", node: "report", status: "completed" },
      { type: "text", node: "report", text: "```sh\nnpm test\n```" },
      { type: "activity", node: "report", activity: "read_file" },
      { type: "text", node: "report", text: "```sh\nnpm test --fix" },
    ];
    const opened = openRecordDetails(uiWith(paint.theme), liveRun(parts).record);

    expect(shows("npm test")).toBe(true);
    expect(shows("npm test --fix")).toBe(true);
    expect(rowsWith("```sh"), "each reply opens its own fence").toHaveLength(2);
    expect(rowsWith("```"), "and closes it").toHaveLength(4);
    await opened;
  });

  it("stops a remote run with the agent's two-press shortcut, without steering it", async () => {
    const record = liveRun().record;
    const opened = openRecordDetails(uiWith(paint.theme), record);
    shown!.render(120);

    expect(frame()).toMatch(/\bstop\b/i);
    press("\r", "steer me\r", "s", "s");

    expect(mockSteer).not.toHaveBeenCalled();
    expect(mockAbort).toHaveBeenCalledWith(record.id, "user");
    await opened;
  });
});

describe("the header an Agent card and the viewer share", () => {
  it("shows the card's fields, filtered by the card's visibility, and none of its own", async () => {
    mockStore.statsVisibility = { showTools: true, showCost: false };
    const record = settledAgent();
    // Fields the card never draws: the viewer must not draw them either.
    record.display.invocation = { thinkingLevel: "low", runInBackground: true, maxTurns: 10 };
    const opened = openRecordDetails(uiWith(paint.theme), record);
    const header = headerRows().join("\n");

    expect(header).toContain("Claude Sonnet 4.6");
    expect(header).toContain("review the diff");
    expect(header).toContain("3⚒");
    expect(header).toContain("@feat-x");
    expect(header).toContain("tail -f /tmp/agent.log");
    expect(header).not.toContain("$");
    expect(header).not.toContain("background");
    expect(header).not.toContain("max turns");
    expect(header).not.toContain("thinking:");
    await opened;
  });

  it("puts model/thinking where the card puts it", async () => {
    mockStore.agent.modelThinkingPlacement = "metadata";
    const opened = openRecordDetails(uiWith(paint.theme), settledAgent());
    const [statusRow, metadataRow] = headerRows();

    expect(statusRow).not.toContain("Claude Sonnet 4.6");
    expect(metadataRow?.trimStart().startsWith("Claude Sonnet 4.6"), "the metadata row leads with it").toBe(true);
    await opened;
  });

  it("shows a record's stored context percent on both its card and its header without a session", async () => {
    const run = liveRun();
    run.settle();
    run.record.lifecycle.startedAt = Date.now() - 60_000;
    run.record.lifecycle.completedAt = Date.now() - 30_000;
    run.record.stats.contextPercent = 63;
    const card = renderWidgetLines(new AgentWidget(makeMockManager([run.record]), () => undefined, null)).join("\n");
    const opened = openRecordDetails(uiWith(paint.theme), run.record);
    const header = headerRows().join("\n");

    expect(card).toContain("63%");
    expect(header).toContain("63%");
    await opened;
  });

  it("keeps a settled record's completion context percent on both its card and its header", async () => {
    const record = settledAgent();
    record.execution.session = asAgentSession({
      messages: [{ role: "user", content: "review the diff" }],
      subscribe: () => () => {},
      getSessionStats: () => ({ contextUsage: { percent: 71 } }),
    }) as AgentSession;
    record.stats.contextPercent = 42;
    record.lifecycle.startedAt = Date.now() - 60_000;
    record.lifecycle.completedAt = Date.now() - 30_000;
    const card = renderWidgetLines(new AgentWidget(makeMockManager([record]), () => undefined, null)).join("\n");
    const opened = openRecordDetails(uiWith(paint.theme), record);
    const header = headerRows().join("\n");

    expect(card).toContain("42%");
    expect(header).toContain("42%");
    expect(card).not.toContain("71%");
    expect(header).not.toContain("71%");
    await opened;
  });

  it("drops the metadata row when nothing is left for it, so the frame still fills the terminal", async () => {
    mockStore.statsVisibility = {
      showTools: false,
      showTurns: false,
      showInput: false,
      showOutput: false,
      showContext: false,
      showCost: false,
      showTime: false,
    };
    const record = settledAgent();
    record.display.worktreeLabel = undefined;
    record.display.outputFile = undefined;
    const opened = openRecordDetails(uiWith(paint.theme, 12), record);

    expect(headerRows()).toHaveLength(1);
    // The chrome is counted from the rows actually drawn, so the footer's border stays on screen.
    expect(plainFrame(120)).toHaveLength(12);
    await opened;
  });

  it("shows a failure's reason", async () => {
    const opened = openRecordDetails(
      uiWith(paint.theme),
      settledAgent({ status: "error", error: "unknown model ai.lan/nope" }),
    );

    expect(headerRows().join("\n")).toContain("unknown model ai.lan/nope");
    await opened;
  });

  it("gives a run the first line of its prompt", async () => {
    const run = liveRun(SNAPSHOT, "http://127.0.0.1:4100", "audit the diff\nsecond line of the task");
    run.settle();
    const opened = openRecordDetails(uiWith(paint.theme), run.record);

    const header = headerRows().join("\n");
    expect(header).toContain("audit the diff");
    expect(header).not.toContain("second line of the task");
    await opened;
  });
});

describe("every other record", () => {
  it("opens its conversation in the same viewer, steerable and stoppable", async () => {
    const record = sessionRecord();
    const opened = openRecordDetails(uiWith(paint.theme), record);

    expect(frame()).toContain("review the diff");

    press("\r", "keep going\r", "s", "s");

    expect(mockSteer).toHaveBeenCalledWith(record.id, "keep going");
    expect(mockAbort).toHaveBeenCalledWith(record.id, "user");
    await opened;
  });

  it("fails when a record has nothing to show, so the caller reports it", async () => {
    const empty = makeAgentRecord({ execution: { settled: false, settlementCount: 0 } });

    await expect(openRecordDetails(uiWith(paint.theme), empty)).rejects.toThrow(/11111111 has nothing to show/);
  });

  it("shows the reason for a record that failed before it had a session", async () => {
    const failed = makeAgentRecord({
      lifecycle: { status: "error", startedAt: 1000, started: true, completedAt: 9000 },
      execution: { settled: true, settlementCount: 0 },
      error: "Agent failed: unknown model ai.lan/nope",
    });
    const opened = openRecordDetails(uiWith(paint.theme), failed);

    expect(shows("Agent failed: unknown model ai.lan/nope")).toBe(true);
    await opened;
  });
});

describe("how a record is opened", () => {
  it("opens every record as an overlay twice pi's default width, whichever surface asked", async () => {
    // pi's own default is `min(80, terminal width)`; twice it is 160 columns, and pi clamps the
    // result to the space a narrow terminal has, so no width rule is needed for that case.
    const wide = { overlay: true, overlayOptions: { width: 160 } };

    const fromWidget = openRecordDetails(uiWith(paint.theme), liveRun().record);
    expect(customOptions[1], "a run opens over the conversation instead of in the editor's place").toEqual(wide);

    const fromMenu = openRecordDetails(uiWith(paint.theme), sessionRecord());
    expect(customOptions[1], "a session's own conversation opens the same way").toEqual(wide);

    await Promise.all([fromWidget, fromMenu]);
  });
});
