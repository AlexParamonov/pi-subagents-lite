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

/** One row a source with no session contributes: a visit's marker, or a line of its body. */
type TestSourceRow =
  | { role: "node"; id: string; title: string; state: "running" | "done" | "failed"; parentId?: string }
  | { role: "row"; text: string; nodeId?: string };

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
  opts: { name?: string; text?: string; isError?: boolean; durationMs?: number; details?: unknown } = {},
): TestMessage {
  return {
    role: "toolResult",
    toolCallId: id,
    toolName: opts.name ?? "uniqtool",
    isError: opts.isError ?? false,
    content: [{ type: "text", text: opts.text ?? "" }],
    durationMs: opts.durationMs,
    ...(opts.details === undefined ? {} : { details: opts.details }),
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
  theme?: Theme;
}

function openCompactView(messages: Array<TestMessage | TestSourceRow>, view: CompactView = {}): ConversationViewer {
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

/** The one row holding every token: the row a grouped run paints its calls on. */
function groupedRow(viewer: ConversationViewer, ...tokens: string[]): string | undefined {
  const rows = contentRows(viewer).filter((row) => tokens.every((token) => row.includes(token)));
  return rows.length === 1 ? rows[0] : undefined;
}

function rowsWith(viewer: ConversationViewer, token: string, width = 80): string[] {
  return contentRows(viewer, width).filter((row) => row.includes(token));
}

function rowWith(viewer: ConversationViewer, token: string, width = 80): string | undefined {
  return rowsWith(viewer, token, width)[0];
}

/** Content rows concatenated, so a fixture token wrapped across rows reads as one string. */
function painted(viewer: ConversationViewer, width = 80): string {
  return contentRows(viewer, width).join("");
}

/** Click the first frame row holding `token`; tokens are fixture values, never rendered copy. */
function clickRow(viewer: ConversationViewer, token: string) {
  const [y] = rowsHolding(viewer, token);
  expect(y, `no row holds ${token}`).toBeDefined();
  return viewer.handleMouse(click(y!));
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
  it("compacts by default, summarizing consecutive eligible calls as one row", () => {
    const viewer = openCompactView([callsOf({ id: "t1", name: "read" }, { id: "t2", name: "grep" })]);

    expect(contentRows(viewer)).toHaveLength(1);
    expect(groupedRow(viewer, "read", "grep")).toBeDefined();
  });

  it("counts every call and lists each unique name once", () => {
    const viewer = openCompactView(
      [
        callsOf(
          { id: "t1", name: "read" },
          { id: "t2", name: "read" },
          { id: "t3", name: "grep" },
          { id: "t4", name: "bash" },
          { id: "t5", name: "read" },
          { id: "t6", name: "edit" },
        ),
      ],
      { ungrouped: [] },
    );

    const [summary] = contentRows(viewer);
    expect(contentRows(viewer)).toHaveLength(1);
    for (const name of ["read", "grep", "bash", "edit"]) expect(summary).toContain(name);
    expect(summary!.split("read")).toHaveLength(2); // three read calls, one name

    expect(clickRow(viewer, "read")).toEqual({ handled: true });
    expect(contentRows(viewer)).toHaveLength(7); // the summary plus one row per call
  });

  it("keeps an excluded call whole between the runs it splits, without its result body", () => {
    const viewer = openCompactView([
      callsOf(
        { id: "t1", name: "read" },
        { id: "t2", name: "grep" },
        { id: "t3", name: "write", args: { path: "/notes.md", content: "hello" } },
        { id: "t4", name: "glob" },
        { id: "t5", name: "find" },
      ),
      resultOf("t3", { name: "write", text: "fixture-write-result" }),
    ]);
    const rows = contentRows(viewer);
    const at = (token: string) => rows.findIndex((row) => row.includes(token));

    expect(groupedRow(viewer, "read", "grep")).toBeDefined();
    expect(groupedRow(viewer, "glob", "find")).toBeDefined();
    expect(rows.join("\n")).not.toContain("fixture-write-result");
    expect(at("read")).toBeLessThan(at("/notes.md"));
    expect(at("/notes.md")).toBeLessThan(at("glob"));
  });

  it("gives a call a click target only once its result lands", () => {
    const messages = [callsOf({ id: "t1", name: "write", args: { path: "/a.md", content: "hi" } })];
    const viewer = openCompactView(messages);
    expect(clickRow(viewer, "/a.md")).toBeUndefined();
    messages.push(resultOf("t1", { name: "write", text: "fixture-write-result" }));
    expect(clickRow(viewer, "/a.md")).toEqual({ handled: true });
  });

  it("matches excluded names exactly: a custom name stays whole, a differently cased one groups", () => {
    const custom = openCompactView([callsOf({ id: "t1", name: "mcp__search" }, { id: "t2", name: "mcp__search" })], {
      ungrouped: ["mcp__search"],
    });
    expect(rowsWith(custom, "mcp__search")).toHaveLength(2);
    const cased = openCompactView([callsOf({ id: "t1", name: "Read" }, { id: "t2", name: "READ" })], {
      ungrouped: ["read"],
    });
    expect(groupedRow(cased, "Read", "READ")).toBeDefined();
    expect(rowsWith(cased, "Read")).toHaveLength(1);
  });

  it("groups across turns and blank text, and splits at visible text or a user turn", () => {
    const across = openCompactView([
      callsOf({ id: "t1", name: "read" }),
      resultOf("t1"),
      { role: "assistant", content: [{ type: "text", text: " \n " }] },
      callsOf({ id: "t2", name: "grep" }),
      resultOf("t2"),
    ]);
    expect(contentRows(across)).toHaveLength(1);
    expect(groupedRow(across, "read", "grep")).toBeDefined();

    const split = openCompactView([
      callsOf({ id: "t1", name: "read" }),
      textOf("fixture-visible-answer"),
      callsOf({ id: "t2", name: "grep" }),
      userOf("fixture-user-turn"),
      callsOf({ id: "t3", name: "glob" }),
    ]);
    expect(groupedRow(split, "read", "grep")).toBeUndefined();
    expect(groupedRow(split, "grep", "glob")).toBeUndefined();
    expect(rowWith(split, "fixture-visible-answer")).toBeDefined();
    expect(rowWith(split, "fixture-user-turn")).toBeDefined();
  });

  it("folds a finished turn into one row above the last reply, keeping the turn in progress", () => {
    const viewer = openCompactView([
      callsOf(
        { id: "t1", name: "bash", args: { command: "ls" } },
        { id: "t2", name: "read" },
        { id: "t3", name: "grep" },
      ),
      textOf("fixture-first-reply"),
      callsOf({ id: "t4", name: "glob" }, { id: "t5", name: "find" }),
    ]);
    const rows = contentRows(viewer);
    const at = (token: string) => rows.findIndex((row) => row.includes(token));
    expect(groupedRow(viewer, "bash", "read", "grep")).toBeDefined(); // ungrouped call and run share the turn row
    expect(groupedRow(viewer, "glob", "find")).toBeDefined();
    expect(at("bash")).toBeLessThan(at("fixture-first-reply"));
    expect(at("fixture-first-reply")).toBeLessThan(at("glob"));

    const lone = openCompactView(
      [
        callsOf({ id: "t1", name: CUSTOM, args: { command: "echo OLD" } }),
        resultOf("t1", { name: CUSTOM }),
        textOf("fixture-reply"),
        callsOf({ id: "t2", name: CUSTOM, args: { command: "echo NEW" } }),
        resultOf("t2", { name: CUSTOM }),
      ],
      { ungrouped: [CUSTOM] },
    );
    expect(clickRow(lone, "echo OLD")).toBeUndefined(); // folded to a compact row
    expect(clickRow(lone, "echo NEW")).toEqual({ handled: true }); // still its own block
  });

  it("opens a finished turn by clicking its row, and folds it back on the next click", () => {
    const viewer = openCompactView([
      callsOf(
        { id: "t1", name: "bash", args: { command: "echo fixture-bash-command" } },
        { id: "t2", name: "read", args: { path: "/a.md" } },
      ),
      textOf("fixture-reply"),
    ]);
    const folded = contentRows(viewer);
    expect(folded).toHaveLength(2);

    expect(clickRow(viewer, "bash")).toEqual({ handled: true });
    expect(rowWith(viewer, "fixture-bash-command")).toBeDefined();
    expect(rowWith(viewer, "/a.md")).toBeDefined();
    expect(contentRows(viewer).length).toBeGreaterThan(folded.length);

    expect(clickRow(viewer, "bash")).toEqual({ handled: true });
    expect(contentRows(viewer)).toHaveLength(2);
  });

  it("keeps a finished turn open when a fold above it renumbers the layout", () => {
    const viewer = openCompactView([
      { role: "node", id: "fixture-visit", title: "fixture-visit-node", state: "done" },
      { role: "row", text: "fixture-visit-body", nodeId: "fixture-visit" },
      callsOf({ id: "t1", name: "bash", args: { command: "echo fixture-old-command" } }, { id: "t2", name: "read" }),
      textOf("fixture-reply"),
      callsOf({ id: "t3", name: "glob" }, { id: "t4", name: "find" }),
    ]);

    expect(groupedRow(viewer, "bash", "read"), "the finished turn starts folded").toBeDefined();
    expect(clickRow(viewer, "bash")).toEqual({ handled: true });
    expect(rowWith(viewer, "fixture-old-command"), "the turn opened").toBeDefined();

    // Folding the visit above drops its body row, renumbering every layout entry below it.
    expect(clickRow(viewer, "fixture-visit-node")).toEqual({ handled: true });
    expect(rowWith(viewer, "fixture-visit-body"), "the visit folded").toBeUndefined();
    expect(rowWith(viewer, "fixture-old-command"), "the opened turn stayed open").toBeDefined();
  });

  it("forgets an opened turn when pi's flag flips", () => {
    const flag = { expanded: false };
    const viewer = openCompactView(
      [
        callsOf({ id: "t1", name: "bash", args: { command: "echo fixture-old-command" } }, { id: "t2", name: "read" }),
        textOf("fixture-reply"),
      ],
      { flag },
    );

    expect(clickRow(viewer, "bash")).toEqual({ handled: true });
    expect(rowWith(viewer, "fixture-old-command"), "the turn opened").toBeDefined();

    flag.expanded = true; // pi shows every call whole, so no turn row exists
    viewer.render(80);
    flag.expanded = false; // the finished turn is folded again
    viewer.render(80);

    expect(clickRow(viewer, "bash")).toEqual({ handled: true });
    expect(rowWith(viewer, "fixture-old-command"), "the first click opens the turn").toBeDefined();
  });

  it("forgets an opened turn when the transcript empties", () => {
    const messages = [
      callsOf({ id: "t1", name: "bash", args: { command: "echo fixture-old-command" } }, { id: "t2", name: "read" }),
      textOf("fixture-reply"),
    ];
    const viewer = openCompactView(messages);

    expect(clickRow(viewer, "bash")).toEqual({ handled: true });
    expect(rowWith(viewer, "fixture-old-command"), "the turn opened").toBeDefined();

    messages.length = 0; // the run's snapshot empties, then reports the same layout again
    viewer.render(80);
    messages.push(
      callsOf({ id: "t1", name: "bash", args: { command: "echo fixture-old-command" } }, { id: "t2", name: "read" }),
      textOf("fixture-reply"),
    );
    viewer.render(80);

    expect(rowWith(viewer, "fixture-old-command"), "the turn starts folded again").toBeUndefined();
  });

  it("shows no hidden thinking, collapsed or expanded, and hides live thinking until revealed", () => {
    vi.mocked(getHideThinkingBlock).mockReturnValue(true);
    const transcript = [
      thinkingOf("fixture-hidden-thought"),
      callsOf({ id: "t1", name: "read" }),
      textOf("fixture-answer"),
    ];
    const shown = (view: CompactView = {}) => contentRows(openCompactView(transcript, view)).join("\n");
    expect(shown()).not.toContain("fixture-hidden-thought");
    expect(shown()).toContain("fixture-answer");
    expect(shown({ flag: { expanded: true } })).not.toContain("fixture-hidden-thought");

    const live = openCompactView([callsOf({ id: "t1", name: "read" })]);
    emit({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "fixture-live-thought" } });
    expect(painted(live)).not.toContain("fixture-live-thought");
    live.handleInput("\x14");
    expect(rowWith(live, "fixture-live-thought")).toBeDefined();
  });

  it("splits a run when thinking is revealed and joins it again when hidden", () => {
    vi.mocked(getHideThinkingBlock).mockReturnValue(true);
    const viewer = openCompactView([
      callsOf({ id: "t1", name: "read" }),
      thinkingOf("fixture-hidden-thought"),
      callsOf({ id: "t2", name: "grep" }),
    ]);

    expect(groupedRow(viewer, "read", "grep")).toBeDefined();

    viewer.handleInput("\x14"); // reveal thinking: the run splits at the visible block
    expect(groupedRow(viewer, "read", "grep")).toBeUndefined();
    expect(rowWith(viewer, "fixture-hidden-thought")).toBeDefined();

    viewer.handleInput("\x14"); // hide it again: the same two calls are one run
    expect(groupedRow(viewer, "read", "grep")).toBeDefined();
  });

  it("regroups as calls are appended and settle, without dropping or repeating one", () => {
    const messages = [callsOf({ id: "t1", name: "read" }), resultOf("t1")];
    const viewer = openCompactView(messages, { ungrouped: [] });
    expect(rowsWith(viewer, "read")).toHaveLength(1);

    messages.push(callsOf({ id: "t2", name: "grep" }, { id: "t3", name: "bash" }));
    expect(groupedRow(viewer, "read", "grep", "bash")).toBeDefined();

    messages.push(resultOf("t2"), resultOf("t3"));
    expect(groupedRow(viewer, "read", "grep", "bash")).toBeDefined();
    for (const name of ["read", "grep", "bash"]) expect(rowsWith(viewer, name)).toHaveLength(1);
  });

  it("groups a call that arrives in the streaming message, whose object is replaced in place", () => {
    const messages = [callsOf({ id: "t1", name: "read" })];
    const viewer = openCompactView(messages);
    expect(rowsWith(viewer, "grep")).toHaveLength(0);

    // pi replaces the last array slot as the partial message grows: same reference, same length.
    const grew = callsOf({ id: "t1", name: "read" }, { id: "t2", name: "grep" });
    messages[messages.length - 1] = grew;
    emit({ type: "message_end", message: grew });

    expect(groupedRow(viewer, "read", "grep")).toBeDefined();
  });

  it("opens a summary into its calls by click, keeps it as the fold target, and gives them no click", () => {
    const long = "y".repeat(400);
    const viewer = openCompactView([
      callsOf(
        { id: "t1", name: CUSTOM, args: { command: `echo FIXTURE-ONE ${long}` } },
        { id: "t2", name: CUSTOM, args: { command: `ls FIXTURE-TWO ${long}` } },
      ),
      resultOf("t1"),
      resultOf("t2"),
    ]);
    expect(contentRows(viewer)).toHaveLength(1);

    expect(clickRow(viewer, CUSTOM)).toEqual({ handled: true });
    expect(rowsWith(viewer, CUSTOM)).toHaveLength(3); // the summary stays, plus one row per call
    const [secondCall] = rowsHolding(viewer, "FIXTURE-TWO");
    expect(viewer.handleMouse(click(secondCall!))).toBeUndefined(); // a call row has no target
    expect(painted(viewer)).not.toContain(long);

    expect(clickRow(viewer, CUSTOM)).toEqual({ handled: true });
    expect(contentRows(viewer)).toHaveLength(1);
  });

  it("has no click target on a call that has not settled", () => {
    const viewer = openCompactView([callsOf({ id: "t1", name: "read" }, { id: "t2", name: "grep" })], {
      flag: { expanded: true },
    });
    expect(clickRow(viewer, "read")).toBeUndefined();
  });

  it("expands only the clicked call's arguments, keeps them across a rebuild, and leaves pi's flag alone", () => {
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
    const shown = () => painted(viewer);
    expect(shown()).not.toContain(long);

    expect(clickRow(viewer, CUSTOM)).toEqual({ handled: true });
    expect(shown()).toContain(`${long} ONE`); // the clicked block now shows its whole argument
    expect(shown()).not.toContain(`${long} TWO`); // the other one stays as it was
    expect(shown()).not.toContain("fixture-result-detail");

    emit({ type: "tool_execution_start", toolCallId: "t2" }); // the 1s elapsed tick of another call
    expect(shown()).toContain(`${long} ONE`); // the rebuild keeps the argument the click opened
    expect(flag.expanded).toBe(false); // a per-call choice leaves pi's flag alone
  });

  it("opens a folded call by click, folds it back, and drops that choice when pi's flag flips", () => {
    const long = "y".repeat(400);
    const flag = { expanded: false };
    const viewer = openCompactView(
      [
        callsOf({ id: "t1", name: CUSTOM, args: { command: `echo ${long}` } }),
        resultOf("t1", { name: CUSTOM, text: "fixture-result-line5" }),
      ],
      { flag, ungrouped: [CUSTOM] },
    );
    const shown = () => painted(viewer);
    expect(shown()).not.toContain(long);
    expect(shown()).not.toContain("fixture-result-line5");

    expect(clickRow(viewer, CUSTOM)).toEqual({ handled: true });
    expect(shown()).toContain(long); // the click opens the whole argument
    expect(shown()).not.toContain("fixture-result-line5"); // and never shows the result

    expect(clickRow(viewer, CUSTOM)).toEqual({ handled: true });
    expect(shown()).not.toContain(long); // a second click folds the call back to its one row

    expect(clickRow(viewer, CUSTOM)).toEqual({ handled: true });
    flag.expanded = true; // each render re-reads the flag, and a flip drops the choice the click made
    shown();
    flag.expanded = false;
    expect(shown()).not.toContain(long);
  });

  it("shows every nested tool call itself and toggles codemode's script by click", () => {
    const flag = { expanded: false };
    // The call is the newest turn's, so it keeps its block: the nested calls are what this pins.
    const viewer = openCompactView(
      [textOf("start"), callsOf({ id: "code", name: "codemode", args: { code: "return 1" } })],
      { flag, ungrouped: ["write"] },
    );

    emit({
      type: "tool_execution_update",
      toolCallId: "code",
      toolName: "codemode",
      partialResult: {
        details: {
          calls: [
            { name: "read", args: '{"path":"read-path"}', status: "ok" },
            { name: "grep", args: '{"pattern":"grep-pattern"}', status: "running" },
            { name: "write", args: '{"path":"write-path"}', status: "running" },
            // pi truncates the preview it stores, so this call's args are no longer parseable JSON.
            { name: "write", args: '{"path":"write-cut', status: "error", error: "fixture-nested-failure" },
          ],
        },
      },
    });

    const shown = () => viewer.render(80).join("\n");
    expect(rowsWith(viewer, "tools (")).toHaveLength(0);
    for (const token of ["read-path", "grep-pattern", "write-path", "write-cut"]) expect(shown()).toContain(token);
    expect(shown()).not.toContain("return 1");
    expect(shown()).not.toContain("fixture-nested-failure");

    expect(clickRow(viewer, "codemode")).toEqual({ handled: true });
    expect(shown()).toContain("return 1");
    expect(shown()).toContain("fixture-nested-failure");
    expect(shown()).toContain("read-path");

    expect(clickRow(viewer, "codemode")).toEqual({ handled: true });
    expect(shown()).not.toContain("return 1");
    expect(shown()).not.toContain("fixture-nested-failure");
    expect(shown()).toContain("read-path");
  });

  it("keeps a nested-call tool whole in a finished turn so its nested calls stay visible", () => {
    const details = { calls: [{ name: "git", args: '{"op":"status"}', status: "ok" }] };
    const viewer = openCompactView(
      [
        callsOf({ id: "code", name: "codemode", args: { code: "return 1" } }),
        resultOf("code", { name: "codemode", details }),
        textOf("fixture-reply"),
      ],
      { ungrouped: ["codemode"] },
    );

    expect(rowWith(viewer, 'op="status"')).toBeDefined();
    expect(clickRow(viewer, "codemode")).toEqual({ handled: true });
    expect(rowWith(viewer, "return 1")).toBeDefined();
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

  it("presents calls individually when compact mode is off", () => {
    const viewer = openCompactView(
      [
        callsOf({ id: "t1", name: "read", args: { path: "/a.md" } }, { id: "t2", name: "grep" }),
        resultOf("t1", { text: "fixture-result-detail" }),
        resultOf("t2"),
      ],
      { compact: false, ungrouped: [] },
    );

    expect(rowWith(viewer, "/a.md")).toBeDefined();
    expect(rowWith(viewer, "fixture-result-detail")).toBeDefined(); // results come back
    expect(groupedRow(viewer, "read", "grep")).toBeUndefined();
  });

  it("renders no terminal control from a hostile tool name in a summary", () => {
    const hostile = "grep\u009b31mred\u001b]0;window-title\u0007";
    const viewer = openCompactView([
      callsOf({ id: "t1", name: hostile, args: { path: "A\u009b?1049hB done" } }, { id: "t2", name: hostile }),
    ]);

    const frame = viewer.render(80);
    expectNoTerminalControls(frame);
    expect(frame.join("\n")).toContain("grepred");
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
    expect(groupedRow(viewer, "read", "grep")).toBeDefined();

    viewer.handleInput("\u001be");
    expect(toggleExpanded).toHaveBeenCalledOnce(); // the host's own setter, so pi's chat follows too
    expect(groupedRow(viewer, "read", "grep")).toBeUndefined();
  });
});
