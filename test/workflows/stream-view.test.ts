/**
 * stream-view.test.ts — What a frame does to one connection's display state (`apply`, `snapshot`)
 * and the lines that state becomes (`progressLines`, `displayRows`, `detailRows`), which is what a
 * tool call and a run's details view show. Which channel of a node's text is shown, and what a
 * replayed journal sets, is pinned through the client.
 */
import { describe, expect, it } from "vite-plus/test";
import { detailRows, displayRows, progressLines, StreamView } from "../../src/workflows/stream-view.js";
import type { WorkflowDetailRow, WorkflowDisplayItem } from "../../src/workflows/stream-view.js";
import { SseParser, type SseFrame } from "../../src/workflows/sse.js";
import type { Theme } from "../../src/ui/types.js";
import {
  DISPATCH,
  edgeFrame,
  frameOf,
  lifecycle,
  progressFrame,
  recorded,
  RECORDED,
  textFrame,
  addressed,
} from "./fixtures.js";
import type { FrameVisit, ProgressStep } from "./fixtures.js";

/**
 * The stored snapshot with fold-only metadata removed, so the pins about what a display surface
 * spells stay about text; the metadata itself is pinned where the reader uses it.
 */
function spelled(items: readonly WorkflowDisplayItem[]): unknown[] {
  return items.map((item) => {
    if (item.type !== "node-status") return item;
    return {
      type: item.type,
      node: item.node,
      status: item.status,
      ...(item.attempt === undefined ? {} : { attempt: item.attempt }),
      ...(item.sectionId === undefined ? {} : { sectionId: item.sectionId }),
      ...(item.section === undefined ? {} : { section: item.section }),
    };
  });
}

/** The rows with fold-only identity removed, so the pins about their spelling stay about spelling. */
function spelledRows(rows: readonly WorkflowDetailRow[]): unknown[] {
  const foldOnly = new Set(["id", "parentId", "durationMs", "summary", "nodeId"]);
  return rows.map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => !foldOnly.has(key))));
}

/** A theme that names the role it was asked for, so a row shows the colour it was painted with. */
const markingTheme: Theme = {
  fg: (color, text) => `${color}:${text}`,
  bg: (color, text) => `${color}:${text}`,
  bold: (text) => text,
};

/** A frame as the parser hands it over: its SSE event name and its joined payload. */
function frame(event: string | null, data: string): SseFrame {
  return { event, data };
}

/**
 * A named frame as the producer sends it: `node_id` names the node it belongs to, next to whatever
 * else that event's payload carries.
 */
function named(event: string, node: string, payload?: Record<string, unknown>): SseFrame {
  return frame(event, JSON.stringify({ node_id: node, ...payload }));
}

/** An unnamed chunk: the text channel the producer sends without a name or an id. */
function chunk(text: string): SseFrame {
  return frame(null, text);
}

/** Captured bytes as the parser hands them over, so a pin can be the bytes off the socket. */
function frames(bytes: string): SseFrame[] {
  return new SseParser().push(bytes);
}

describe("a finished node's fold metadata", () => {
  it("carries the duration and short result the captured completion frame reported", () => {
    const view = new StreamView();
    for (const each of frames(lifecycle("node_complete"))) view.apply(each);

    expect(spelled(view.snapshot())).toEqual([
      { type: "node-status", node: "analysis", status: "completed" },
      { type: "text", node: "analysis", text: RECORDED.nodeResult },
    ]);
    expect(view.snapshot()[0]).toEqual({
      type: "node-status",
      node: "analysis",
      status: "completed",
      visit: 0,
      durationMs: 1200,
      summary: RECORDED.nodeResult,
    });
  });

  it("summarises the latest meaningful line a node streamed, not an earlier one", () => {
    const view = new StreamView();
    for (const each of frames(DISPATCH + progressFrame("full-turn", "First line\\nSecond line\\n   ")))
      view.apply(each);
    for (const each of frames(lifecycle("node_complete"))) view.apply(each);

    const status = view.snapshot().find((item) => item.type === "node-status");
    expect(status).toMatchObject({ durationMs: 1200, summary: "Second line" });
  });
});

describe("a tool's own result", () => {
  it("settles each call by its result frame", () => {
    const view = new StreamView();
    view.apply(named("node_dispatched", "analysis"));
    view.apply(
      named("node_progress", "analysis", {
        step: "tool_call",
        detail: { tool: "read_file", tool_call_id: "t1" },
      }),
    );
    view.apply(
      named("node_progress", "analysis", {
        step: "tool_call",
        detail: { tool: "bash", tool_call_id: "t2" },
      }),
    );

    const failed = view.apply(
      named("node_progress", "analysis", {
        step: "tool_result",
        detail: { tool: "read_file", tool_call_id: "t1", result: { status: "error" } },
      }),
    );
    view.apply(
      named("node_progress", "analysis", {
        step: "tool_result",
        detail: { tool: "bash", tool_call_id: "t2", result: { status: "ok" } },
      }),
    );

    expect(failed.changed).toBe(true);
    expect(view.snapshot().filter((item) => item.type === "activity")).toEqual([
      expect.objectContaining({ activity: "read_file", status: "failed" }),
      expect.objectContaining({ activity: "bash", status: "ok" }),
    ]);
  });

  it("settles a call by the status the endpoint reports beside its result", () => {
    const view = new StreamView();
    view.apply(named("node_dispatched", "analysis"));
    view.apply(named("node_progress", "analysis", { step: "tool_call", detail: { tool: "read_file" } }));
    view.apply(
      named("node_progress", "analysis", {
        step: "tool_result",
        detail: { tool: "read_file", status: "error", result: { content: [] } },
      }),
    );

    expect(view.snapshot().filter((item) => item.type === "activity")).toEqual([
      expect.objectContaining({ activity: "read_file", status: "failed" }),
    ]);
  });

  it("settles a call failed from a journal written before the status field", () => {
    // The endpoint canonicalises an Elixir `{:error, reason}` as an atom-tagged tuple; a journal
    // recorded then replays that shape, while a current server reports `status`.
    const view = new StreamView();
    view.apply(named("node_dispatched", "analysis"));
    view.apply(named("node_progress", "analysis", { step: "tool_call", detail: { tool: "bash" } }));
    view.apply(
      named("node_progress", "analysis", {
        step: "tool_result",
        detail: { tool: "bash", result: { _tag: "error", value: "unknown_tool" } },
      }),
    );

    expect(view.snapshot().filter((item) => item.type === "activity")).toEqual([
      expect.objectContaining({ activity: "bash", status: "failed" }),
    ]);
  });
});

describe("progressLines", () => {
  it("shows one status line per node, one tool line, and the streamed text", () => {
    const items: WorkflowDisplayItem[] = [
      { type: "node-status", node: "analysis", status: "dispatched" },
      { type: "activity", node: "analysis", activity: "read_file" },
      { type: "text", node: "analysis", text: "Inspecting the repository" },
      { type: "node-status", node: "report", status: "failed" },
      { type: "text", node: null, text: "and a chunk naming no node" },
    ];

    expect(progressLines(items)).toEqual([
      "analysis dispatched",
      "  analysis tool read_file",
      "  Inspecting the repository",
      "\u2717 report failed",
      "  and a chunk naming no node",
    ]);
  });

  it("keeps a control sequence out of every line", () => {
    expect(progressLines([{ type: "text", node: null, text: "ok \u001b[?25l here" }])).toEqual(["  ok  here"]);
  });
});

describe("displayRows", () => {
  it("paints a node's state colour on its status row and its label, and its output as ordinary output", () => {
    const items: WorkflowDisplayItem[] = [
      { type: "node-status", node: "analysis", status: "dispatched" },
      { type: "activity", node: "analysis", activity: "read_file" },
      { type: "text", node: "analysis", text: "Inspecting the repository" },
      { type: "node-status", node: "report", status: "retry" },
      { type: "text", node: "report", text: "Reading it again" },
      { type: "node-status", node: "writer", status: "failed" },
      { type: "node-status", node: "index", status: "completed" },
    ];

    expect(displayRows(items, markingTheme)).toEqual([
      "accent:analysis dispatched",
      "accent:  analysis toolOutput:tool read_file",
      "accent:  analysis  toolOutput:Inspecting the repository",
      "warning:report retrying",
      "warning:  report  toolOutput:Reading it again",
      "error:\u2717 writer failed",
      "dim:\u2713 index completed",
    ]);
  });

  it("colours each visit's rows with the state that visit reported", () => {
    const items: WorkflowDisplayItem[] = [
      { type: "node-status", node: "analysis", status: "completed" },
      { type: "activity", node: "analysis", activity: "read_file" },
      { type: "node-status", node: "analysis", status: "failed" },
      { type: "activity", node: "analysis", activity: "bash" },
    ];

    expect(displayRows(items, markingTheme)).toEqual([
      "dim:\u2713 analysis completed",
      "dim:  analysis toolOutput:tool read_file",
      "error:\u2717 analysis failed",
      "error:  analysis toolOutput:tool bash",
    ]);
  });

  it("shows an entry that names no node unlabelled and in no node's colour", () => {
    expect(displayRows([{ type: "text", node: null, text: "a chunk naming no node" }], markingTheme)).toEqual([
      "toolOutput:  a chunk naming no node",
    ]);
  });

  it("keeps a control sequence out of the text it paints, and paints only what is left", () => {
    expect(displayRows([{ type: "text", node: null, text: "ok \u001b[31mhere" }], markingTheme)).toEqual([
      "toolOutput:  ok here",
    ]);
  });

  it("keeps a control sequence out of the node label it paints too", () => {
    expect(
      displayRows(
        [
          { type: "node-status", node: "anal\u001b[31msis", status: "completed" },
          { type: "text", node: "anal\u001b[31msis", text: "ok \u001b[?25lhere" },
        ],
        markingTheme,
      ),
    ).toEqual(["dim:\u2713 analsis completed", "dim:  analsis  toolOutput:ok here"]);
  });

  it("spells every entry as progressLines does, the view's text row naming its node as well", () => {
    const items: WorkflowDisplayItem[] = [
      { type: "node-status", node: "analysis", status: "dispatched" },
      { type: "activity", node: "analysis", activity: "read_file" },
      { type: "text", node: "analysis", text: "Inspecting the diff." },
      { type: "text", node: null, text: "a chunk naming no node" },
    ];
    const plain: Theme = { fg: (_color, text) => text, bg: (_color, text) => text, bold: (text) => text };

    expect(progressLines(items)).toEqual([
      "analysis dispatched",
      "  analysis tool read_file",
      "  Inspecting the diff.",
      "  a chunk naming no node",
    ]);
    expect(displayRows(items, plain)).toEqual([
      "analysis dispatched",
      "  analysis tool read_file",
      "  analysis  Inspecting the diff.",
      "  a chunk naming no node",
    ]);
  });
});

describe("detailRows", () => {
  it("shows a node's own row, then the call and the reply it made, in that order", () => {
    const items: WorkflowDisplayItem[] = [
      { type: "node-status", node: "analysis", status: "dispatched" },
      { type: "activity", node: "analysis", activity: "read_file" },
      { type: "text", node: "analysis", text: "Inspecting the diff." },
      { type: "node-status", node: "report", status: "completed" },
      { type: "text", node: "report", text: "Two findings." },
    ];

    expect(spelledRows(detailRows(items))).toEqual([
      { kind: "node", state: "dispatched", title: "analysis" },
      { kind: "tool", tool: "read_file" },
      { kind: "text", text: "Inspecting the diff." },
      { kind: "node", state: "completed", title: "\u2713 report" },
      { kind: "text", text: "Two findings." },
    ]);
  });

  it("gives an entry nothing can group a row of its own, naming its node on that row", () => {
    const items: WorkflowDisplayItem[] = [
      { type: "activity", node: "analysis", activity: "read_file" },
      { type: "text", node: null, text: "a chunk naming no node" },
    ];

    expect(spelledRows(detailRows(items))).toEqual([
      { kind: "entry", line: "  analysis tool read_file" },
      { kind: "entry", line: "  a chunk naming no node" },
    ]);
  });

  it("hands the renderer text with every control sequence already removed", () => {
    expect(spelledRows(detailRows([{ type: "node-status", node: "anal\u001b[31msis", status: "failed" }]))).toEqual([
      { kind: "node", state: "failed", title: "\u2717 analsis failed" },
    ]);
    expect(spelledRows(detailRows([{ type: "text", node: "anal\u001b[31msis", text: "ok \u001b[?25lhere" }]))).toEqual([
      { kind: "entry", line: "  analsis  ok here" },
    ]);
    expect(
      spelledRows(detailRows([{ type: "activity", node: "anal\u001b[31msis", activity: "read\u001b[?25l_file" }])),
    ).toEqual([{ kind: "entry", line: "  analsis tool read_file" }]);
    // Under a node's own row the same strings reach the surface as a reply and as a named call.
    expect(
      spelledRows(
        detailRows([
          { type: "node-status", node: "analysis", status: "completed" },
          { type: "text", node: "analysis", text: "ok \u001b[?25lhere" },
          { type: "activity", node: "analysis", activity: "read\u001b[?25l_file" },
        ]),
      ),
    ).toEqual([
      { kind: "node", state: "completed", title: "\u2713 analysis" },
      { kind: "text", text: "ok here" },
      { kind: "tool", tool: "read_file" },
    ]);
  });

  it("shows a transition the graph made as a line of its own, naming neither node as its source", () => {
    expect(
      spelledRows(
        detailRows([
          { type: "node-status", node: "analysis", status: "completed" },
          {
            type: "edge",
            node: null,
            from: "analysis",
            to: "report",
            condition: { predicate: "gate_failed", gate: "analysis", matched: false },
          },
        ]),
      ),
    ).toEqual([
      { kind: "node", state: "completed", title: "\u2713 analysis" },
      { kind: "entry", line: "  analysis \u2192 report (gate_failed(analysis) = false)" },
    ]);
  });
});

describe("a graph transition the engine recorded", () => {
  it("shows the traversal the captured journal recorded, where it happened", () => {
    const view = new StreamView();

    const completed = frames(frameOf(recorded("replay-completed.sse"), "node_complete"));
    for (const each of completed) view.apply(each);
    const effects = frames(edgeFrame()).map((each) => view.apply(each));

    expect(effects, "a transition is a change to show, and no node's lifecycle").toEqual([
      { lifecycle: false, reconcile: false, changed: true },
    ]);
    expect(spelled(view.snapshot())).toEqual([
      { type: "node-status", node: "analysis", status: "completed" },
      { type: "text", node: "analysis", text: RECORDED.nodeResult },
      { type: "edge", node: null, from: "analysis", to: "report", condition: null },
    ]);
  });

  it.for(["gate_passed", "gate_failed"])(
    "names the %s predicate the graph authored, and the verdict on that predicate",
    (predicate) => {
      const view = new StreamView();

      for (const each of frames(edgeFrame({ type: predicate, gate: "analysis" }))) view.apply(each);

      // The captured frame's `condition_result` is the authored predicate's own boolean, never the gate
      // node's verdict: for `gate_failed` it is true precisely when that verdict was false.
      expect(spelled(view.snapshot())).toEqual([
        {
          type: "edge",
          node: null,
          from: "analysis",
          to: "report",
          condition: { predicate, gate: "analysis", matched: true },
        },
      ]);
      expect(progressLines(view.snapshot())).toEqual([`  analysis \u2192 report (${predicate}(analysis) = true)`]);
    },
  );

  it("names the gate, and no verdict, for a condition that authored no predicate", () => {
    const view = new StreamView();

    for (const each of frames(edgeFrame({ gate: "analysis" }))) view.apply(each);

    // With no predicate to attribute it to, nothing here can say what was decided or about whom.
    expect(spelled(view.snapshot())).toEqual([
      {
        type: "edge",
        node: null,
        from: "analysis",
        to: "report",
        condition: { predicate: null, gate: "analysis", matched: true },
      },
    ]);
    expect(progressLines(view.snapshot())).toEqual(["  analysis \u2192 report (gate analysis)"]);
  });

  it("states no condition for a predicate that names no gate node", () => {
    const view = new StreamView();

    const gated = edgeFrame({ type: "expression", expr: 'node_results["analysis"].status == "ready"' });
    for (const each of frames(gated)) view.apply(each);

    expect(spelled(view.snapshot())).toEqual([
      { type: "edge", node: null, from: "analysis", to: "report", condition: null },
    ]);
    expect(progressLines(view.snapshot())).toEqual(["  analysis \u2192 report"]);
  });

  it("names no traversal, and shows nothing, for an edge frame that names no pair of nodes", () => {
    const view = new StreamView();

    const effect = view.apply(frame("edge_evaluated", JSON.stringify({ condition_result: true })));

    expect(effect).toEqual({ lifecycle: false, reconcile: false, changed: false });
    expect(spelled(view.snapshot())).toEqual([]);
  });

  it("names no node of the run, so a later unnamed chunk stays on the node that had it", () => {
    const view = new StreamView();
    view.apply(named("node_dispatched", "analysis"));

    for (const each of frames(edgeFrame() + textFrame(RECORDED.chunkText))) view.apply(each);

    // The transition is the graph's own step, so it sits where it arrived, and the node's later text
    // stays under that node's row.
    expect(spelled(view.snapshot())).toEqual([
      { type: "node-status", node: "analysis", status: "dispatched" },
      { type: "text", node: "analysis", text: RECORDED.chunkText },
      { type: "edge", node: null, from: "analysis", to: "report", condition: null },
    ]);
  });
});

describe("a node's traffic, in the order it arrived", () => {
  /** Captured progress frames as the parser hands them over, in the order a run delivered them. */
  const run = (view: StreamView, ...texts: string[]): void => {
    for (const each of frames(texts.join(""))) view.apply(each);
  };
  const call = (tool: string): string => progressFrame("tool-call", tool);
  const result = (): string => progressFrame("tool-result");
  const chunked = (text: string): string => progressFrame("text-delta", text);

  it("shows one entry for every call the node made, a repeated tool included", () => {
    const view = new StreamView();

    run(view, DISPATCH, call(RECORDED.toolName), call("bash"), call(RECORDED.toolName));

    expect(spelled(view.snapshot())).toEqual([
      { type: "node-status", node: "analysis", status: "dispatched" },
      { type: "activity", node: "analysis", activity: RECORDED.toolName, args: { path: RECORDED.toolPath } },
      { type: "activity", node: "analysis", activity: "bash", args: { path: RECORDED.toolPath } },
      { type: "activity", node: "analysis", activity: RECORDED.toolName, args: { path: RECORDED.toolPath } },
    ]);
  });

  it("settles the call's own entry instead of adding a second one", () => {
    const view = new StreamView();
    run(view, DISPATCH, call(RECORDED.toolName));

    const effects = frames(result()).map((each) => view.apply(each));

    expect(effects, "a result is not a second call").toEqual([{ lifecycle: false, reconcile: false, changed: true }]);
    expect(spelled(view.snapshot())).toEqual([
      { type: "node-status", node: "analysis", status: "dispatched" },
      {
        type: "activity",
        node: "analysis",
        activity: RECORDED.toolName,
        args: { path: RECORDED.toolPath },
        status: "ok",
      },
    ]);
  });

  it("sits a call between the text turns around it, and stitches no text across it", () => {
    const view = new StreamView();

    run(view, DISPATCH, chunked("Reading the diff "), call(RECORDED.toolName), chunked("Writing the report."));

    expect(spelled(view.snapshot())).toEqual([
      { type: "node-status", node: "analysis", status: "dispatched" },
      { type: "text", node: "analysis", text: "Reading the diff " },
      { type: "activity", node: "analysis", activity: RECORDED.toolName, args: { path: RECORDED.toolPath } },
      { type: "text", node: "analysis", text: "Writing the report." },
    ]);
  });

  it("renders a compaction step as one concise metadata-only note", () => {
    const view = new StreamView();
    run(view, DISPATCH);

    const frame = named("node_progress", "analysis", {
      step: "compaction",
      detail: {
        compacted: 12,
        from_seq: 1,
        summary_bytes: 4312,
        max_tokens: 40000,
        reason: "max_messages",
        summary: "never show this",
      },
    });

    expect(view.apply(frame)).toEqual({ lifecycle: false, reconcile: false, changed: true });
    expect(progressLines(view.snapshot())).toEqual([
      "analysis dispatched",
      "  analysis compacted 12 messages (from #1, 4312 bytes, max 40000 tokens, max_messages)",
    ]);
  });

  it("shows no note for a compaction frame without a usable count", () => {
    const view = new StreamView();
    run(view, DISPATCH);

    const effects = [
      named("node_progress", "analysis", { step: "compaction", detail: { from_seq: 1 } }),
      named("node_progress", "analysis", { step: "compaction", detail: { compacted: "12" } }),
    ].map((each) => view.apply(each));

    expect(effects).toEqual([
      { lifecycle: false, reconcile: false, changed: false },
      { lifecycle: false, reconcile: false, changed: false },
    ]);
    expect(progressLines(view.snapshot())).toEqual(["analysis dispatched"]);
  });

  it("keeps the calls of a captured progress stream between the turns they sit in", () => {
    const view = new StreamView();

    run(view, recorded("node-progress-frames.sse"));

    expect(progressLines(view.snapshot())).toEqual([
      `  ${RECORDED.internalText}`,
      `  analysis tool ${RECORDED.toolName}`,
      `  ${RECORDED.fullTurnText}`,
    ]);
  });
});

describe("the same node observed twice", () => {
  const call = (tool: string): string => progressFrame("tool-call", tool);

  /** Captured bytes and built frames, in the order a run delivered them. */
  const deliver = (view: StreamView, ...wire: (string | SseFrame)[]): void => {
    for (const each of wire) {
      if (typeof each === "string") for (const one of frames(each)) view.apply(one);
      else view.apply(each);
    }
  };

  it.for([
    { again: "node_dispatched", state: "dispatched", title: "analysis" },
    { again: "node_retry", state: "retry", title: "analysis retrying" },
  ] as const)(
    "gives a node dispatched or retried again its own section, after the traffic it came back from",
    ({ again, state, title }) => {
      const view = new StreamView();

      deliver(
        view,
        named("node_dispatched", "analysis"),
        call("read_file"),
        named(again, "analysis"),
        call("bash"),
        edgeFrame(),
      );

      expect(spelled(view.snapshot())).toEqual([
        { type: "node-status", node: "analysis", status: "dispatched" },
        { type: "activity", node: "analysis", activity: "read_file", args: { path: RECORDED.toolPath } },
        { type: "node-status", node: "analysis", status: state },
        { type: "activity", node: "analysis", activity: "bash", args: { path: RECORDED.toolPath } },
        { type: "edge", node: null, from: "analysis", to: "report", condition: null },
      ]);
      expect(spelledRows(detailRows(view.snapshot()))).toEqual([
        { kind: "node", state: "dispatched", title: "analysis" },
        { kind: "tool", tool: "read_file", args: { path: RECORDED.toolPath } },
        { kind: "node", state, title },
        { kind: "tool", tool: "bash", args: { path: RECORDED.toolPath } },
        { kind: "entry", line: "  analysis \u2192 report" },
      ]);
    },
  );

  it("keeps the server's attempt on every visit, including the first", () => {
    const view = new StreamView();

    deliver(
      view,
      named("node_dispatched", "build", { attempt: 1 }),
      named("node_retry", "build", { attempt: 1 }),
      named("node_dispatched", "build", { attempt: 2 }),
      named("node_retry", "build", { attempt: 2 }),
      named("node_dispatched", "build", { attempt: 3 }),
    );

    expect(view.snapshot().flatMap((item) => (item.type === "node-status" ? [item.attempt] : []))).toEqual([
      1, 1, 2, 2, 3,
    ]);
  });

  it("keeps traffic that arrived before the node's first dispatch in that dispatch's section", () => {
    const view = new StreamView();

    deliver(view, call("read_file"), named("node_dispatched", "analysis"), call("bash"));

    // Traffic outrunning the lifecycle frame is the out-of-order case, not a second visit: the node has
    // reported no state yet, so the dispatch reports its state on the section that traffic arrived in.
    expect(spelledRows(detailRows(view.snapshot()))).toEqual([
      { kind: "node", state: "dispatched", title: "analysis" },
      { kind: "tool", tool: "read_file", args: { path: RECORDED.toolPath } },
      { kind: "tool", tool: "bash", args: { path: RECORDED.toolPath } },
    ]);
  });
});

describe("a run whose graph calls a definition", () => {
  /** Captured bytes and built frames, in the order a run delivered them. */
  const deliver = (view: StreamView, ...wire: (string | SseFrame)[]): void => {
    for (const each of wire) {
      if (typeof each === "string") for (const one of frames(each)) view.apply(one);
      else view.apply(each);
    }
  };

  /** A captured progress frame for one node of a composed run, stamped with the visit it was made in. */
  const step = (name: ProgressStep, address: string, visit: FrameVisit): SseFrame =>
    frames(addressed(progressFrame(name, undefined, address), address, visit))[0]!;

  it("places a visit made inside a call in that call's own section", () => {
    const view = new StreamView();

    deliver(
      view,
      named("node_dispatched", "build"),
      step("tool-call", "build.review", { scope: "build", dispatch: 7 }),
      named("node_complete", "build.review"),
      named("node_complete", "build"),
    );

    // The call's own visit is the section every visit made inside it names. A node's row keeps the key
    // through its own completion, because it is the same visit the call is being shown for.
    expect(spelled(view.snapshot())).toEqual([
      { type: "node-status", node: "build", status: "completed", sectionId: 0 },
      { type: "node-status", node: "build.review", status: "completed", section: 0 },
      {
        type: "activity",
        node: "build.review",
        activity: RECORDED.toolName,
        args: { path: RECORDED.toolPath },
        section: 0,
      },
    ]);
  });
  it("adds nothing to a flat run's entries, not even the dispatch number a root frame stamps", () => {
    const view = new StreamView();

    deliver(
      view,
      named("node_dispatched", "analysis"),
      step("tool-call", "analysis", { dispatch: 3 }),
      named("node_complete", "analysis"),
    );

    // A root frame stamps its own visit number and no scope, and a visit number says nothing this view
    // renders: a run that never named a call shows exactly the entries it showed before the key existed.
    // Strictly, so a key the run leaves unset cannot ride along as `undefined` and still pass.
    expect(spelled(view.snapshot())).toStrictEqual([
      { type: "node-status", node: "analysis", status: "completed" },
      { type: "activity", node: "analysis", activity: RECORDED.toolName, args: { path: RECORDED.toolPath } },
    ]);
  });

  it("leaves a run's shape to the frames that name a node, not to one naming only a scope", () => {
    const view = new StreamView();

    deliver(
      view,
      named("node_dispatched", "analysis"),
      // A payload naming a scope and no node is no frame this contract produces: `node_progress_payload/1`
      // matches on `node_id` and `step` and derives `scope` from that address. It is here for the view's
      // own rule, that a frame naming no node decides nothing about the run it arrives in.
      frame("node_progress", JSON.stringify({ scope: "analysis" })),
      chunk("Inspecting the repository"),
    );

    // The run named no call, so it is a flat run: the nameless chunk after that frame still belongs to the
    // node that named itself, and no entry carries a section key.
    expect(spelled(view.snapshot())).toStrictEqual([
      { type: "node-status", node: "analysis", status: "dispatched" },
      { type: "text", node: "analysis", text: "Inspecting the repository" },
    ]);
  });

  it("shows one row for a composed turn the stream delivered unnamed as well as named", () => {
    const view = new StreamView();

    deliver(
      view,
      named("node_dispatched", "build"),
      named("node_dispatched", "build.review"),
      // The three surfaces one streaming turn reaches this connection on, in the order the producer
      // writes them (`SessionExecutor.deliver_content_delta` then the turn's completion): the unnamed
      // chunk, the coalesced delta batch, the turn's whole text.
      chunk(RECORDED.chunkText),
      step("text-delta", "build.review", { scope: "build", dispatch: 7 }),
      step("full-turn", "build.review", { scope: "build", dispatch: 7 }),
    );

    // The two scoped frames name the node the turn belongs to and carry its text at two granularities,
    // which is one turn shown once. The unnamed chunk carries no node and no scope, and says nothing the
    // named frames do not, so it adds no second row of the same reply.
    expect(spelled(view.snapshot())).toEqual([
      { type: "node-status", node: "build", status: "dispatched", sectionId: 0 },
      { type: "node-status", node: "build.review", status: "dispatched", section: 0 },
      { type: "text", node: "build.review", text: RECORDED.fullTurnText, section: 0 },
    ]);
  });

  it("keeps a composed run's unnamed chunks out of its rows, however far apart they arrive", () => {
    const view = new StreamView();

    deliver(
      view,
      named("node_dispatched", "build"),
      named("node_dispatched", "build.review"),
      chunk("alpha"),
      step("tool-call", "build.review", { scope: "build", dispatch: 7 }),
      chunk("beta"),
      named("node_dispatched", "analysis"),
      chunk("gamma"),
    );

    // Three deliveries of nameless text, spread over both scopes the run has in play: none of them is
    // shown, and none of them is joined with another into one row sitting where the first arrived.
    // The run's own graph keeps its own rows, named by the frames that name it.
    expect(spelled(view.snapshot())).toEqual([
      { type: "node-status", node: "build", status: "dispatched", sectionId: 0 },
      { type: "node-status", node: "build.review", status: "dispatched", section: 0 },
      {
        type: "activity",
        node: "build.review",
        activity: RECORDED.toolName,
        args: { path: RECORDED.toolPath },
        section: 0,
      },
      { type: "node-status", node: "analysis", status: "dispatched" },
    ]);
  });
  it("shows a call as one section holding the visits made inside it", () => {
    const view = new StreamView();

    deliver(
      view,
      named("node_dispatched", "build"),
      named("node_dispatched", "build.review"),
      step("tool-call", "build.review", { scope: "build", dispatch: 7 }),
      step("full-turn", "build.review", { scope: "build", dispatch: 7 }),
      named("node_complete", "build.review"),
      named("node_complete", "build"),
    );

    expect(spelledRows(detailRows(view.snapshot()))).toEqual([
      { kind: "call", state: "completed", title: "\u2713 build" },
      { kind: "node", state: "completed", title: "\u2713 build.review" },
      { kind: "tool", tool: RECORDED.toolName, args: { path: RECORDED.toolPath } },
      { kind: "text", text: RECORDED.fullTurnText },
    ]);
  });

  it("hides the visits inside a call while the reader keeps the run's rows folded", () => {
    const view = new StreamView();

    deliver(
      view,
      named("node_dispatched", "build"),
      named("node_dispatched", "build.review"),
      step("full-turn", "build.review", { scope: "build", dispatch: 7 }),
      named("node_complete", "build.review"),
      named("node_complete", "build", { result: { status: "ok", value: { text: RECORDED.nodeResult } } }),
    );
    const items = view.snapshot();

    // The answer a call came back with is the call's own row, not a row of the child run: the fold hides
    // the visits inside the call and keeps that answer. Since the fold is pi's default, the header is what
    // tells the reader what is behind it.
    expect(spelledRows(detailRows(items, { expanded: false }))).toEqual([
      { kind: "call", state: "completed", title: "\u2713 build (2 hidden)" },
      { kind: "text", text: RECORDED.nodeResult },
    ]);
    expect(spelledRows(detailRows(items, { expanded: true }))).toEqual([
      { kind: "call", state: "completed", title: "\u2713 build" },
      { kind: "node", state: "completed", title: "\u2713 build.review" },
      { kind: "text", text: RECORDED.fullTurnText },
      { kind: "text", text: RECORDED.nodeResult },
    ]);
  });

  it("gathers a call's visits into its section when the run delivered them apart", () => {
    const view = new StreamView();

    deliver(
      view,
      named("node_dispatched", "build"),
      named("node_dispatched", "build.review"),
      step("tool-call", "build.review", { scope: "build", dispatch: 7 }),
      named("node_dispatched", "analysis"),
      step("full-turn", "analysis", { dispatch: 8 }),
      named("node_dispatched", "build.fix"),
      step("tool-call", "build.fix", { scope: "build", dispatch: 9 }),
    );

    // The two visits inside `build` arrived on either side of the root graph's own node. They belong to
    // the call by address, so they sit in its section together and the root node stays outside it.
    expect(spelledRows(detailRows(view.snapshot()))).toEqual([
      { kind: "call", state: "dispatched", title: "build" },
      { kind: "node", state: "dispatched", title: "build.review" },
      { kind: "tool", tool: RECORDED.toolName, args: { path: RECORDED.toolPath } },
      { kind: "node", state: "dispatched", title: "build.fix" },
      { kind: "tool", tool: RECORDED.toolName, args: { path: RECORDED.toolPath } },
      { kind: "node", state: "dispatched", title: "analysis" },
      { kind: "text", text: RECORDED.fullTurnText },
    ]);
    expect(spelledRows(detailRows(view.snapshot(), { expanded: false }))).toEqual([
      { kind: "call", state: "dispatched", title: "build (4 hidden)" },
      { kind: "node", state: "dispatched", title: "analysis" },
      { kind: "text", text: RECORDED.fullTurnText },
    ]);
  });

  it("keeps a loop's two visits to one call as two sections, each holding its own inner visit", () => {
    const view = new StreamView();

    deliver(
      view,
      named("node_dispatched", "build"),
      named("node_dispatched", "build.review"),
      step("tool-call", "build.review", { scope: "build", dispatch: 7 }),
      named("node_complete", "build.review"),
      named("node_complete", "build"),
      named("node_dispatched", "build"),
      named("node_dispatched", "build.review"),
      step("tool-call", "build.review", { scope: "build", dispatch: 12 }),
    );

    // The second visit to `build.review` belongs to the second visit to `build`: the section is one call
    // visit, not one address, so a loop shows one section per round it made.
    expect(spelledRows(detailRows(view.snapshot()))).toEqual([
      { kind: "call", state: "completed", title: "\u2713 build" },
      { kind: "node", state: "completed", title: "\u2713 build.review" },
      { kind: "tool", tool: RECORDED.toolName, args: { path: RECORDED.toolPath } },
      { kind: "call", state: "dispatched", title: "build" },
      { kind: "node", state: "dispatched", title: "build.review" },
      { kind: "tool", tool: RECORDED.toolName, args: { path: RECORDED.toolPath } },
    ]);
  });

  it("keeps a composed call's retry attempt on the server's visits", () => {
    const view = new StreamView();

    deliver(
      view,
      named("node_dispatched", "build", { attempt: 1 }),
      named("node_retry", "build", { attempt: 1 }),
      named("node_dispatched", "build", { attempt: 2 }),
      named("node_dispatched", "build.review", { attempt: 2 }),
    );

    expect(view.snapshot().flatMap((item) => (item.type === "node-status" ? [item.attempt] : []))).toEqual([
      1, 1, 2, 2,
    ]);
  });

  it("gives two calls of one definition one section each", () => {
    const view = new StreamView();

    deliver(
      view,
      named("node_dispatched", "build"),
      named("node_dispatched", "build.review"),
      step("tool-call", "build.review", { scope: "build", dispatch: 4 }),
      named("node_dispatched", "rebuild"),
      named("node_dispatched", "rebuild.review"),
      step("tool-call", "rebuild.review", { scope: "rebuild", dispatch: 6 }),
    );

    // Both calls run the same definition and their inner nodes are both named `review`. The address keeps
    // them apart: these are visits inside two different sections.
    expect(spelledRows(detailRows(view.snapshot()))).toEqual([
      { kind: "call", state: "dispatched", title: "build" },
      { kind: "node", state: "dispatched", title: "build.review" },
      { kind: "tool", tool: RECORDED.toolName, args: { path: RECORDED.toolPath } },
      { kind: "call", state: "dispatched", title: "rebuild" },
      { kind: "node", state: "dispatched", title: "rebuild.review" },
      { kind: "tool", tool: RECORDED.toolName, args: { path: RECORDED.toolPath } },
    ]);
  });

  it("leaves a transition the graph made outside the section of the call it reached mid-way through", () => {
    const view = new StreamView();

    deliver(
      view,
      named("node_dispatched", "build"),
      named("node_dispatched", "build.review"),
      edgeFrame(),
      step("tool-call", "build.review", { scope: "build", dispatch: 7 }),
    );

    // The transition names no node and no scope, so nothing says whose graph it belongs to: it keeps
    // today's row, shown among the run's own rows rather than guessed into the call around it.
    expect(spelledRows(detailRows(view.snapshot()))).toEqual([
      { kind: "call", state: "dispatched", title: "build" },
      { kind: "node", state: "dispatched", title: "build.review" },
      { kind: "tool", tool: RECORDED.toolName, args: { path: RECORDED.toolPath } },
      { kind: "entry", line: "  analysis \u2192 report" },
    ]);
  });

  it("nests the section of a call made inside another call", () => {
    const view = new StreamView();

    deliver(
      view,
      named("node_dispatched", "build"),
      named("node_dispatched", "build.review"),
      named("node_dispatched", "build.review.judge"),
      step("tool-call", "build.review.judge", { scope: "build.review", dispatch: 9 }),
    );

    // `build.review` is a call too, so it opens its own section inside `build`'s, and folding the outer
    // call hides the whole tree below it: the count says how many rows are behind that one header.
    const nested = [
      { kind: "call", state: "dispatched", title: "build" },
      { kind: "call", state: "dispatched", title: "build.review" },
      { kind: "node", state: "dispatched", title: "build.review.judge" },
      { kind: "tool", tool: RECORDED.toolName, args: { path: RECORDED.toolPath } },
    ];

    expect(spelledRows(detailRows(view.snapshot()))).toEqual(nested);
    expect(spelledRows(detailRows(view.snapshot(), { expanded: false }))).toEqual([
      { kind: "call", state: "dispatched", title: "build (3 hidden)" },
    ]);
  });

  it("keeps separate visits to the same call as separate sections", () => {
    const items: WorkflowDisplayItem[] = [
      { type: "node-status", node: "build.simplify", status: "completed", attempt: 1, visit: 7, sectionId: 0 },
      { type: "node-status", node: "build.simplify", status: "completed", attempt: 2, visit: 8, sectionId: 1 },
    ];

    const sections = detailRows(items).map((row) => (row.kind === "call" ? row.id : row.kind));
    expect(sections).toEqual(["visit-7", "visit-8"]);
  });

  it("shows one header when a call's status is delivered twice for the same visit", () => {
    const items: WorkflowDisplayItem[] = [
      { type: "node-status", node: "build.simplify", status: "completed", attempt: 1, visit: 7, sectionId: 0 },
      { type: "node-status", node: "build.simplify", status: "completed", attempt: 1, visit: 7, sectionId: 0 },
    ];

    const sections = detailRows(items).map((row) => (row.kind === "call" ? row.id : row.kind));
    expect(sections).toEqual(["visit-7"]);
  });

  it("leaves a flat run's rows exactly as they were, with the fold open or shut", () => {
    const view = new StreamView();

    deliver(
      view,
      named("node_dispatched", "analysis"),
      step("tool-call", "analysis", { dispatch: 4 }),
      step("full-turn", "analysis", { dispatch: 4 }),
      named("node_complete", "analysis"),
    );
    const items = view.snapshot();

    // Nothing opened a section, so there is no section to name and nothing for the fold to hide, and no
    // row carries a key a section would be gathered by.
    expect(spelledRows(detailRows(items, { expanded: false }))).toEqual(spelledRows(detailRows(items)));
    expect(spelledRows(detailRows(items))).toStrictEqual([
      { kind: "node", state: "completed", title: "\u2713 analysis" },
      { kind: "tool", tool: RECORDED.toolName, args: { path: RECORDED.toolPath } },
      { kind: "text", text: RECORDED.fullTurnText },
    ]);
  });
});

it("leaves an open turn unchanged by empty or shadowed frames and keeps repeated text from a later turn", () => {
  const view = new StreamView();
  const fullTurn = (text: string) => named("node_progress", "analysis", { step: "assistant_turn", detail: { text } });
  const shadow = named("node_progress", "analysis", {
    step: "llm_delta",
    detail: { kind: "text", fragment: "shadowed delta" },
  });

  const frames = [fullTurn("Done"), chunk("pending"), shadow, fullTurn(""), fullTurn("pending"), fullTurn("Done")];
  expect(frames.map((frame) => view.apply(frame).changed)).toEqual([true, true, false, false, false, true]);
  expect(spelled(view.snapshot())).toEqual([
    { type: "text", node: "analysis", text: "Done" },
    { type: "text", node: "analysis", text: "pending" },
    { type: "text", node: "analysis", text: "Done" },
  ]);
});

describe("a node's completion", () => {
  it("shows the text the node completed with as that node's own entry", () => {
    const view = new StreamView();
    view.apply(named("node_dispatched", "analysis"));

    view.apply(named("node_complete", "analysis", { result: { status: "ok", value: { text: "Inspected 12 files" } } }));

    expect(spelled(view.snapshot())).toEqual([
      { type: "node-status", node: "analysis", status: "completed" },
      { type: "text", node: "analysis", text: "Inspected 12 files" },
    ]);
  });

  it("shows each node's completed text from the captured journal replay", () => {
    const view = new StreamView();

    for (const frame of frames(recorded("replay-completed.sse"))) view.apply(frame);

    expect(progressLines(view.snapshot())).toEqual([
      "\u2713 analysis completed",
      "  Inspected 12 files",
      "  analysis \u2192 report",
      "\u2713 report completed",
      "  Report written",
    ]);
  });

  it("adds nothing for a node that already delivered text", () => {
    const view = new StreamView();
    view.apply(named("node_dispatched", "analysis"));
    view.apply(named("node_progress", "analysis", { step: "llm_response", detail: { text: "Inspecting the diff." } }));

    view.apply(named("node_complete", "analysis", { result: { status: "ok", value: { text: "Inspected 12 files" } } }));

    expect(spelled(view.snapshot())).toEqual([
      { type: "node-status", node: "analysis", status: "completed" },
      { type: "text", node: "analysis", text: "Inspecting the diff." },
    ]);
  });

  it.for([{}, { result: "Inspected 12 files" }, { result: { status: "ok" } }, { result: { value: 7 } }])(
    "declares no text for a completion whose payload carries %j",
    (payload) => {
      const view = new StreamView();
      view.apply(named("node_dispatched", "analysis"));

      view.apply(named("node_complete", "analysis", payload));

      expect(spelled(view.snapshot())).toEqual([{ type: "node-status", node: "analysis", status: "completed" }]);
    },
  );
});

// A lookup on a plain object also matches what Object.prototype carries, so the first four names are
// frames a newer producer can send that a `LIFECYCLE[name]`-style lookup cannot tell from a known one.
// The last is an ordinary name from a producer this view has not been taught.
const UNKNOWN_NAMES = ["constructor", "toString", "__proto__", "hasOwnProperty", "node_interrupted"];

describe("a frame whose name this view does not know", () => {
  it.for(UNKNOWN_NAMES)("reports %s as no lifecycle, no read and no change", (name) => {
    const view = new StreamView();

    expect(view.apply(named(name, "analysis"))).toEqual({ lifecycle: false, reconcile: false, changed: false });
  });

  it.for(UNKNOWN_NAMES)("shows nothing for the frame named %s", (name) => {
    const view = new StreamView();
    view.apply(named("node_dispatched", "analysis"));

    view.apply(named(name, "analysis", { reason: "paused" }));

    expect(progressLines(view.snapshot())).toEqual(["analysis dispatched"]);
  });

  it("leaves a later unnamed chunk on the node the last known frame named", () => {
    const view = new StreamView();
    view.apply(named("node_dispatched", "analysis"));
    view.apply(chunk("Inspecting the "));

    view.apply(named("node_interrupted", "foreign-node"));
    view.apply(chunk("diff."));

    expect(spelled(view.snapshot())).toEqual([
      { type: "node-status", node: "analysis", status: "dispatched" },
      { type: "text", node: "analysis", text: "Inspecting the diff." },
    ]);
  });

  it("shows the lines of a known-frame stream when unknown frames arrive among them", () => {
    // The turn's boundary frame precedes the call it made, the order the producer emits them in.
    const known = [
      named("node_dispatched", "analysis"),
      chunk("Inspecting the "),
      named("node_progress", "analysis", { step: "llm_response", detail: { text: "Inspecting the diff." } }),
      named("node_progress", "analysis", { step: "tool_call", detail: { tool: "read_file" } }),
      named("node_complete", "analysis"),
      named("workflow_engine_finished", "analysis"),
    ];
    // A name before the first lifecycle frame, between known frames, and after the terminal frame.
    const mixed = [
      named("node_interrupted", "watcher"),
      known[0]!,
      named("toString", "watcher"),
      known[1]!,
      named("__proto__", "watcher"),
      known[2]!,
      named("hasOwnProperty", "watcher"),
      known[3]!,
      known[4]!,
      known[5]!,
      named("constructor", "watcher"),
    ];
    const shown = (frames: SseFrame[]): string[] => {
      const view = new StreamView();
      for (const each of frames) view.apply(each);
      return progressLines(view.snapshot());
    };

    expect(shown(known)).toEqual(["\u2713 analysis completed", "  Inspecting the diff.", "  analysis tool read_file"]);
    expect(shown(mixed)).toEqual(["\u2713 analysis completed", "  Inspecting the diff.", "  analysis tool read_file"]);
  });
});

describe("a frame whose name this view knows", () => {
  it("still reports the effect every known frame carries", () => {
    const view = new StreamView();
    const frames = [
      named("node_dispatched", "analysis"),
      named("node_progress", "analysis", { step: "tool_call", detail: { tool: "read_file" } }),
      chunk("Inspecting the repository"),
      named("node_complete", "analysis"),
      named("workflow_engine_finished", "analysis"),
      named("reconnect", "analysis", { reason: "max_duration" }),
    ];

    const effects = frames.map((each) => view.apply(each));

    expect(effects).toEqual([
      { lifecycle: true, reconcile: false, changed: true },
      { lifecycle: false, reconcile: false, changed: true },
      { lifecycle: false, reconcile: false, changed: true },
      { lifecycle: true, reconcile: false, changed: true },
      { lifecycle: false, reconcile: true, changed: false },
      { lifecycle: false, reconcile: true, changed: false },
    ]);
  });
});

// A frame that only means "this connection is over, read GET" carries the run's terminal payload, and
// a node named inside that payload is no reason to move the channel unnamed text belongs to.
describe("a frame that only asks for the authoritative read", () => {
  it.for(["workflow_engine_finished", "workflow_failed", "reconnect"] as const)(
    "names no node and changes no display state for %s",
    (event) => {
      const view = new StreamView();
      view.apply(named("node_dispatched", "analysis"));
      view.apply(chunk("Inspecting the "));

      const effect = view.apply(named(event, "foreign-node", { result: "The declared output" }));
      view.apply(chunk("diff."));

      expect(effect).toEqual({ lifecycle: false, reconcile: true, changed: false });
      expect(progressLines(view.snapshot())).toEqual(["analysis dispatched", "  Inspecting the diff."]);
    },
  );
});
