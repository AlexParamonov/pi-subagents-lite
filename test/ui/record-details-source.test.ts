/**
 * record-details-source — the transcript source `openRecordDetails` hands its viewer, captured there.
 * Spacing and folding ownership are properties of that source, not of painted copy.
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
  { type: "text", node: "first", text: "a reply" },
  { type: "activity", node: "first", activity: "read_file" },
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
  it("puts the prompt first and pads node and tool rows but not call headers", async () => {
    const { openRecordDetails } = await import("../../src/ui/record-details.js");
    await openRecordDetails(
      ui,
      makeAgentRecord({
        workflow: { name: "audit", remoteId: "wf-1", prompt: "Review the diff", progress: [], items },
      }),
    );

    const entries = captured.source!.messages;
    const shape = entries
      .map((entry: TranscriptEntry) => (entry.role === "row" && entry.text === "" ? "-" : "x"))
      .join("");
    const call = entries.findIndex((entry) => entry.role === "node" && entry.foldable === true);

    expect(entries[0]).toMatchObject({ role: "user", content: "Review the diff" });
    expect(shape).toBe("xx-x-xx-x-");
    expect(entries[call - 1]).not.toMatchObject({ role: "row", text: "" });
  });
});
