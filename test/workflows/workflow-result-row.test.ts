/**
 * The call's result view: a live background run shows its status and task; a settled one starts as a
 * status row and answer preview, and shows the whole answer as Markdown when Pi asks for expanded output.
 * The record decides that status for as long as it lives, so a repaint after the call returned still
 * shows what the run turned out to be.
 */

import { describe, it, expect, vi, beforeEach } from "vite-plus/test";
import type { AgentRecord } from "../../src/types.js";
import type { WorkflowDisplayItem } from "../../src/workflows/stream-view.js";
import { shellMock } from "../fixtures.js";
import { defaultTheme } from "../mock-utils.js";

const { mockGetRecord, mockListAgents } = vi.hoisted(() => ({
  mockGetRecord: vi.fn<(_id: string) => AgentRecord | undefined>(() => undefined),
  mockListAgents: vi.fn<() => AgentRecord[]>(() => []),
}));

vi.mock("../../src/shell.js", () => shellMock({ manager: { getRecord: mockGetRecord, listAgents: mockListAgents } }));

import { renderWorkflowCall, renderWorkflowResult } from "../../src/workflows/workflow-tool.js";

const SHORT_ID = "a1b2c3d4";
const FULL_ID = `${SHORT_ID}-e5f6-4a7b-8c9d-0e1f2a3b4c5d`;
const NOTE = [
  `Workflow run ${SHORT_ID} is still running remotely.`,
  `Check it later with AgentStatus using id ${SHORT_ID}.`,
].join("\n");

interface RunFixture {
  status: AgentRecord["lifecycle"]["status"];
  note?: string;
  /** The journal snapshot the details view reads; never painted on this row. */
  items?: WorkflowDisplayItem[];
  result?: string;
  error?: string;
  launched?: boolean;
}

function liveRecord(fixture: RunFixture): AgentRecord {
  return {
    id: `${SHORT_ID}-e5f6-4a7b-8c9d-0e1f2a3b4c5d`,
    display: {
      type: "audit" as AgentRecord["display"]["type"],
      description: "audit the diff",
      ...(fixture.launched ? { invocation: { runInBackground: true } } : {}),
    },
    lifecycle: { status: fixture.status, startedAt: 100, started: true },
    execution: { settled: false, settlementCount: 0 },
    workflow: {
      name: "audit",
      description: "audit the diff",
      prompt: "audit the diff",
      remoteId: "wf-remote-1",
      ...(fixture.items ? { items: fixture.items } : {}),
      ...(fixture.note ? { note: fixture.note } : {}),
    },
    stats: { toolUses: 0, compactionCount: 0, lifetimeUsage: { input: 0, output: 0, cacheWrite: 0, cost: 0 } },
    ...(fixture.result === undefined ? {} : { result: fixture.result }),
    ...(fixture.error === undefined ? {} : { error: fixture.error }),
  };
}

/** The row's rows, as a reader sees them. */
function rowRows(
  paint: {
    content: Array<{ type: string; text?: string }>;
    details?: Record<string, unknown>;
    isError?: boolean;
  },
  options: { expanded?: boolean } = { expanded: true },
): string[] {
  const text = renderWorkflowResult(
    { content: paint.content, details: { agentId: FULL_ID, ...paint.details } },
    options,
    defaultTheme,
    { isError: paint.isError ?? false, invalidate: () => {} },
  );
  return text
    .render(240)
    .filter((line): line is string => typeof line === "string")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

describe("the Workflow row's outcome line", () => {
  beforeEach(() => {
    mockGetRecord.mockReset();
    mockGetRecord.mockReturnValue(undefined);
    mockListAgents.mockReset();
    mockListAgents.mockReturnValue([]);
  });

  it("shows only the run's status while it is live", () => {
    mockGetRecord.mockReturnValue(
      liveRecord({ status: "running", items: [{ type: "node-status", node: "analysis", status: "dispatched" }] }),
    );

    expect(rowRows({ content: [] })).toEqual([`a1b2c3d4 (audit workflow) running`]);
  });

  it("rides the whole note on that one row", () => {
    mockGetRecord.mockReturnValue(liveRecord({ status: "running", note: NOTE }));

    expect(rowRows({ content: [] })).toEqual([
      `a1b2c3d4 (audit workflow) running Workflow run ${SHORT_ID} is still running remotely. Check it later with AgentStatus using id ${SHORT_ID}.`,
    ]);
  });

  it("never paints a waiting call's own text as a live run's health", () => {
    mockGetRecord.mockReturnValue(liveRecord({ status: "running" }));

    expect(rowRows({ content: [{ type: "text", text: NOTE }] })).toEqual([`a1b2c3d4 (audit workflow) running`]);
  });

  it("collapses a background launch to its status and description, like the Agent card", () => {
    mockGetRecord.mockReturnValue(liveRecord({ status: "running", launched: true }));
    const receipt = `Workflow ${SHORT_ID} is running remotely (server workflow_id wf-remote-1).`;

    expect(rowRows({ content: [{ type: "text", text: receipt }] }, { expanded: false })).toEqual([
      `a1b2c3d4 (audit workflow) running`,
      "audit the diff",
    ]);
  });

  it("falls back to the prompt's first line when the workflow has no description", () => {
    const record = liveRecord({ status: "running", launched: true });
    delete record.workflow!.description;
    record.workflow!.prompt = "Review the diff\nwith the full history";
    mockGetRecord.mockReturnValue(record);

    expect(rowRows({ content: [] }, { expanded: false })).toEqual([
      `a1b2c3d4 (audit workflow) running`,
      "Review the diff",
    ]);
  });

  it("keeps the launch receipt of a run that was launched in the background", () => {
    mockGetRecord.mockReturnValue(liveRecord({ status: "running", launched: true }));
    const receipt = `Workflow ${SHORT_ID} is running remotely (server workflow_id wf-remote-1).`;

    expect(rowRows({ content: [{ type: "text", text: receipt }] })).toEqual([
      `a1b2c3d4 (audit workflow) running`,
      "audit the diff",
      receipt,
    ]);
  });

  it("keeps the launch receipt of a background run whose note arrived later", () => {
    mockGetRecord.mockReturnValue(liveRecord({ status: "running", launched: true, note: NOTE }));
    const receipt = `Workflow ${SHORT_ID} is running remotely (server workflow_id wf-remote-1).`;

    expect(rowRows({ content: [{ type: "text", text: receipt }] })).toEqual([
      `a1b2c3d4 (audit workflow) running Workflow run ${SHORT_ID} is still running remotely. Check it later with AgentStatus using id ${SHORT_ID}.`,
      "audit the diff",
      receipt,
    ]);
  });

  it("shows the text a settled run ended with", () => {
    mockGetRecord.mockReturnValue(liveRecord({ status: "completed", result: "two findings, one nit" }));

    expect(rowRows({ content: [{ type: "text", text: "a note the call handed back" }] })).toEqual([
      "two findings, one nit",
    ]);
  });

  it("renders the final result as markdown", () => {
    mockGetRecord.mockReturnValue(liveRecord({ status: "completed", result: "**bold** finding" }));

    expect(rowRows({ content: [] })).toEqual(["bold finding"]);
  });

  it("shows the error a failed run ended with", () => {
    mockGetRecord.mockReturnValue(liveRecord({ status: "error", error: "the endpoint refused the run" }));

    expect(rowRows({ content: [] })).toEqual(["the endpoint refused the run"]);
  });

  it("keeps the call's own text when the record is gone", () => {
    expect(rowRows({ content: [{ type: "text", text: "cleared after the call returned" }] })).toEqual([
      "cleared after the call returned",
    ]);
  });

  it("hides the rest of a settled answer until the result is expanded", () => {
    mockGetRecord.mockReturnValue(liveRecord({ status: "completed", result: "PREVIEW_TOKEN\n\nHIDDEN_TOKEN" }));

    const collapsed = rowRows({ content: [] }, { expanded: false }).join("\n");
    expect(collapsed).toContain("PREVIEW_TOKEN");
    expect(collapsed).not.toContain("HIDDEN_TOKEN");

    expect(rowRows({ content: [] }, { expanded: true }).join("\n")).toContain("HIDDEN_TOKEN");
  });
});

describe("the Workflow call's background card", () => {
  const args = {
    workflow: "audit",
    prompt: "Investigate all relevant changes. ".repeat(5),
    repo_path: "/srv/project",
    branch: "main",
    run_in_background: true,
  };
  const rows = (expanded: boolean) =>
    renderWorkflowCall(args, defaultTheme, { expanded })
      .render(240)
      .filter((line): line is string => typeof line === "string")
      .map((line) => line.trim())
      .filter((line) => line !== "");

  it("shows only its title while collapsed, and the supplied parameters when expanded", () => {
    expect(rows(false)).toHaveLength(1);
    expect(rows(false)[0]).toContain("audit");

    expect(rows(true).join("\n")).toContain("repo_path=/srv/project");
  });
});

describe("the Workflow call's run lookup", () => {
  const args = { workflow: "audit", prompt: "Review changes" };

  beforeEach(() => {
    mockGetRecord.mockReset();
    mockGetRecord.mockReturnValue(undefined);
    mockListAgents.mockReset();
    mockListAgents.mockReturnValue([]);
  });

  it("remembers the run's id from the call's tool id for later repaints", () => {
    const record = liveRecord({ status: "running" });
    record.display.toolCallId = "workflow-call";
    mockGetRecord.mockReturnValue(record);
    mockListAgents.mockReturnValue([record]);
    const state: Record<string, unknown> = {};

    renderWorkflowCall(args, defaultTheme, { toolCallId: "workflow-call", state });
    expect(state.agentId).toBe(FULL_ID);

    mockGetRecord.mockClear();
    renderWorkflowCall(args, defaultTheme, { state });
    expect(mockGetRecord).toHaveBeenCalledWith(FULL_ID);
  });
});
