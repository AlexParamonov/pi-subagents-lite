/**
 * conversation-viewer-compact.test.ts — Compact tool-call behavior at the viewer render seam.
 */

import { describe, it, expect, vi, beforeEach } from "vite-plus/test";
import type { MarkdownTheme, TuiMouseEvent } from "@earendil-works/pi-tui";
import type { AgentRecord } from "../../src/types.js";
import type { ToolDisplayOptions } from "../../src/ui/conversation-viewer.js";
import type { Theme } from "../../src/ui/types.js";
import type { ViewerKeybindings } from "../../src/ui/viewer-keys.js";
import { asAgentSession, asTui } from "../pi-boundaries.js";
import { defaultTheme } from "../mock-utils.js";

const mockSubscribe = vi.fn<(listener: (event?: unknown) => void) => () => void>(() => () => {});
const mockRequestRender = vi.fn();

vi.mock("@earendil-works/pi-tui", () => {
  return {
    matchesKey: vi.fn((data: string, key: string) => {
      const map: Record<string, string[]> = {
        up: ["\x1b[A", "k"],
        down: ["\x1b[B", "j"],
        pageUp: ["\x1b[5~"],
        pageDown: ["\x1b[6~"],
        home: ["\x1b[H"],
        end: ["\x1b[F"],
        enter: ["\r"],
        escape: ["\x1b"],
        q: ["q"],
        s: ["s"],
        "ctrl+t": ["\x14", "\x1b[116;5u", "\x1b[116;5:1u"],
      };
      return (map[key] ?? [key]).includes(data);
    }),
    Input: class {
      focused = false;
      onSubmit: ((v: string) => void) | undefined;
      onEscape: (() => void) | undefined;
      private text = "";
      handleInput(data: string) {
        if (data === "\x1b") this.onEscape?.();
        else if (data === "\r") this.onSubmit?.(this.text);
        else this.text += data;
      }
      render(_w: number): string[] {
        return ["> " + this.text];
      }
    },
    Markdown: class {
      constructor(
        text: string,
        _padX: number,
        _padY: number,
        _theme: MarkdownTheme,
        overrides?: { color?: (t: string) => string },
      ) {
        this._text = text;
        this._color = overrides?.color ?? ((t: string) => t);
      }
      _text: string;
      _color: (t: string) => string;
      setText(text: string) {
        this._text = text;
      }
      render(width: number): string[] {
        // pi's Markdown paints nothing for blank text, so a blank block cannot be a
        // run boundary; the mock has to agree or the viewer's boundary rule is untestable.
        if (this._text.trim() === "") return [];
        return this._text
          .split("\n")
          .map((line) => (line.length > width ? line.slice(0, width) : line))
          .map(this._color);
      }
    },
    truncateToWidth: vi.fn((text: string, width: number) =>
      text.length > width ? text.slice(0, width - 3) + "..." : text,
    ),
    visibleWidth: vi.fn((text: string) => text.length),
    wrapTextWithAnsi: vi.fn((text: string, width: number) =>
      text.split("\n").flatMap((line) => {
        const rows: string[] = [];
        const chunkWidth = Math.max(1, width);
        for (let offset = 0; offset < line.length; offset += chunkWidth) {
          rows.push(line.slice(offset, offset + chunkWidth));
        }
        return rows.length > 0 ? rows : [""];
      }),
    ),
  };
});
vi.mock("../../src/pi-settings.js", () => ({
  getHideThinkingBlock: vi.fn(() => false),
  readPiSettings: vi.fn(),
}));

import { getHideThinkingBlock } from "../../src/pi-settings.js";
import { ConversationViewer } from "../../src/ui/conversation-viewer.js";
import { expectNoTerminalControls } from "../fixtures.js";

// --- Fixtures ---

interface TestContentBlock {
  type: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  arguments?: Record<string, unknown>;
}
interface TestMessage {
  role: string;
  content: string | TestContentBlock[];
  toolName?: string;
  toolCallId?: string;
  isError?: boolean;
  durationMs?: number;
}

/**
 * One assistant message carrying these tool calls, in this order. pi's own `ToolCall` always carries
 * an argument object, so a call whose arguments a test does not name gets the empty one the model's
 * empty call gets, not an absent key.
 */
function callsOf(...calls: Array<{ id: string; name: string; args?: Record<string, unknown> }>): TestMessage {
  return {
    role: "assistant",
    content: calls.map((c) => ({ type: "toolCall", id: c.id, name: c.name, arguments: c.args ?? {} })),
  };
}
function resultOf(
  id: string,
  opts: { name?: string; text?: string; isError?: boolean; durationMs?: number } = {},
): TestMessage {
  return {
    role: "toolResult",
    toolCallId: id,
    toolName: opts.name ?? "uniqtool",
    isError: opts.isError ?? false,
    content: [{ type: "text", text: opts.text ?? "" }],
    durationMs: opts.durationMs,
  };
}
function textOf(text: string): TestMessage {
  return { role: "assistant", content: [{ type: "text", text }] };
}
function thinkingOf(thinking: string): TestMessage {
  return { role: "assistant", content: [{ type: "thinking", thinking }] };
}
function userOf(text: string): TestMessage {
  return { role: "user", content: [{ type: "text", text }] };
}

/**
 * A tool pi has no renderer for, so its row keeps pi's generic `key=value` preview. That preview is
 * the one argument presentation a click changes, so the per-call expansion cases below use it.
 */
const CUSTOM = "mcp__run";

/** The viewer's session subscriber, captured so a test can deliver live events. */
let emit: (event?: unknown) => void = () => {};

interface CompactView {
  /** pi's global tool-output flag, in a holder the test flips. */
  flag?: { expanded: boolean };
  /** Tools the viewer keeps individually; defaults to the shipped default list. */
  ungrouped?: string[];
  /** false opens the ordinary viewer; absent means the shipped default, which is compact. */
  compact?: boolean;
  toolDisplay?: ToolDisplayOptions;
  keybindings?: ViewerKeybindings;
  rows?: number;
  /** The theme the viewer paints with; the identity theme unless a test needs to see a painted line. */
  theme?: Theme;
}

function openCompactView(messages: TestMessage[], view: CompactView = {}): ConversationViewer {
  const session = asAgentSession({ messages, subscribe: mockSubscribe });
  mockSubscribe.mockImplementation((listener: (event?: unknown) => void) => {
    emit = listener;
    return () => {};
  });
  const record = {
    id: "abc12345",
    lifecycle: { status: "running", startedAt: Date.now() - 30000, started: true },
    display: { type: "builder", description: "test agent", invocation: { modelName: "sonnet" } },
    stats: {
      lifetimeUsage: { input: 1, output: 1, cacheWrite: 0, cost: 0 },
      toolUses: 5,
      turnCount: 10,
      compactionCount: 0,
    },
    execution: { settled: false, settlementCount: 0, session },
  } as unknown as AgentRecord;
  const tui = asTui({ terminal: { rows: view.rows ?? 40, cols: 120 }, requestRender: mockRequestRender });
  return new ConversationViewer(tui, session, record, view.theme ?? defaultTheme, vi.fn(), {
    compactToolCalls: view.compact,
    ungroupedTools: view.ungrouped ?? [
      "write",
      "edit",
      "replace",
      "bash",
      "codemode",
      "Agent",
      "StopAgent",
      "MessageAgent",
    ],
    keybindings: view.keybindings,
    toolDisplay: { isExpanded: () => view.flag?.expanded ?? false, ...view.toolDisplay },
  });
}

/** Visible transcript rows, omitting blank layout rows and the frame chrome. */
function contentRows(viewer: ConversationViewer, width = 80): string[] {
  const lines = viewer.render(width);
  const separator = `\u2502 ${"\u2500".repeat(width - 4)} \u2502`;
  return lines
    .slice(lines.indexOf(separator) + 1, lines.lastIndexOf(separator))
    .map((line) =>
      line
        .replace(/^\u2502 /, "")
        .replace(/ \u2502$/, "")
        .trim(),
    )
    .filter(Boolean);
}

/** Frame rows holding `needle` — a locator for a click, not an assertion. */
function rowsHolding(viewer: ConversationViewer, needle: string, width = 80): number[] {
  const indexes: number[] = [];
  viewer.render(width).forEach((line, index) => {
    if (line.includes(needle)) indexes.push(index);
  });
  return indexes;
}

function click(y: number): TuiMouseEvent {
  return {
    type: "click",
    button: "left",
    x: 5,
    y,
    screenX: 10,
    screenY: 10 + y,
    width: 80,
    height: 24,
    shift: false,
    alt: false,
    ctrl: false,
  };
}

function wheel(delta: number): TuiMouseEvent {
  return { ...click(0), type: "wheel", button: "none", wheelDelta: delta };
}

beforeEach(() => {
  vi.resetAllMocks();
  // resetAllMocks restores mockSubscribe's implementation but not the listener it captured.
  emit = () => {};
});

describe("ConversationViewer compact tool calls", () => {
  it("compacts when the option is absent, the way the preference defaults", () => {
    const transcript = [callsOf({ id: "t1", name: "read" }, { id: "t2", name: "grep" }), resultOf("t1")];

    expect(contentRows(openCompactView(transcript))).toEqual(["2 tools (read, grep)"]);
    // Only an explicit false brings the ordinary presentation back.
    const ordinary = contentRows(openCompactView(transcript, { compact: false }));
    expect(ordinary).toContain("read ...");
    expect(ordinary).toContain("grep // in .");
  });

  it("summarizes consecutive eligible calls as one count-and-names row", () => {
    const viewer = openCompactView([callsOf({ id: "t1", name: "read" }, { id: "t2", name: "grep" })]);

    expect(contentRows(viewer)).toEqual(["2 tools (read, grep)"]);
  });

  it("counts every call and lists unique names in first-seen order", () => {
    const viewer = openCompactView(
      [
        callsOf(
          { id: "t1", name: "read" },
          { id: "t2", name: "read" },
          { id: "t3", name: "grep" },
          { id: "t4", name: "bash" },
          { id: "t5", name: "read" },
        ),
      ],
      { ungrouped: [] },
    );

    expect(contentRows(viewer)).toEqual(["5 tools (read, grep, bash)"]);
  });

  it("shows a lone eligible call as its own call row", () => {
    const viewer = openCompactView([callsOf({ id: "t1", name: "read", args: { path: "/notes.md" } })]);

    expect(contentRows(viewer)).toEqual(["read /notes.md"]);
  });

  it("keeps an excluded call whole between a summarized run and a compact call", () => {
    const viewer = openCompactView([
      callsOf(
        { id: "t1", name: "read" },
        { id: "t2", name: "read" },
        { id: "t3", name: "grep" },
        { id: "t4", name: "bash", args: { command: "ls -la" } },
        { id: "t5", name: "read" },
      ),
    ]);

    expect(contentRows(viewer)).toEqual(["3 tools (read, grep)", "$ ls -la", "read ..."]);
  });

  it("shows an excluded call without its result body, and splits the run around it", () => {
    const viewer = openCompactView([
      callsOf(
        { id: "t1", name: "read" },
        { id: "t2", name: "grep" },
        { id: "t3", name: "write", args: { path: "/notes.md", content: "hello" } },
        { id: "t4", name: "read" },
        { id: "t5", name: "grep" },
      ),
      resultOf("t3", { name: "write", durationMs: 1200, text: "fixture-write-result" }),
    ]);

    expect(contentRows(viewer)).toEqual([
      "2 tools (read, grep)",
      "write /notes.md (1 line)  Took 1.2s",
      "2 tools (read, grep)",
    ]);
  });

  it("refreshes a folded call's row when its result lands", () => {
    const messages = [callsOf({ id: "t1", name: "write", args: { path: "/a.md", content: "hi" } }), textOf("end")];
    const viewer = openCompactView(messages);
    expect(contentRows(viewer)).toEqual(["write /a.md (1 line)", "end"]);

    messages.push(resultOf("t1", { name: "write", durationMs: 500, text: "fixture-write-result" }));
    expect(contentRows(viewer)).toEqual(["write /a.md (1 line)  Took 0.5s", "end"]);
  });

  it("refreshes an individually shown call's color and timing when its result lands", () => {
    const messages = [callsOf({ id: "t1", name: "read" }, { id: "t2", name: "grep" })];
    const viewer = openCompactView(messages, { flag: { expanded: true }, ungrouped: [] });
    expect(contentRows(viewer)).toEqual(["read ...", "grep // in ."]);

    messages.push(resultOf("t1", { durationMs: 900, text: "fixture-result" }));
    expect(contentRows(viewer)).toEqual(["read ...  Took 0.9s", "grep // in ."]);

    messages.push(resultOf("t2", { isError: true, text: "fixture-failure" }));
    expect(contentRows(viewer)).toEqual(["read ...  Took 0.9s", "grep // in ."]);
  });

  it("refreshes a lone compact call shown while tools are collapsed", () => {
    const messages = [callsOf({ id: "t1", name: "read" })];
    const viewer = openCompactView(messages, { ungrouped: [] });
    expect(contentRows(viewer)).toEqual(["read ..."]);

    messages.push(resultOf("t1", { durationMs: 200, isError: true, text: "fixture-failure" }));
    expect(contentRows(viewer)).toEqual(["read ...  Took 0.2s"]);
  });

  it("matches excluded names exactly, so a custom name stays and a differently cased one groups", () => {
    const custom = openCompactView([callsOf({ id: "t1", name: "mcp__search" }, { id: "t2", name: "mcp__search" })], {
      ungrouped: ["mcp__search"],
    });
    expect(contentRows(custom)).toEqual(["mcp__search", "mcp__search"]);

    const cased = openCompactView([callsOf({ id: "t1", name: "Read" }, { id: "t2", name: "Read" })], {
      ungrouped: ["read"],
    });
    expect(contentRows(cased)).toEqual(["2 tools (Read)"]);
  });

  it("groups consecutive calls from different turns", () => {
    const viewer = openCompactView([
      callsOf({ id: "t1", name: "read" }),
      resultOf("t1"),
      callsOf({ id: "t2", name: "grep" }),
      resultOf("t2"),
    ]);

    expect(contentRows(viewer)).toEqual(["2 tools (read, grep)"]);
  });

  it("groups across text a turn emitted for nothing, which paints no row", () => {
    const viewer = openCompactView([
      callsOf({ id: "t1", name: "read" }),
      resultOf("t1"),
      { role: "assistant", content: [{ type: "text", text: " \n " }] },
      callsOf({ id: "t2", name: "grep" }),
      resultOf("t2"),
    ]);

    expect(contentRows(viewer)).toEqual(["2 tools (read, grep)"]);
  });

  it("does not group across visible assistant text", () => {
    const viewer = openCompactView([
      callsOf({ id: "t1", name: "read" }),
      textOf("fixture-visible-answer"),
      callsOf({ id: "t2", name: "grep" }),
    ]);

    expect(contentRows(viewer)).toEqual(["read ...", "fixture-visible-answer", "grep // in ."]);
  });

  it("collapses a finished turn to one row, and keeps the simmary of the turn in progress", () => {
    const viewer = openCompactView([
      callsOf({ id: "t1", name: "read" }, { id: "t2", name: "grep" }),
      textOf("fixture-first-reply"),
      callsOf({ id: "t3", name: "read" }, { id: "t4", name: "grep" }, { id: "t5", name: "glob" }),
    ]);

    expect(contentRows(viewer)).toEqual(["2 tools (read, grep)", "fixture-first-reply", "3 tools (read, grep, glob)"]);
  });

  it("collapses a finished turn's ungrouped calls with its runs into the one row", () => {
    const viewer = openCompactView([
      callsOf({ id: "t1", name: "bash", args: { command: "ls" } }),
      callsOf({ id: "t2", name: "read" }, { id: "t3", name: "grep" }),
      textOf("fixture-reply"),
    ]);

    expect(contentRows(viewer)).toEqual(["3 tools (bash, read, grep)", "fixture-reply"]);
  });

  /**
   * A block is its call row between two fill lines, so a theme that names one shows the form a call is
   * drawn in: a finished turn folds an ungrouped call to its one row, while the turn in progress keeps
   * the block the ungrouped list gives every call of it.
   */
  it("folds a finished turn's ungrouped call to one row, and keeps the turn in progress a block", () => {
    const FILL = "fill";
    const fillTheme: Theme = {
      fg: (_role, text) => text,
      bg: (_role, text) => (text.trim() === "" ? FILL : text),
      bold: (text) => text,
    };
    const drawnAsBlock = (viewer: ConversationViewer, token: string): boolean => {
      const lines = viewer.render(80);
      const at = lines.findIndex((line) => line.includes(token));
      expect(at, `no row holds ${token}`).toBeGreaterThan(0);
      return (lines[at - 1] ?? "").includes(FILL) && (lines[at + 1] ?? "").includes(FILL);
    };
    const flag = { expanded: false };
    const viewer = openCompactView(
      [
        callsOf({ id: "t1", name: CUSTOM, args: { command: "echo OLD" } }),
        resultOf("t1", { name: CUSTOM }),
        textOf("fixture-reply"),
        callsOf({ id: "t2", name: CUSTOM, args: { command: "echo NEW" } }),
        resultOf("t2", { name: CUSTOM }),
      ],
      { flag, ungrouped: [CUSTOM], theme: fillTheme },
    );

    expect(drawnAsBlock(viewer, "echo OLD"), "the reply that follows it folds the call to one row").toBe(false);
    expect(drawnAsBlock(viewer, "echo NEW"), "the turn in progress keeps its block").toBe(true);

    flag.expanded = true;
    expect(drawnAsBlock(viewer, "echo OLD"), "pi's flag shows every call whole").toBe(true);

    flag.expanded = false;
    expect(drawnAsBlock(viewer, "echo OLD"), "and switching it off leaves the turn rule in charge").toBe(false);
  });

  it("opens a finished turn by clicking its row, and folds it back on the next click", () => {
    const viewer = openCompactView([
      callsOf({ id: "t1", name: "bash", args: { command: "ls" } }),
      callsOf({ id: "t2", name: "read", args: { path: "/a.md" } }),
      textOf("fixture-reply"),
    ]);
    const folded = ["2 tools (bash, read)", "fixture-reply"];

    expect(contentRows(viewer)).toEqual(folded);
    expect(viewer.handleMouse(click(rowsHolding(viewer, "2 tools")[0]!))).toEqual({ handled: true });
    expect(contentRows(viewer).slice(1, 3), "the turn opens into the layout it had before the reply").toEqual([
      "$ ls",
      "read /a.md",
    ]);

    expect(viewer.handleMouse(click(rowsHolding(viewer, "2 tools")[0]!))).toEqual({ handled: true });
    expect(contentRows(viewer)).toEqual(folded);
  });

  it("does not group across a user turn, whose own presentation is untouched", () => {
    const viewer = openCompactView([
      callsOf({ id: "t1", name: "read" }),
      userOf("fixture-user-turn"),
      callsOf({ id: "t2", name: "grep" }),
    ]);

    expect(contentRows(viewer)).toEqual(["read ...", "fixture-user-turn", "grep // in ."]);
  });

  it("keeps a call and the text of one message in the order the viewer already paints them", () => {
    const viewer = openCompactView([
      {
        role: "assistant",
        content: [
          { type: "toolCall", id: "t1", name: "read", arguments: {} },
          { type: "text", text: "answer" },
        ],
      },
    ]);

    expect(contentRows(viewer)).toEqual(["answer", "read ..."]);
  });

  it("renders a conversation with no calls, and an empty one, unchanged", () => {
    expect(contentRows(openCompactView([textOf("fixture-only-text")]))).toEqual(["fixture-only-text"]);
    expect(contentRows(openCompactView([]))).toEqual(["(waiting for first message...)"]);
  });

  it("shows no thinking at all while it is hidden, collapsed or expanded", () => {
    vi.mocked(getHideThinkingBlock).mockReturnValue(true);
    const transcript = [thinkingOf("fixture-hidden-thought"), callsOf({ id: "t1", name: "read" }), textOf("answer")];

    expect(contentRows(openCompactView(transcript))).toEqual(["read ...", "answer"]);
    expect(contentRows(openCompactView(transcript, { flag: { expanded: true } }))).toEqual(["read ...", "answer"]);
  });

  it("never shows the live thinking indicator either, until thinking is revealed", () => {
    vi.mocked(getHideThinkingBlock).mockReturnValue(true);
    const viewer = openCompactView([callsOf({ id: "t1", name: "read" })]);

    emit({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "fixture-live-thought" } });
    expect(contentRows(viewer)).toEqual(["read ..."]);

    viewer.handleInput("\x14");
    expect(contentRows(viewer)).toEqual(["read ...", "fixture-live-thought"]);
  });

  it("splits a cross-turn run when thinking is revealed and joins it again when hidden", () => {
    vi.mocked(getHideThinkingBlock).mockReturnValue(true);
    const viewer = openCompactView([
      callsOf({ id: "t1", name: "read" }),
      thinkingOf("fixture-hidden-thought"),
      callsOf({ id: "t2", name: "grep" }),
    ]);

    expect(contentRows(viewer)).toEqual(["2 tools (read, grep)"]);

    viewer.handleInput("\x14"); // reveal thinking: the run splits at the visible block
    expect(contentRows(viewer)).toEqual(["read ...", "fixture-hidden-thought", "grep // in ."]);

    viewer.handleInput("\x14"); // hide it again: the same two calls are one run
    expect(contentRows(viewer)).toEqual(["2 tools (read, grep)"]);
  });

  it("regroups as calls are appended and settle, without dropping or repeating one", () => {
    const messages = [callsOf({ id: "t1", name: "read" }), resultOf("t1")];
    const viewer = openCompactView(messages, { ungrouped: [] });
    expect(contentRows(viewer)).toEqual(["read ..."]);

    messages.push(callsOf({ id: "t2", name: "grep" }, { id: "t3", name: "bash" }));
    expect(contentRows(viewer)).toEqual(["3 tools (read, grep, bash)"]);

    messages.push(resultOf("t2"), resultOf("t3"));
    expect(contentRows(viewer)).toEqual(["3 tools (read, grep, bash)"]);
  });

  it("groups a call that arrives in the streaming message, whose object is replaced in place", () => {
    const messages = [callsOf({ id: "t1", name: "read" })];
    const viewer = openCompactView(messages);
    expect(contentRows(viewer)).toEqual(["read ..."]);

    // pi replaces the last array slot as the partial message grows: same reference, same length.
    const grew = callsOf({ id: "t1", name: "read" }, { id: "t2", name: "grep" });
    messages[messages.length - 1] = grew;
    emit({ type: "message_end", message: grew });

    expect(contentRows(viewer)).toEqual(["2 tools (read, grep)"]);
  });

  it("opens a collapsed summary into its calls when it is clicked", () => {
    const viewer = openCompactView([
      callsOf({ id: "t1", name: "read", args: { path: "/a.md" } }, { id: "t2", name: "grep" }),
      resultOf("t1"),
      resultOf("t2"),
    ]);
    const summary = "2 tools (read, grep)";
    const [summaryRow] = rowsHolding(viewer, "2 tools");

    expect(contentRows(viewer)).toEqual([summary]);
    expect(viewer.handleMouse(click(summaryRow!))).toEqual({ handled: true });
    expect(contentRows(viewer)).toEqual([summary, "read /a.md", "grep // in ."]);

    const [expandedHeader] = rowsHolding(viewer, "2 tools");
    expect(viewer.handleMouse(click(expandedHeader!))).toEqual({ handled: true });
    expect(contentRows(viewer)).toEqual([summary]);
  });

  it("has no click target on a call that has not settled", () => {
    const viewer = openCompactView([callsOf({ id: "t1", name: "read" }, { id: "t2", name: "grep" })], {
      flag: { expanded: true },
    });
    const [pendingRow] = rowsHolding(viewer, "read");

    expect(viewer.handleMouse(click(pendingRow!))).toBeUndefined();
    expect(contentRows(viewer)).toEqual(["read ...", "grep // in ."]);
  });

  it("opens a run by clicking its summary, and gives the calls it opened no click of their own", () => {
    const long = "y".repeat(400);
    const viewer = openCompactView(
      [
        callsOf({ id: "t1", name: CUSTOM, args: { command: `echo ${long} ONE` } }),
        resultOf("t1"),
        callsOf({ id: "t2", name: CUSTOM, args: { command: `ls ${long} TWO` } }),
        resultOf("t2"),
      ],
      { ungrouped: [] },
    );
    const shown = () => contentRows(viewer).join("");

    expect(contentRows(viewer)).toEqual([`2 tools (${CUSTOM})`]);
    expect(viewer.handleMouse(click(rowsHolding(viewer, "2 tools")[0]!))).toEqual({ handled: true });
    const opened = contentRows(viewer);
    expect(opened[0]).toBe(`2 tools (${CUSTOM})`); // the summary stays the target that folds them back
    expect(opened.filter((row) => row.includes(CUSTOM)).length, "both calls opened their own row").toBeGreaterThan(1);

    // A call the viewer shows as one row is one row: no click changes its height.
    const [secondCall] = rowsHolding(viewer, 'command="ls');
    expect(viewer.handleMouse(click(secondCall!))).toBeUndefined();
    expect(shown()).not.toContain(`${long} TWO`);
    expect(shown()).not.toContain(`${long} ONE`);
  });

  it("expands only the clicked block's arguments, keeps pi's flag alone, and still shows no result", () => {
    const long = "y".repeat(400);
    const flag = { expanded: false };
    const viewer = openCompactView(
      [
        callsOf({ id: "t1", name: CUSTOM, args: { command: `echo ${long} ONE` } }),
        callsOf({ id: "t2", name: CUSTOM, args: { command: `ls ${long} TWO` } }),
        resultOf("t1", { text: "fixture-result-detail" }),
        resultOf("t2", { text: "fixture-other-result" }),
      ],
      { flag, ungrouped: [CUSTOM] },
    );
    expect(contentRows(viewer).filter((text) => text.includes("echo"))).toHaveLength(1);

    const [firstCall] = rowsHolding(viewer, "echo");
    expect(viewer.handleMouse(click(firstCall!))).toEqual({ handled: true });

    const texts = contentRows(viewer);
    expect(texts.join("")).toContain(`${long} ONE`); // the clicked block now shows its whole argument
    expect(texts.join("")).not.toContain(`${long} TWO`); // the other one stays as it was
    expect(texts.filter((text) => text.includes("ls"))).toHaveLength(1);
    expect(texts.join("")).not.toContain("fixture-result-detail");
    expect(flag.expanded).toBe(false); // a per-call choice leaves pi's flag alone
  });

  it("opens a folded call's block by click, keeping its arguments and never its result", () => {
    const long = "y".repeat(400);
    const transcript = [
      callsOf({ id: "t1", name: CUSTOM, args: { command: `echo ${long}` } }),
      resultOf("t1", { name: CUSTOM, text: "line1\nline2\nline3\nline4\nline5" }),
    ];
    const shownOf = (viewer: ConversationViewer) => contentRows(viewer).join("");

    const ordinary = shownOf(openCompactView(transcript, { compact: false }));
    expect(ordinary).toContain("line3"); // the collapsed preview the ordinary viewer shows
    expect(ordinary).toContain("2 more lines"); // and the hint naming the key that opens the rest

    const viewer = openCompactView(transcript, { ungrouped: [CUSTOM] });
    expect(shownOf(viewer)).not.toContain("line3");
    expect(shownOf(viewer)).not.toContain("more lines");
    expect(shownOf(viewer)).not.toContain(long); // folded, the row carries pi's preview

    const [callRow] = rowsHolding(viewer, "echo");
    expect(viewer.handleMouse(click(callRow!))).toEqual({ handled: true });

    expect(shownOf(viewer)).toContain(long); // the click still opens the whole argument
    expect(shownOf(viewer)).not.toContain("line5"); // and never shows the result

    const [openRow] = rowsHolding(viewer, "echo");
    expect(viewer.handleMouse(click(openRow!))).toEqual({ handled: true });

    expect(shownOf(viewer)).not.toContain(long); // a second click folds the call back to its one row
  });

  it("keeps a clicked call's opened arguments when a later timing tick rebuilds the frame", () => {
    const long = "y".repeat(400);
    const viewer = openCompactView(
      [
        callsOf({ id: "t1", name: CUSTOM, args: { command: `echo ${long}` } }),
        resultOf("t1", { name: CUSTOM, text: "fixture-result-detail" }),
        callsOf({ id: "t2", name: "grep" }),
      ],
      { ungrouped: [CUSTOM] },
    );
    const shown = () => contentRows(viewer).join("");

    expect(shown()).not.toContain("fixture-result-detail");
    expect(shown()).not.toContain(long);
    const [callRow] = rowsHolding(viewer, "echo");
    expect(viewer.handleMouse(click(callRow!))).toEqual({ handled: true });
    expect(shown()).toContain(long);

    emit({ type: "tool_execution_start", toolCallId: "t2" }); // the 1s elapsed tick of another call

    expect(shown()).toContain(long); // the rebuild keeps the argument the click opened
    expect(shown()).not.toContain("fixture-result-detail");
  });

  it("shows live codemode calls: grouped, excluded, and each failure's reason when expanded", () => {
    const flag = { expanded: false };
    // The call is the newest turn's, so it keeps its block: the nested calls are what this pins.
    const viewer = openCompactView(
      [textOf("start"), callsOf({ id: "code", name: "codemode", args: { code: "return 1" } })],
      {
        flag,
        ungrouped: ["write"],
      },
    );

    emit({
      type: "tool_execution_update",
      toolCallId: "code",
      toolName: "codemode",
      partialResult: {
        details: {
          calls: [
            { name: "read", args: '{"path":"grouped-only"}', status: "ok" },
            { name: "grep", args: '{"pattern":"grouped-only"}', status: "running" },
            { name: "write", args: '{"path":"excluded-only"}', status: "running" },
            // pi truncates the preview it stores, so this call's args are no longer parseable JSON.
            { name: "write", args: '{"path":"excluded-cut', status: "error", error: "fixture-nested-failure" },
          ],
        },
      },
    });

    const visible = () => viewer.render(80).join("\n");
    expect(visible()).toContain("read");
    expect(visible()).toContain("grep");
    expect(visible()).toContain("excluded-only");
    expect(visible()).toContain("excluded-cut");
    expect(visible()).not.toContain("grouped-only");
    expect(visible()).not.toContain("fixture-nested-failure");

    flag.expanded = true;
    expect(visible()).toContain("fixture-nested-failure");
  });

  it("groups every call once the exclusion list is emptied", () => {
    const viewer = openCompactView(
      [callsOf({ id: "t1", name: "write", args: { path: "/a.md", content: "hi" } }, { id: "t2", name: "edit" })],
      { ungrouped: [] },
    );

    expect(contentRows(viewer)).toEqual(["2 tools (write, edit)"]);
  });

  it("maps a click to the frame it saw, after scrolling moved the grouped transcript", () => {
    const long = "y".repeat(400);
    const notes = Array.from({ length: 12 }, (_unused, index) => userOf(`note${index + 1}`));
    const viewer = openCompactView(
      [
        ...notes,
        callsOf(
          { id: "t1", name: CUSTOM, args: { command: `echo ${long} ONETOKEN` } },
          { id: "t2", name: CUSTOM, args: { command: `ls ${long} TWOTOKEN` } },
        ),
        resultOf("t1"),
        resultOf("t2"),
      ],
      { rows: 24, flag: { expanded: true }, ungrouped: [CUSTOM] },
    );
    const scroll = (delta: number) => {
      viewer.handleMouse(wheel(delta));
      viewer.render(80);
    };
    const shown = () => contentRows(viewer).join("");

    scroll(999);
    const [secondCall] = rowsHolding(viewer, "TWOTOKEN");
    expect(secondCall).toBeGreaterThan(0); // the second call is the one on screen

    viewer.handleMouse(wheel(-999)); // scrolled, not yet repainted: the paint decides what a click hits
    expect(viewer.handleMouse(click(secondCall!))).toEqual({ handled: true });

    scroll(999);
    expect(shown()).toContain("ONETOKEN"); // the other call kept pi's expanded argument
    expect(shown()).not.toContain("TWOTOKEN"); // the call under the pointer collapsed its own
  });

  it("keeps its grouping decision to itself when compact mode is off", () => {
    const transcript = [
      callsOf({ id: "t1", name: "read", args: { path: "/a.md" } }, { id: "t2", name: "grep" }),
      resultOf("t1", { text: "fixture-result-detail" }),
      resultOf("t2"),
    ];
    const rows = contentRows(openCompactView(transcript, { compact: false, ungrouped: [] }));

    expect(rows).toContain("read /a.md");
    expect(rows).toContain("grep // in .");
    expect(rows).toContain("fixture-result-detail"); // results come back
  });

  it("renders no terminal control from a hostile tool name in a summary", () => {
    const hostile = "grep\u009b31mred\u001b]0;window-title\u0007";
    const viewer = openCompactView([
      callsOf({ id: "t1", name: hostile, args: { path: "A\u009b?1049hB done" } }, { id: "t2", name: hostile }),
    ]);

    const frame = viewer.render(80);
    expectNoTerminalControls(frame);
    expect(frame.join("\n")).toContain("2 tools (grepred)");
    expect(frame.join("\n")).not.toContain("window-title");
  });

  it("summarizes again under a remapped expansion key, after telling pi to expand", () => {
    const flag = { expanded: false };
    const toggleExpanded = vi.fn(() => {
      flag.expanded = !flag.expanded;
    });
    const viewer = openCompactView(
      [callsOf({ id: "t1", name: "read" }, { id: "t2", name: "grep" }), resultOf("t1"), resultOf("t2")],
      {
        flag,
        toolDisplay: { toggleExpanded },
        keybindings: { matches: (data, id) => id === "app.tools.expand" && data === "\u001be" },
      },
    );

    viewer.handleInput("\u000f"); // pi's default key: not bound here, so nothing moves
    expect(toggleExpanded).not.toHaveBeenCalled();

    viewer.handleInput("\u001be");
    expect(toggleExpanded).toHaveBeenCalledOnce(); // the host's own setter, so pi's chat follows too
    expect(contentRows(viewer)).toEqual(["read ...", "grep // in ."]);
  });

  it("drops a per-call choice when pi's flag flips", () => {
    const long = "y".repeat(400);
    const flag = { expanded: false };
    const viewer = openCompactView(
      [callsOf({ id: "t1", name: CUSTOM, args: { command: `echo ${long}` } }), resultOf("t1")],
      { flag, ungrouped: [CUSTOM] },
    );
    const shown = () => contentRows(viewer).join("");
    expect(shown()).not.toContain(long);

    expect(viewer.handleMouse(click(rowsHolding(viewer, "echo")[0]!))).toEqual({ handled: true });
    expect(shown()).toContain(long);

    flag.expanded = true; // each render re-reads the flag, and a flip drops the choice the click made
    shown();
    flag.expanded = false;
    expect(shown()).not.toContain(long);
  });
});
