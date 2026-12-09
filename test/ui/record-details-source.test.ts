/**
 * record-details-source.test.ts — The transcript source `openRecordDetails` hands the viewer,
 * captured at its constructor seam. Spacing is a property of that source, not of painted copy.
 */
import { describe, expect, it, vi } from "vite-plus/test";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { makeAgentRecord, shellMock } from "../fixtures.js";
import type { TranscriptEntry, TranscriptSource } from "../../src/ui/conversation-viewer.js";
import type { WorkflowDisplayItem } from "../../src/workflows/stream-view.js";

const captured: { source?: TranscriptSource } = vi.hoisted(() => ({ source: undefined }));
vi.mock("../../src/shell.js", () => shellMock());
vi.mock("../../src/ui/conversation-viewer.ts", () => ({
  ConversationViewer: class {
    constructor(_tui: unknown, source: TranscriptSource) {
      captured.source = source;
    }
    setModelDisplayStyle(): void {}
  },
}));

const items: WorkflowDisplayItem[] = [
  { type: "node-status", node: "first", status: "dispatched" },
  { type: "node-status", node: "second", status: "completed" },
  { type: "text", node: "second", text: "an answer between the rows" },
  { type: "node-status", node: "build", status: "completed", sectionId: 0 },
  { type: "node-status", node: "build.child", status: "completed", section: 0 },
];

const ui = {
  getToolsExpanded: () => false,
  setToolsExpanded: () => {},
  custom: (factory: (...args: unknown[]) => unknown) => {
    factory(undefined, undefined, undefined, () => {});
    return Promise.resolve(undefined);
  },
} as unknown as ExtensionUIContext;

describe("a Workflow run's transcript source", () => {
  it("puts the prompt first, pads non-foldable rows, and leaves call headers unpadded", async () => {
    const { openRecordDetails } = await import("../../src/ui/record-details.js");
    await openRecordDetails(
      ui,
      makeAgentRecord({
        workflow: { name: "audit", remoteId: "wf-1", prompt: "Review the diff", progress: [], items },
      }),
    );

    const entries = captured.source!.messages;
    const blank = (entry: TranscriptEntry) => entry.role === "row" && entry.text === "";
    const call = entries.findIndex((entry) => entry.role === "node" && entry.foldable === true);

    expect(entries[0]).toMatchObject({ role: "user", content: "Review the diff" });
    // Prompt, node, blank, node, blank, reply, call header, blank, child node, blank.
    expect(entries.map((entry) => (blank(entry) ? "-" : "x")).join("")).toBe("xx-x-xx-x-");
    expect(blank(entries[call - 1]!)).toBe(false);
  });
});
