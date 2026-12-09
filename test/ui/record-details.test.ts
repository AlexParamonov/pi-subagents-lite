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
import { makeAgentRecord, shellMock } from "../fixtures.js";
import { asAgentSession, asTui, asUiCustom } from "../pi-boundaries.js";
import { plainText } from "../../src/ui/sanitize.js";
import { openRecordDetails } from "../../src/ui/record-details.js";
import { DISPATCH, lifecycle, progressFrame, RECORDED, recorded } from "../workflows/fixtures.js";

const { mockSteer, mockAbort } = vi.hoisted(() => ({ mockSteer: vi.fn(), mockAbort: vi.fn() }));

vi.mock("../../src/shell.js", () => shellMock({ manager: { steer: mockSteer, abort: mockAbort } }));
vi.mock("../../src/pi-settings.js", () => ({
  getHideThinkingBlock: vi.fn(() => false),
  readPiSettings: vi.fn(),
}));

/**
 * Colour as these surfaces apply it: a theme that answers with the text alone and records the role it
 * was asked for, so a row's text and its colour are pinned apart (and no role is an escape sequence).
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

/** The roles a run's own rows are painted with: a node's state background, its title, its output. */
const RUN_ROLES = /\b(toolPendingBg|toolSuccessBg|toolErrorBg|toolTitle|toolOutput)\b/;

const requestRender = vi.fn<() => void>();
let shown: ConversationViewer | undefined;
let closed = 0;
let customOptions: unknown[] = [];
/** pi's global tool-output flag, in the holder the viewer reads, and the setter it calls. */
const expandFlag = { expanded: false, set: vi.fn<(expanded: boolean) => void>() };

/** The `ui.custom` the open path is handed: it keeps the component pi was given. */
function uiWith(theme: Theme): ExtensionUIContext {
  return {
    getToolsExpanded: () => expandFlag.expanded,
    setToolsExpanded: (expanded: boolean) => {
      expandFlag.expanded = expanded;
      expandFlag.set(expanded);
    },
    custom: asUiCustom(async (factory: unknown, options?: unknown) => {
      customOptions = [factory, options];
      shown = (factory as (tui: unknown, th: Theme, kb: unknown, done: () => void) => ConversationViewer)(
        asTui({ terminal: { rows: 40, cols: 120 }, requestRender }),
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

/** The viewer's own rows around its content window: borders, header rows, separators, footer. */
function chromeRows(width: number): string[] {
  const frame = plainFrame(width);
  const separators = separatorsOf(frame);
  return [...frame.slice(0, separators[0]! + 1), ...frame.slice(separators[1]!)];
}

const frame = () => shown!.render(120).join("\n");

/** A line wide enough for the wide overlay, yet long enough to break at 60 columns. */
const LONG_LINE = "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu";
/** A node name long enough that the node's own row breaks at 60 columns, yet fits the wide overlay. */
const LONG_NODE = "summarise-every-open-pull-request-in-the-monorepo";
/** A record description that overflows 60 columns in the viewer's header. */
const LONG_DESCRIPTION = "http://127.0.0.1:4100/runs/wf-remote-1/summarise-everything";
/** Where that line breaks: a node's body has 54 cells at 60 columns, a row nothing groups has 56. */
const WRAP_HEAD = "alpha beta gamma delta epsilon zeta eta theta iota";
const WRAP_TAIL = "kappa lambda mu";

/** A theme that paints with real colour codes, so a row's colour is visible in the rows it wraps into. */
const colouring = {
  theme: {
    fg: (_role: string, text: string) => `\u001b[32m${text}\u001b[39m`,
    bg: (_role: string, text: string) => text,
    bold: (text: string) => text,
  } as Theme,
};

const SNAPSHOT: WorkflowDisplayItem[] = [
  { type: "node-status", node: "analysis", status: "dispatched" },
  { type: "activity", node: "analysis", activity: "read_file" },
  { type: "text", node: "analysis", text: "Inspecting the diff." },
  { type: "node-status", node: "report", status: "retry" },
  { type: "text", node: null, text: "a chunk naming no node" },
];

const SNAPSHOT_ROWS = [
  " analysis",
  " read_file",
  " Inspecting the diff.",
  " report retrying",
  "  a chunk naming no node",
];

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

/** How the shared viewer paints an agent's first user message, to compare a run's entry against. */
async function agentFirstMessageRows(prompt: string): Promise<string[]> {
  const opened = openRecordDetails(uiWith(paint.theme), sessionRecord([{ role: "user", content: prompt }]));
  const rows = contentRows();
  // An agent's single message is one entry, so comparing against it cannot pass on an empty slice.
  expect(rows).toHaveLength(1);
  await opened;
  return rows;
}

beforeEach(() => {
  vi.clearAllMocks();
  shown = undefined;
  closed = 0;
  customOptions = [];
  expandFlag.expanded = false;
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
  it("shows one row per node the client observed, coloured by its state, with its entries under it", async () => {
    const opened = openRecordDetails(uiWith(paint.theme), liveRun().record);

    expect(contentRows()).toEqual(SNAPSHOT_ROWS);
    await opened;
  });

  it("shows the run's prompt first, as the viewer paints an agent's first user message", async () => {
    const prompt = "Review the diff, then summarise";
    const opened = openRecordDetails(uiWith(paint.theme), liveRun(SNAPSHOT, undefined, prompt).record);
    const rows = contentRows();
    const agentRows = await agentFirstMessageRows(prompt);

    expect(rows.slice(0, agentRows.length)).toEqual(agentRows);
    expect(rows.slice(agentRows.length)).toEqual(SNAPSHOT_ROWS);
    await opened;
  });

  it("keeps the prompt first and once when a snapshot or settlement rebuilds the rows", async () => {
    const prompt = "Review the diff, then summarise";
    const promptRows = await agentFirstMessageRows(prompt);
    const run = liveRun(SNAPSHOT, undefined, prompt);
    const opened = openRecordDetails(uiWith(paint.theme), run.record);
    contentRows();
    requestRender.mockClear();

    await repainted(() => run.publish([{ type: "node-status", node: "analysis", status: "completed" }]));
    expect(requestRender).toHaveBeenCalled();
    const rebuilt = [...promptRows, " ✓ analysis"];
    expect(contentRows()).toEqual(rebuilt);

    await repainted(() => run.settle("completed"));
    expect(contentRows()).toEqual(rebuilt);
    await opened;
  });

  it("collapses a finished node to its status, duration and short result until its header is clicked", async () => {
    const done: WorkflowDisplayItem[] = [
      {
        type: "node-status",
        node: "report",
        status: "completed",
        durationMs: 1200,
        summary: "Inspected 12 files",
      },
      { type: "text", node: "report", text: "Inspected 12 files\nand one more finding" },
    ];
    const opened = openRecordDetails(uiWith(paint.theme), liveRun(done).record);

    expect(contentRows(), "one line hides the whole result").toEqual([" ✓ report · 1.2s · Inspected 12 files"]);

    clickRowWith("report");
    expect(contentRows()).toEqual([" ✓ report", " Inspected 12 files", " and one more finding"]);

    clickRowWith("report");
    expect(contentRows()).toEqual([" ✓ report · 1.2s · Inspected 12 files"]);
    await opened;
  });

  it("caps the result summary so a folded node still reads as one line", async () => {
    const long = "a ".repeat(50);
    const done: WorkflowDisplayItem[] = [
      { type: "node-status", node: "report", status: "completed", durationMs: 900, summary: long },
      { type: "text", node: "report", text: long },
    ];
    const opened = openRecordDetails(uiWith(paint.theme), liveRun(done).record);

    const [header] = contentRows();
    expect(header, "the summary is cut short, with the cut shown").toMatch(/\.\.\.$/);
    expect(header!.length, "the header fits the viewer's width").toBeLessThan(120);
    expect(contentRows()).toHaveLength(1);
    await opened;
  });

  it("keeps running and failed nodes expanded with every row they produced", async () => {
    const active: WorkflowDisplayItem[] = [
      { type: "node-status", node: "analysis", status: "dispatched" },
      { type: "text", node: "analysis", text: "Still inspecting." },
      { type: "node-status", node: "fetch", status: "retry" },
      { type: "activity", node: "fetch", activity: "read_file" },
      { type: "node-status", node: "writer", status: "failed" },
      { type: "text", node: "writer", text: "the endpoint refused it" },
    ];
    const opened = openRecordDetails(uiWith(paint.theme), liveRun(active).record);

    expect(contentRows()).toEqual([
      " analysis",
      " Still inspecting.",
      " fetch retrying",
      " read_file",
      " ✗ writer failed",
      " the endpoint refused it",
    ]);
    await opened;
  });

  it("toggles only the current node with Ctrl+O while the viewer owns the key", async () => {
    const done: WorkflowDisplayItem[] = [
      {
        type: "node-status",
        node: "first",
        status: "completed",
        durationMs: 900,
        summary: "first result",
      },
      { type: "text", node: "first", text: "first result" },
      {
        type: "node-status",
        node: "second",
        status: "completed",
        durationMs: 1200,
        summary: "second result",
      },
      { type: "text", node: "second", text: "second result" },
    ];
    const opened = openRecordDetails(uiWith(paint.theme), liveRun(done).record);
    const collapsed = [" ✓ first · 0.9s · first result", " ✓ second · 1.2s · second result"];
    expect(contentRows()).toEqual(collapsed);

    clickRowWith("first");
    expect(contentRows()).toEqual([" ✓ first", " first result", ...collapsed.slice(1)]);
    expandFlag.set.mockClear();

    press("\u000f");
    expect(contentRows(), "the clicked node stays the current one").toEqual(collapsed);
    expect(expandFlag.set, "no global collapse-all").not.toHaveBeenCalled();

    clickRowWith("first"); // open the first again, so only the second is still folded
    clickRowWith("second");
    press("\u000f");
    expect(contentRows()).toEqual([" ✓ first", " first result", ...collapsed.slice(1)]);
    expect(expandFlag.set, "no global collapse-all").not.toHaveBeenCalled();
    await opened;
  });

  it("shows arguments from a workflow tool call when individual calls are shown", async () => {
    const stream = new StreamView();
    for (const frame of new SseParser().push(DISPATCH + recorded("node-progress-frames.sse"))) stream.apply(frame);
    expandFlag.expanded = true;

    await openRecordDetails(uiWith(paint.theme), liveRun(stream.snapshot()).record);

    expect(contentRows().find((row) => row.includes("read_file"))).toContain('path="src/index.ts"');
  });

  it("names the record it was opened for", async () => {
    const opened = openRecordDetails(uiWith(paint.theme), liveRun().record);

    expect(frame()).toContain("audit workflow");
    await opened;
  });

  it("shows the viewer's own waiting line for a running run that has shown nothing", async () => {
    const opened = openRecordDetails(uiWith(paint.theme), liveRun([]).record);

    expect(contentRows()).toEqual(["(waiting for first message...)"]);
    await opened;
  });

  it("says in the record's own words that a settled run showed nothing, rather than waiting", async () => {
    const run = liveRun([]);
    run.settle();
    const opened = openRecordDetails(uiWith(paint.theme), run.record);

    expect(contentRows()).toEqual(["(this run delivered no entries)"]);
    expect(frame()).not.toContain("waiting");
    await opened;
  });

  it("shows the reason a run failed as its own row, after the rows its snapshot published", async () => {
    const run = liveRun();
    run.settle("error", "Workflow run failed: connection refused");
    const opened = openRecordDetails(uiWith(paint.theme), run.record);

    expect(contentRows()).toEqual([...SNAPSHOT_ROWS, "Workflow run failed: connection refused"]);
    expect(paint.roles).toContain("fg error Workflow run failed: connection refused");
    await opened;
  });

  it("shows the reason instead of the empty-run line when a failed run published nothing", async () => {
    const run = liveRun([]);
    run.settle("error", "Workflow run failed: Stream failed\ntransport: connection refused");
    const opened = openRecordDetails(uiWith(paint.theme), run.record);

    expect(contentRows()).toEqual(["Workflow run failed: Stream failed", "transport: connection refused"]);
    expect(frame()).not.toContain("delivered no entries");
    await opened;
  });

  it("says so when the run settles while the view is open on nothing", async () => {
    const run = liveRun([]);
    const opened = openRecordDetails(uiWith(paint.theme), run.record);
    expect(contentRows()).toEqual(["(waiting for first message...)"]);
    requestRender.mockClear();

    await repainted(() => run.settle());
    expect(requestRender).toHaveBeenCalled();
    expect(contentRows()).toEqual(["(this run delivered no entries)"]);
    await opened;
  });

  it("repaints a snapshot handed over in the array it already holds", async () => {
    const items: WorkflowDisplayItem[] = [];
    const run = liveRun(items);
    const opened = openRecordDetails(uiWith(paint.theme), run.record);
    items.push({ type: "node-status", node: "analysis", status: "dispatched" });
    requestRender.mockClear();

    await repainted(() => run.publish(items));
    expect(requestRender).toHaveBeenCalled();
    expect(contentRows()).toEqual([" analysis"]);
    await opened;
  });

  it("replaces the rows it showed when the record carries a newer snapshot", async () => {
    const run = liveRun();
    const opened = openRecordDetails(uiWith(paint.theme), run.record);
    contentRows();
    requestRender.mockClear();

    await repainted(() => run.publish([{ type: "node-status", node: "analysis", status: "completed" }]));
    expect(requestRender).toHaveBeenCalled();
    expect(contentRows()).toEqual([" ✓ analysis"]);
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

  it("shows the settled run's entries, and no outcome of its own", async () => {
    const run = liveRun();
    run.settle();
    run.record.result = "two findings, one nit";
    const opened = openRecordDetails(uiWith(paint.theme), run.record);

    expect(contentRows()).toEqual(SNAPSHOT_ROWS);
    expect(frame()).not.toContain("two findings, one nit");
    await opened;
  });

  it("paints each node's own row on the background its state is shown with", async () => {
    const states: WorkflowDisplayItem[] = [
      { type: "node-status", node: "analysis", status: "dispatched" },
      { type: "node-status", node: "fetch", status: "retry" },
      { type: "node-status", node: "report", status: "completed" },
      { type: "node-status", node: "writer", status: "failed" },
      { type: "text", node: "writer", text: "the endpoint refused it" },
      { type: "text", node: null, text: "a chunk naming no node" },
    ];
    paint.roles.length = 0;
    const opened = openRecordDetails(uiWith(paint.theme), liveRun(states).record);

    shown!.render(120);

    expect(paint.roles.filter((role) => RUN_ROLES.test(role))).toEqual([
      // The row nothing groups is coloured once, as the snapshot is read; the viewer paints it as it stands.
      "fg toolOutput   a chunk naming no node",
      "fg toolTitle  analysis",
      "bg toolPendingBg  analysis",
      "fg toolTitle  fetch retrying",
      "bg toolPendingBg  fetch retrying",
      "fg toolTitle  ✓ report",
      "bg toolSuccessBg  ✓ report",
      "fg toolTitle  ✗ writer failed",
      "bg toolErrorBg  ✗ writer failed",
      // What a node answered with is a reply of the conversation, so it carries no node colour of its own.
    ]);
    await opened;
  });

  it("paints a Workflow tool row on the same status background as an Agent tool call", async () => {
    for (const [status, background] of [
      ["completed", "toolSuccessBg"],
      ["failed", "toolErrorBg"],
    ] as const) {
      paint.roles.length = 0;
      const items: WorkflowDisplayItem[] = [
        { type: "node-status", node: "analysis", status },
        { type: "activity", node: "analysis", activity: RECORDED.toolName },
      ];
      expandFlag.expanded = true;
      const opened = openRecordDetails(uiWith(paint.theme), liveRun(items).record);
      if (status === "completed") clickRowWith("analysis");
      paint.roles.length = 0;

      shown!.render(120);
      expect(paint.roles, `a ${status} node's call uses the shared tool-result status`).toContain(
        `bg ${background}  ${RECORDED.toolName}`,
      );
      await opened;
      expandFlag.expanded = false;
    }
  });

  it("gives node and tool rows a blank row on each side, without padding the prompt", async () => {
    const items: WorkflowDisplayItem[] = [
      { type: "node-status", node: "analysis", status: "dispatched" },
      { type: "activity", node: "analysis", activity: RECORDED.toolName },
      { type: "node-status", node: "report", status: "completed" },
    ];
    const opened = openRecordDetails(uiWith(paint.theme), liveRun(items, "audit", "Review the diff").record);

    expect(contentLines().slice(0, 9)).toEqual([
      "",
      " Review the diff",
      "",
      "",
      " analysis",
      "",
      " read_file",
      "",
      " ✓ report",
    ]);
    await opened;
  });

  it("collapses an expanded call header when it is clicked again, and opens it once more", async () => {
    const composed: WorkflowDisplayItem[] = [
      { type: "node-status", node: "build", status: "completed", sectionId: 0 },
      { type: "node-status", node: "build.review", status: "completed", section: 0 },
    ];
    const opened = openRecordDetails(uiWith(paint.theme), liveRun(composed).record);
    const folded = " \u25b8 \u2713 build (3 hidden)";
    const expanded = " \u25be \u2713 build";
    const inside = "   \u2713 build.review";

    expect(contentRows()).toEqual([folded]);
    clickRowWith("build");
    expect(contentRows()).toEqual([expanded, inside]);
    clickRowWith("build");
    expect(contentRows()).toEqual([folded]);
    clickRowWith("build");
    expect(contentRows()).toEqual([expanded, inside]);
    await opened;
  });

  it("folded headers fit the narrow view in one row, showing the latest line and no wrap", async () => {
    const latest = "tail of the answer that will not fit";
    const view = new StreamView();
    for (const frame of new SseParser().push(DISPATCH + progressFrame("full-turn", `First line\\n${latest}`))) {
      view.apply(frame);
    }
    for (const frame of new SseParser().push(lifecycle("node_complete"))) view.apply(frame);
    const opened = openRecordDetails(uiWith(paint.theme), liveRun(view.snapshot()).record);

    expect(contentRows(40)).toHaveLength(1);
    expect(contentRows(40)[0]).toContain("tail");
    expect(contentRows(40)[0]).not.toContain("First");
    expect(contentRows(40)[0]).toMatch(/\.\.\.$/);
    await opened;
  });

  it("toggles a node from its own header, even when the node is still running", async () => {
    const opened = openRecordDetails(uiWith(paint.theme), liveRun().record);
    expect(contentRows()).toEqual(SNAPSHOT_ROWS);

    clickRowWith("analysis");
    expect(contentRows()).toEqual([" analysis", " report retrying", "  a chunk naming no node"]);

    clickRowWith("analysis");
    expect(contentRows()).toEqual(SNAPSHOT_ROWS);
    await opened;
  });

  it("groups a run's calls into the same summary a session's are, in the same order", async () => {
    const calls: WorkflowDisplayItem[] = [
      { type: "node-status", node: "analysis", status: "completed" },
      { type: "activity", node: "analysis", activity: RECORDED.toolName },
      { type: "activity", node: "analysis", activity: "bash" },
      { type: "activity", node: "analysis", activity: RECORDED.toolName },
    ];
    const opened = openRecordDetails(uiWith(paint.theme), liveRun(calls).record);
    clickRowWith("analysis");

    expect(contentRows()).toEqual([" ✓ analysis", ` 3 tools (${RECORDED.toolName}, bash)`]);
    await opened;
  });

  it("expands a summarized tool run when its row is clicked", async () => {
    const calls: WorkflowDisplayItem[] = [
      { type: "node-status", node: "analysis", status: "completed" },
      { type: "activity", node: "analysis", activity: RECORDED.toolName },
      { type: "activity", node: "analysis", activity: "bash" },
      { type: "activity", node: "analysis", activity: RECORDED.toolName },
    ];
    const opened = openRecordDetails(uiWith(paint.theme), liveRun(calls).record);
    clickRowWith("analysis");
    expect(contentRows()).toEqual([" ✓ analysis", ` 3 tools (${RECORDED.toolName}, bash)`]);

    clickRowWith("3 tools");

    expect(contentRows()).toEqual([" ✓ analysis", ` ${RECORDED.toolName}`, " bash", ` ${RECORDED.toolName}`]);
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
    clickRowWith("analysis");

    // A call the run named is all the run said about it: no argument, no result, no duration.
    expect(contentRows()).toEqual([" ✓ analysis", ` ${RECORDED.toolName}`, " bash", ` ${RECORDED.toolName}`]);
    await opened;
  });

  it("splits a call run where the node answered in words", async () => {
    const parts: WorkflowDisplayItem[] = [
      { type: "node-status", node: "analysis", status: "completed" },
      { type: "activity", node: "analysis", activity: RECORDED.toolName },
      { type: "activity", node: "analysis", activity: "bash" },
      { type: "text", node: "analysis", text: "Two findings so far." },
      { type: "activity", node: "analysis", activity: "grep" },
    ];
    const opened = openRecordDetails(uiWith(paint.theme), liveRun(parts).record);
    clickRowWith("analysis");

    expect(contentRows()).toEqual([
      " ✓ analysis",
      ` 2 tools (${RECORDED.toolName}, bash)`,
      " Two findings so far.",
      " grep",
    ]);
    await opened;
  });

  it("shows the edge the engine took between the nodes it joined", async () => {
    const graph: WorkflowDisplayItem[] = [
      { type: "node-status", node: "analysis", status: "completed" },
      {
        type: "edge",
        node: null,
        from: "analysis",
        to: "report",
        condition: { predicate: "gate_passed", gate: "analysis", matched: true },
      },
      { type: "node-status", node: "report", status: "dispatched" },
    ];
    const opened = openRecordDetails(uiWith(paint.theme), liveRun(graph).record);

    expect(contentRows()).toEqual([
      " ✓ analysis",
      `  analysis \u2192 report (gate_passed(analysis) = true)`,
      " report",
    ]);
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

    // The loop came back to the same node, and the first visit's call stays where it happened: above
    // the transition that moved the run on, and above the section the second visit opened.
    expect(contentRows()).toEqual([" ✓ analysis", " read_file", "  analysis \u2192 report", " analysis", " bash"]);
    await opened;
  });

  it("gives a run's call row no click target, because the run names no call to open", async () => {
    const calls: WorkflowDisplayItem[] = [
      { type: "node-status", node: "analysis", status: "completed" },
      { type: "activity", node: "analysis", activity: RECORDED.toolName },
    ];
    expandFlag.expanded = true;
    const opened = openRecordDetails(uiWith(paint.theme), liveRun(calls).record);
    clickRowWith("analysis");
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

  it("shows a node's whole reply, the way a session's reply is shown, whatever the fold flag says", async () => {
    const long: WorkflowDisplayItem[] = [
      { type: "node-status", node: "report", status: "completed" },
      { type: "text", node: "report", text: "one\ntwo\nthree\nfour\nfive" },
    ];
    const opened = openRecordDetails(uiWith(paint.theme), liveRun(long).record);
    const every = [" ✓ report", " one", " two", " three", " four", " five"];

    clickRowWith("report");
    expect(contentRows()).toEqual(every);

    expandFlag.expanded = true;
    shown!.render(120);
    expect(contentRows(), "the tool-output fold hides calls, never what the model said").toEqual(every);
    await opened;
  });

  it("shows a call as one named section, and opens it when the reader unfolds the run's rows", async () => {
    const composed: WorkflowDisplayItem[] = [
      { type: "node-status", node: "build", status: "completed", sectionId: 0 },
      { type: "node-status", node: "build.review", status: "completed", section: 0 },
      { type: "text", node: "build.review", text: "**Finding**\n\n- one", section: 0 },
      { type: "activity", node: "build.review", activity: RECORDED.toolName, section: 0 },
    ];
    const opened = openRecordDetails(uiWith(paint.theme), liveRun(composed).record);
    const folded = " \u25b8 \u2713 build (6 hidden)";
    const header = " \u25be \u2713 build";
    // The child run's rows are the conversation it was: a reply rendered, a call named.
    const inside = ["   \u2713 build.review", "   Finding", "   - one", `   ${RECORDED.toolName}`];

    expect(contentRows(), "folded, the section is its own row, and it says what is behind it").toEqual([folded]);

    clickRowWith("build");
    expect(contentRows(), "opening the section shows the visits nested inside it").toEqual([header, ...inside]);
    expect(expandFlag.set, "the section opens locally").not.toHaveBeenCalled();
    await opened;
  });

  it("clicking a folded call header reveals its nested visits without the global fold", async () => {
    const composed: WorkflowDisplayItem[] = [
      { type: "node-status", node: "build", status: "completed", sectionId: 0 },
      { type: "node-status", node: "build.review", status: "completed", section: 0 },
      { type: "text", node: "build.review", text: "**Finding**\n\n- one", section: 0 },
      { type: "activity", node: "build.review", activity: RECORDED.toolName, section: 0 },
    ];
    const opened = openRecordDetails(uiWith(paint.theme), liveRun(composed).record);
    const folded = " \u25b8 \u2713 build (6 hidden)";
    const expanded = " \u25be \u2713 build";
    const inside = ["   \u2713 build.review", "   Finding", "   - one", `   ${RECORDED.toolName}`];

    expect(contentRows()).toEqual([folded]);
    clickRowWith("build");

    expect(contentRows()).toEqual([expanded, ...inside]);
    expect(expandFlag.set, "the click is local to this section").not.toHaveBeenCalled();
    await opened;
  });

  it("reads a node's model reply as Markdown, not as the markup it arrived in", async () => {
    const reply: WorkflowDisplayItem[] = [
      { type: "node-status", node: "report", status: "completed" },
      { type: "text", node: "report", text: "**Summary**\n\n- one finding" },
    ];
    const opened = openRecordDetails(uiWith(paint.theme), liveRun(reply).record);
    clickRowWith("report");

    expect(contentRows()).toEqual([" ✓ report", " Summary", " - one finding"]);
    await opened;
  });

  it("keeps a node's tool activity plain, and out of the Markdown of the replies around it", async () => {
    const parts: WorkflowDisplayItem[] = [
      { type: "node-status", node: "report", status: "completed" },
      { type: "text", node: "report", text: "1. first finding" },
      { type: "activity", node: "report", activity: "read_file" },
      { type: "text", node: "report", text: "**no** stray markup" },
    ];
    const opened = openRecordDetails(uiWith(paint.theme), liveRun(parts).record);
    clickRowWith("report");

    expect(contentRows()).toEqual([" ✓ report", " 1. first finding", " read_file", " no stray markup"]);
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
    clickRowWith("report");

    expect(contentRows()).toEqual([
      " ✓ report",
      " ```sh",
      "   npm test",
      " ```",
      " read_file",
      " ```sh",
      "   npm test --fix",
      " ```",
    ]);
    await opened;
  });

  it("wraps a long line at the width it is rendered at, but keeps a node header to one row", async () => {
    const long: WorkflowDisplayItem[] = [
      { type: "node-status", node: "report", status: "completed" },
      { type: "text", node: "report", text: LONG_LINE },
      { type: "text", node: null, text: LONG_LINE },
      { type: "node-status", node: LONG_NODE, status: "completed" },
    ];
    const opened = openRecordDetails(uiWith(paint.theme), liveRun(long).record);
    clickRowWith("report");

    expect(contentRows(120), "one row each where the wide overlay fits the whole line").toEqual([
      " ✓ report",
      ` ${LONG_LINE}`,
      `  ${LONG_LINE}`,
      ` ✓ ${LONG_NODE}`,
    ]);

    // A reply still wraps at the word where the width runs out; the node header is cut to the row.
    expect(contentRows(60).slice(0, 5)).toEqual([
      " ✓ report",
      ` ${WRAP_HEAD}`,
      ` ${WRAP_TAIL}`,
      `  ${WRAP_HEAD}`,
      WRAP_TAIL,
    ]);
    expect(contentRows(60), "the header takes one row, not a tall block").toHaveLength(6);
    expect(contentRows(60)[5], "and the shorter header fits in that row").toBe(` ✓ ${LONG_NODE}`);
    await opened;
  });

  it("paints a node's own row in that row's colour", async () => {
    const long: WorkflowDisplayItem[] = [
      { type: "node-status", node: "report", status: "completed" },
      { type: "text", node: "report", text: LONG_LINE },
      { type: "node-status", node: LONG_NODE, status: "completed" },
    ];
    const opened = openRecordDetails(uiWith(paint.theme), liveRun(long).record);
    clickRowWith("report");
    paint.roles.length = 0;

    shown!.render(60);

    // A reply is coloured by the viewer's own Markdown of the conversation, which the session's view
    // pins; what this surface colours is a node's row, even when that row has to be cut short.
    expect(paint.roles.filter((role) => role.startsWith("fg toolTitle"))).toEqual([
      "fg toolTitle  ✓ report",
      `fg toolTitle  ✓ ${LONG_NODE}`,
    ]);
    await opened;
  });

  it("keeps the colour on the continuation line of the flat row it colours itself", async () => {
    const long: WorkflowDisplayItem[] = [{ type: "text", node: null, text: LONG_LINE }];
    const opened = openRecordDetails(uiWith(colouring.theme), liveRun(long).record);

    const continuations = shown!.render(60).filter((line) => line.includes(WRAP_TAIL));

    expect(continuations, "the one wrap of the row nothing groups").toHaveLength(1);
    // oxlint-disable-next-line no-control-regex
    expect(continuations[0], "the wrapped continuation line carries the row's colour").toMatch(/\u001b\[32m\s*kappa/);
    await opened;
  });

  it("keeps a long node title on one truncated row in that row's colour", async () => {
    const long: WorkflowDisplayItem[] = [{ type: "node-status", node: LONG_NODE, status: "completed" }];
    const opened = openRecordDetails(uiWith(colouring.theme), liveRun(long).record);

    const headers = shown!.render(40).filter((line) => line.includes("summarise"));

    expect(headers, "the title is cut, not wrapped into a second row").toHaveLength(1);
    expect(headers[0], "the title is cut to the row").toContain("...");
    expect(headers[0], "the row its own colour paints carries the cut").toContain("\u001b[32m ✓ summarise");
    await opened;
  });

  it("keeps its own header, separators and footer to one row each when the record's text is long", async () => {
    const run = liveRun(SNAPSHOT, LONG_DESCRIPTION);
    run.settle();
    const opened = openRecordDetails(uiWith(paint.theme), run.record);

    // 60 columns: 56 cells inside the borders, the stats row the fixture's own 1 turn and 8s.
    expect(chromeRows(60)).toEqual([
      `╭${"─".repeat(58)}╮`,
      "✓ audit workflow  http://127.0.0.1:4100/runs/wf-remot...",
      "1⟳ ·8s",
      "─".repeat(56),
      "─".repeat(56),
      expect.stringContaining("Esc/q close"),
      `╰${"─".repeat(58)}╯`,
    ]);
    await opened;
  });

  it("keeps pi's tool-output flag alone when the run view owns Ctrl+O", async () => {
    const opened = openRecordDetails(uiWith(paint.theme), liveRun().record);
    contentRows(); // the reader sees a frame before it answers a key

    press("\u000f");

    expect(expandFlag.set).not.toHaveBeenCalled();
    await opened;
  });

  it("names the key that folds the current node, and ignores the thinking key it cannot answer", async () => {
    const opened = openRecordDetails(uiWith(paint.theme), liveRun().record);
    shown!.render(120);
    expect(frame()).toContain("C-o node");
    expect(frame()).not.toContain("thinking");
    requestRender.mockClear();

    press("\u0014");

    expect(requestRender, "the thinking key answers nothing a run's view has").not.toHaveBeenCalled();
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

  it("advertises the thinking and tool toggles a session's own view can answer", async () => {
    const opened = openRecordDetails(uiWith(paint.theme), sessionRecord());
    shown!.render(120);

    expect(frame()).toContain("C-t thinking");
    expect(frame()).toContain("C-o tools");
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

    expect(contentRows()).toEqual(["Agent failed: unknown model ai.lan/nope"]);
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
