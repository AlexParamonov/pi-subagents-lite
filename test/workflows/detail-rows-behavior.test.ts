/**
 * detailRows — the row contract the details surface consumes: order, kind and state, never paint.
 */
import { describe, expect, it } from "vite-plus/test";
import { detailRows, type WorkflowDisplayItem, type WorkflowNodeStatus } from "../../src/workflows/stream-view.js";

const call: WorkflowDisplayItem = { type: "node-status", node: "build", status: "completed", sectionId: 0 };
const inner: WorkflowDisplayItem = {
  type: "node-status",
  node: "build.simplify",
  status: "completed",
  section: 0,
  sectionId: 1,
};
const lateEdge: WorkflowDisplayItem = {
  type: "edge",
  node: null,
  from: "build.build",
  to: "build.simplify",
  condition: null,
};

describe("detailRows", () => {
  it("places a late graph edge before the call header it leads to", () => {
    const nested = detailRows([call, inner, lateEdge], { expanded: true });
    expect(nested.map((row) => row.kind)).toEqual(["call", "entry", "call"]);

    const root = detailRows([call, { ...lateEdge, to: "build", from: "prepare" }], { expanded: true });
    expect(root.map((row) => row.kind)).toEqual(["entry", "call"]);
  });

  it("leaves lifecycle words out of headers at every state", () => {
    const statuses: WorkflowNodeStatus[] = ["dispatched", "retry", "completed", "failed"];
    const headers = detailRows(
      statuses.map((status, index) => ({ type: "node-status", node: `node-${index}`, status })),
    ).flatMap((row) => (row.kind === "node" || row.kind === "call" ? [row] : []));

    expect(headers.map((row) => row.state)).toEqual(statuses);
    expect(headers.every((row) => !/\b(call|completed|dispatched)\b/.test(row.title))).toBe(true);
  });

  it("says the attempt only when the run retried", () => {
    const titles = detailRows([
      { type: "node-status", node: "build", status: "completed", attempt: 1 },
      { type: "node-status", node: "build", status: "retry", attempt: 2 },
      { type: "node-status", node: "build", status: "completed", attempt: 3 },
    ]).flatMap((row) => (row.kind === "node" ? [row.title] : []));

    expect(titles).toEqual(["✓ build", "build retrying (attempt 2)", "✓ build (attempt 3)"]);
  });
});
