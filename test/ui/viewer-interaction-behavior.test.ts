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
