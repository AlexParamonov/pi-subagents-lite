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

/** The attempt number a header reports, whatever words wrap it. */
function attemptOn(title: string): number | undefined {
  const digits = /\d+/.exec(title);
  return digits === null ? undefined : Number(digits[0]);
}

describe("detailRows", () => {
  it("places a late graph edge before the call header it leads to", () => {
    const nested = detailRows([call, inner, lateEdge], { expanded: true });
    expect(nested.map((row) => row.kind)).toEqual(["call", "entry", "call"]);

    const root = detailRows([call, { ...lateEdge, to: "build", from: "prepare" }], { expanded: true });
    expect(root.map((row) => row.kind)).toEqual(["entry", "call"]);
  });

  it("reports each lifecycle state on its header", () => {
    const statuses: WorkflowNodeStatus[] = ["dispatched", "retry", "completed", "failed"];
    const headers = detailRows(
      statuses.map((status, index) => ({ type: "node-status", node: `node-${index}`, status })),
    ).flatMap((row) => (row.kind === "node" || row.kind === "call" ? [row] : []));

    expect(headers.map((row) => row.state)).toEqual(statuses);
  });

  it("names an attempt only on a retry", () => {
    const headers = detailRows([
      { type: "node-status", node: "build", status: "completed", attempt: 1 },
      { type: "node-status", node: "build", status: "retry", attempt: 2 },
      { type: "node-status", node: "build", status: "completed", attempt: 3 },
    ]).flatMap((row) => (row.kind === "node" ? [row] : []));

    expect(headers.map((row) => row.state)).toEqual(["completed", "retry", "completed"]);
    expect(headers.map((row) => attemptOn(row.title))).toEqual([undefined, 2, 3]);
  });
});
