/**
 * stream-view.test.ts — What a frame does to one connection's display state (`apply`, `snapshot`)
 * and the lines that state becomes (`progressLines`, `displayRows`, `detailRows`), which is what a
 * tool call and a run's details view show. Which channel of a node's text is shown, and what a
 * replayed journal sets, is pinned through the client.
 */
import { describe, expect, it } from "vite-plus/test";
import { detailRows, displayRows, progressLines, StreamView } from "../../src/workflows/stream-view.js";
import type { WorkflowDisplayItem } from "../../src/workflows/stream-view.js";
import { SseParser, type SseFrame } from "../../src/workflows/sse.js";
import type { Theme } from "../../src/ui/types.js";
import { DISPATCH, edgeFrame, frameOf, progressFrame, recorded, RECORDED, textFrame } from "./fixtures.js";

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
      "\u25b6 analysis dispatched",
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
      "accent:\u25b6 analysis dispatched",
      "accent:  analysis toolOutput:tool read_file",
      "accent:  analysis  toolOutput:Inspecting the repository",
      "warning:\u25b6 report retrying",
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
      "\u25b6 analysis dispatched",
      "  analysis tool read_file",
      "  Inspecting the diff.",
      "  a chunk naming no node",
    ]);
    expect(displayRows(items, plain)).toEqual([
      "\u25b6 analysis dispatched",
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

    expect(detailRows(items)).toEqual([
      { kind: "node", state: "dispatched", title: "\u25b6 analysis dispatched" },
      { kind: "tool", tool: "read_file" },
      { kind: "text", text: "Inspecting the diff." },
      { kind: "node", state: "completed", title: "\u2713 report completed" },
      { kind: "text", text: "Two findings." },
    ]);
  });

  it("gives an entry nothing can group a row of its own, naming its node on that row", () => {
    const items: WorkflowDisplayItem[] = [
      { type: "activity", node: "analysis", activity: "read_file" },
      { type: "text", node: null, text: "a chunk naming no node" },
    ];

    expect(detailRows(items)).toEqual([
      { kind: "entry", line: "  analysis tool read_file" },
      { kind: "entry", line: "  a chunk naming no node" },
    ]);
  });

  it("hands the renderer text with every control sequence already removed", () => {
    expect(detailRows([{ type: "node-status", node: "anal\u001b[31msis", status: "failed" }])).toEqual([
      { kind: "node", state: "failed", title: "\u2717 analsis failed" },
    ]);
    expect(detailRows([{ type: "text", node: "anal\u001b[31msis", text: "ok \u001b[?25lhere" }])).toEqual([
      { kind: "entry", line: "  analsis  ok here" },
    ]);
    expect(detailRows([{ type: "activity", node: "anal\u001b[31msis", activity: "read\u001b[?25l_file" }])).toEqual([
      { kind: "entry", line: "  analsis tool read_file" },
    ]);
    // Under a node's own row the same strings reach the surface as a reply and as a named call.
    expect(
      detailRows([
        { type: "node-status", node: "analysis", status: "completed" },
        { type: "text", node: "analysis", text: "ok \u001b[?25lhere" },
        { type: "activity", node: "analysis", activity: "read\u001b[?25l_file" },
      ]),
    ).toEqual([
      { kind: "node", state: "completed", title: "\u2713 analysis completed" },
      { kind: "text", text: "ok here" },
      { kind: "tool", tool: "read_file" },
    ]);
  });

  it("shows a transition the graph made as a line of its own, naming neither node as its source", () => {
    expect(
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
    ).toEqual([
      { kind: "node", state: "completed", title: "\u2713 analysis completed" },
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
    expect(view.snapshot()).toEqual([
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
      expect(view.snapshot()).toEqual([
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
    expect(view.snapshot()).toEqual([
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

    expect(view.snapshot()).toEqual([{ type: "edge", node: null, from: "analysis", to: "report", condition: null }]);
    expect(progressLines(view.snapshot())).toEqual(["  analysis \u2192 report"]);
  });

  it("names no traversal, and shows nothing, for an edge frame that names no pair of nodes", () => {
    const view = new StreamView();

    const effect = view.apply(frame("edge_evaluated", JSON.stringify({ condition_result: true })));

    expect(effect).toEqual({ lifecycle: false, reconcile: false, changed: false });
    expect(view.snapshot()).toEqual([]);
  });

  it("names no node of the run, so a later unnamed chunk stays on the node that had it", () => {
    const view = new StreamView();
    view.apply(named("node_dispatched", "analysis"));

    for (const each of frames(edgeFrame() + textFrame(RECORDED.chunkText))) view.apply(each);

    // The transition is the graph's own step, so it sits where it arrived, and the node's later text
    // stays under that node's row.
    expect(view.snapshot()).toEqual([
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

    expect(view.snapshot()).toEqual([
      { type: "node-status", node: "analysis", status: "dispatched" },
      { type: "activity", node: "analysis", activity: RECORDED.toolName },
      { type: "activity", node: "analysis", activity: "bash" },
      { type: "activity", node: "analysis", activity: RECORDED.toolName },
    ]);
  });

  it("adds no entry for a call's result, which names the same tool", () => {
    const view = new StreamView();
    run(view, DISPATCH, call(RECORDED.toolName));

    const effects = frames(result()).map((each) => view.apply(each));

    expect(effects, "a result is not a second call").toEqual([{ lifecycle: false, reconcile: false, changed: false }]);
    expect(view.snapshot()).toEqual([
      { type: "node-status", node: "analysis", status: "dispatched" },
      { type: "activity", node: "analysis", activity: RECORDED.toolName },
    ]);
  });

  it("sits a call between the text turns around it, and stitches no text across it", () => {
    const view = new StreamView();

    run(view, DISPATCH, chunked("Reading the diff "), call(RECORDED.toolName), chunked("Writing the report."));

    expect(view.snapshot()).toEqual([
      { type: "node-status", node: "analysis", status: "dispatched" },
      { type: "text", node: "analysis", text: "Reading the diff " },
      { type: "activity", node: "analysis", activity: RECORDED.toolName },
      { type: "text", node: "analysis", text: "Writing the report." },
    ]);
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
    { again: "node_dispatched", state: "dispatched", word: "dispatched" },
    { again: "node_retry", state: "retry", word: "retrying" },
  ] as const)(
    "gives a node dispatched or retried again its own section, after the traffic it came back from",
    ({ again, state, word }) => {
      const view = new StreamView();

      deliver(
        view,
        named("node_dispatched", "analysis"),
        call("read_file"),
        named(again, "analysis"),
        call("bash"),
        edgeFrame(),
      );

      expect(view.snapshot()).toEqual([
        { type: "node-status", node: "analysis", status: "dispatched" },
        { type: "activity", node: "analysis", activity: "read_file" },
        { type: "node-status", node: "analysis", status: state },
        { type: "activity", node: "analysis", activity: "bash" },
        { type: "edge", node: null, from: "analysis", to: "report", condition: null },
      ]);
      expect(detailRows(view.snapshot())).toEqual([
        { kind: "node", state: "dispatched", title: "\u25b6 analysis dispatched" },
        { kind: "tool", tool: "read_file" },
        { kind: "node", state, title: `\u25b6 analysis ${word}` },
        { kind: "tool", tool: "bash" },
        { kind: "entry", line: "  analysis \u2192 report" },
      ]);
    },
  );

  it("keeps traffic that arrived before the node's first dispatch in that dispatch's section", () => {
    const view = new StreamView();

    deliver(view, call("read_file"), named("node_dispatched", "analysis"), call("bash"));

    // Traffic outrunning the lifecycle frame is the out-of-order case, not a second visit: the node has
    // reported no state yet, so the dispatch reports its state on the section that traffic arrived in.
    expect(detailRows(view.snapshot())).toEqual([
      { kind: "node", state: "dispatched", title: "\u25b6 analysis dispatched" },
      { kind: "tool", tool: "read_file" },
      { kind: "tool", tool: "bash" },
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
  expect(view.snapshot()).toEqual([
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

    expect(view.snapshot()).toEqual([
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

    expect(view.snapshot()).toEqual([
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

      expect(view.snapshot()).toEqual([{ type: "node-status", node: "analysis", status: "completed" }]);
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

    expect(progressLines(view.snapshot())).toEqual(["\u25b6 analysis dispatched"]);
  });

  it("leaves a later unnamed chunk on the node the last known frame named", () => {
    const view = new StreamView();
    view.apply(named("node_dispatched", "analysis"));
    view.apply(chunk("Inspecting the "));

    view.apply(named("node_interrupted", "foreign-node"));
    view.apply(chunk("diff."));

    expect(view.snapshot()).toEqual([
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
      expect(progressLines(view.snapshot())).toEqual(["\u25b6 analysis dispatched", "  Inspecting the diff."]);
    },
  );
});
