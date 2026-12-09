/**
 * detail-rows-behavior.test.ts — The row contract a run's details surface builds from, asserted by
 * identity, metadata and order rather than by how a row is painted.
 */
import { describe, expect, it } from "vite-plus/test";
import { detailRows, StreamView, type WorkflowDisplayItem } from "../../src/workflows/stream-view.js";

const composed: WorkflowDisplayItem[] = [
  { type: "node-status", node: "build", status: "completed", visit: 0, sectionId: 0, summary: "first" },
  { type: "node-status", node: "build.simplify", status: "completed", visit: 1, section: 0, sectionId: 1 },
  { type: "edge", node: null, from: "build.build", to: "build.simplify", condition: null },
];

describe("detailRows", () => {
  it("puts a late graph edge before its destination header, with no state words in headers", () => {
    const rows = detailRows(composed, { expanded: true });
    const edge = rows.findIndex((row) => row.kind === "entry" && row.line.includes("build.simplify"));
    const destination = rows.findIndex((row) => row.kind === "call" && row.title.includes("build.simplify"));
    const headers = rows.filter((row) => row.kind === "node" || row.kind === "call");

    expect(edge).toBeGreaterThanOrEqual(0);
    expect(destination).toBeGreaterThan(edge);
    expect(headers).toHaveLength(2);
    expect(headers.every((row) => !/\b(call|completed|dispatched)\b/.test(row.title))).toBe(true);
  });

  it("moves a late edge ahead of a root-level call header too", () => {
    const rows = detailRows(
      [
        { type: "node-status", node: "build", status: "completed", sectionId: 0 },
        { type: "edge", node: null, from: "prepare", to: "build", condition: null },
      ],
      { expanded: true },
    );

    expect(rows.map((row) => row.kind)).toEqual(["entry", "call"]);
  });

  it("carries the latest meaningful line into a folded header's metadata", () => {
    const view = new StreamView();
    view.apply({ event: "node_dispatched", data: JSON.stringify({ node_id: "analysis" }) });
    view.apply({
      event: "node_progress",
      data: JSON.stringify({
        node_id: "analysis",
        step: "llm_response",
        detail: { text: "First line\n\n   Last line   " },
      }),
    });

    expect(view.snapshot()).toEqual(
      expect.arrayContaining([expect.objectContaining({ status: "dispatched", summary: "Last line" })]),
    );
  });
});
