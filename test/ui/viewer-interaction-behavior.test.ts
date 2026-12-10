/**
 * viewer-interaction — the compact tool run a Workflow transcript shows between two replies, through
 * the viewer's public render, click and key seams.
 */
import { describe, expect, it } from "vite-plus/test";
import type { TUI } from "@earendil-works/pi-tui";
import {
  ConversationViewer,
  type ConversationViewerOptions,
  type TranscriptEntry,
  type TranscriptSource,
} from "../../src/ui/conversation-viewer.js";
import { plainText } from "../../src/ui/sanitize.js";
import type { Theme } from "../../src/ui/types.js";
import { asTui } from "../pi-boundaries.js";
import { makeAgentRecord } from "../fixtures.js";
import { defaultTheme } from "../mock-utils.js";

const open = (
  messages: TranscriptEntry[],
  options: ConversationViewerOptions = {},
  theme: Theme = defaultTheme,
): ConversationViewer =>
  new ConversationViewer(
    asTui({ terminal: { rows: 40, cols: 120 }, requestRender: () => {} }) as TUI,
    { messages, subscribe: () => () => {} } satisfies TranscriptSource,
    makeAgentRecord(),
    theme,
    () => {},
    { compactToolCalls: false, ...options },
  );

const frame = (viewer: ConversationViewer, width = 120): string[] =>
  plainText(viewer.render(width).join("\n")).split("\n");

function click(viewer: ConversationViewer, token: string, width = 120): void {
  const y = frame(viewer, width).findIndex((line) => line.includes(token));
  expect(y).toBeGreaterThanOrEqual(0);
  viewer.handleMouse({
    type: "click",
    button: "left",
    x: 5,
    y,
    screenX: 5,
    screenY: y,
    width,
    height: 40,
    shift: false,
    alt: false,
    ctrl: false,
  });
}

describe("a compact tool run between replies", () => {
  const turns: TranscriptEntry[] = [
    { role: "turn", content: [{ type: "text", text: "FIRST_REPLY" }] },
    { role: "turn", content: [{ type: "toolCall", name: "READTOOL" }] },
    { role: "turn", content: [{ type: "toolCall", name: "GREPTOOL" }] },
    { role: "turn", content: [{ type: "text", text: "SECOND_REPLY" }] },
  ];

  it("sits before the later reply and opens into its calls by click or tool toggle", () => {
    const flag = { expanded: false };
    const viewer = open(turns, {
      compactToolCalls: true,
      toolDisplay: {
        isExpanded: () => flag.expanded,
        toggleExpanded: () => {
          flag.expanded = !flag.expanded;
        },
      },
    });
    const rowsWith = (lines: string[], token: string) => lines.filter((line) => line.includes(token));
    const grouped = (lines: string[]) => {
      const read = rowsWith(lines, "READTOOL");
      return read.length === 1 && read[0] === rowsWith(lines, "GREPTOOL")[0] && read[0]!.includes("tools (");
    };
    const position = (lines: string[], token: string) => lines.findIndex((line) => line.includes(token));

    let lines = frame(viewer);
    expect(grouped(lines)).toBe(true);
    expect(position(lines, "FIRST_REPLY")).toBeLessThan(position(lines, "READTOOL"));
    expect(position(lines, "READTOOL")).toBeLessThan(position(lines, "SECOND_REPLY"));

    click(viewer, "READTOOL");
    lines = frame(viewer);
    expect(grouped(lines)).toBe(false);
    expect(rowsWith(lines, "READTOOL").some((line) => !line.includes("tools ("))).toBe(true);

    viewer.handleInput("\u000f");
    expect(flag.expanded).toBe(true);
    expect(grouped(frame(viewer))).toBe(false);

    viewer.handleInput("\u000f");
    expect(grouped(frame(viewer))).toBe(true);
  });
});

/** A session call and its result, so the viewer's own tool-result path gives the call its status. */
const call = (id: string, name: string): TranscriptEntry =>
  ({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: {} }] }) as unknown as TranscriptEntry;
const result = (id: string, isError = false): TranscriptEntry =>
  ({
    role: "toolResult",
    toolCallId: id,
    toolName: "read",
    isError,
    content: [{ type: "text", text: "" }],
  }) as unknown as TranscriptEntry;

/** A theme that records the background role each painted row carries. */
function recordingTheme(roles: string[]): Theme {
  return {
    fg: (_role, text) => text,
    bg: (role, text) => {
      if (plainText(text).trim() !== "") roles.push(`bg ${role} ${plainText(text).trim()}`);
      return text;
    },
    bold: (text) => text,
  };
}

describe("a compact run's own colour", () => {
  const summaryBg = (messages: TranscriptEntry[]): string | undefined => {
    const roles: string[] = [];
    const viewer = open(messages, { compactToolCalls: true }, recordingTheme(roles));
    viewer.render(120);
    return roles.find((one) => one.includes("2 tools"))?.split(" ")[1];
  };

  it("is the status its calls reported, like any other tool row", () => {
    const calls = [call("t1", "read"), call("t2", "grep")];

    expect(summaryBg(calls)).toBe("toolPendingBg");
    expect(summaryBg([...calls, result("t1")])).toBe("toolPendingBg");
    expect(summaryBg([...calls, result("t1"), result("t2")])).toBe("toolSuccessBg");
    expect(summaryBg([...calls, result("t1", true), result("t2")])).toBe("toolErrorBg");
  });
});
