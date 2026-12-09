/**
 * viewer-interaction-behavior.test.ts — Toggling and status colour through the viewer's public
 * render, mouse and key seams; assertions are about visibility and matching paint, not copy.
 */
import { describe, expect, it } from "vite-plus/test";
import type { TUI } from "@earendil-works/pi-tui";
import { ConversationViewer, type TranscriptEntry, type TranscriptSource } from "../../src/ui/conversation-viewer.js";
import type { Theme } from "../../src/ui/types.js";
import { plainText } from "../../src/ui/sanitize.js";
import { asAgentSession, asTui } from "../pi-boundaries.js";
import { makeAgentRecord } from "../fixtures.js";
import { defaultTheme } from "../mock-utils.js";

const open = (messages: TranscriptEntry[], theme: Theme = defaultTheme): ConversationViewer =>
  new ConversationViewer(
    asTui({ terminal: { rows: 40, cols: 120 }, requestRender: () => {} }) as TUI,
    { messages, subscribe: () => () => {} } satisfies TranscriptSource,
    makeAgentRecord(),
    theme,
    () => {},
    { compactToolCalls: false },
  );

const frame = (viewer: ConversationViewer, width = 80): string => plainText(viewer.render(width).join("\n"));

function click(viewer: ConversationViewer, token: string, width = 80): void {
  const y = viewer.render(width).findIndex((line) => plainText(line).includes(token));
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

const marking: Theme = {
  fg: (role, text) => `<${role}>${text}</${role}>`,
  bg: (role, text) => `[${role}]${text}[/${role}]`,
  bold: (text) => text,
};

/** The paint before a call's name: the result status that row inherited. */
function paint(messages: TranscriptEntry[], expand = false): string {
  const viewer = open(messages, marking);
  if (expand) click(viewer, "node", 100);
  const line = viewer.render(100).find((one) => one.includes("PROBE")) ?? "";
  return line.slice(0, line.indexOf("PROBE"));
}

describe("a call section in the shared viewer", () => {
  it("folds and opens again through clicks and the expansion key", () => {
    const viewer = open([
      { role: "node", id: "call", title: "CALLMARK", state: "done", foldable: true },
      { role: "node", id: "child", parentId: "call", title: "CHILDMARK", state: "done" },
    ]);
    expect(frame(viewer)).not.toContain("CHILDMARK");

    click(viewer, "CALLMARK");
    expect(frame(viewer)).toContain("CHILDMARK");
    click(viewer, "CALLMARK");
    expect(frame(viewer)).not.toContain("CHILDMARK");
    viewer.handleInput("\u000f");
    expect(frame(viewer)).toContain("CHILDMARK");
  });

  it("keeps a folded header's latest line to one row that fits the view", () => {
    const viewer = open([
      {
        role: "node",
        id: "n",
        title: "NODE",
        state: "done",
        summary: "The latest line, followed by many more words than the narrow view can hold.",
      },
    ]);
    expect(viewer.render(40).filter((line) => plainText(line).includes("NODE"))).toHaveLength(1);
    expect(frame(viewer, 40)).toContain("latest line");
  });
});

describe("a Workflow run's tool rows", () => {
  it("inherit the same success and failure paint as a session's tool results", () => {
    const session = (isError: boolean): TranscriptEntry[] => [
      ...asAgentSession({
        messages: [
          { role: "assistant", content: [{ type: "toolCall", id: "t", name: "PROBE", arguments: {} }] },
          { role: "toolResult", toolCallId: "t", isError, content: [{ type: "text", text: "result" }] },
        ],
        subscribe: () => () => {},
      }).messages,
    ];
    const run = (state: "done" | "failed"): TranscriptEntry[] => [
      { role: "node", id: "n", title: "node", state },
      { role: "turn", nodeId: "n", content: [{ type: "toolCall", name: "PROBE" }] },
    ];

    expect(paint(run("done"), true)).toBe(paint(session(false)));
    expect(paint(run("failed"))).toBe(paint(session(true)));
    expect(paint(run("failed"))).not.toBe(paint(run("done"), true));
  });
});
