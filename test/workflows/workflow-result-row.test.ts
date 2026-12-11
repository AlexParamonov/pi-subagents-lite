/**
 * The Workflow card's public renderers: the call line the model's arguments paint, and the result
 * the run's record decides. The result follows the record, not the text a streamed call happens to
 * carry: a live run shows its task, a settled one its answer, and only an expanded card includes
 * the supplied parameters and the rest of the answer.
 */

import { describe, it, expect, vi, beforeEach } from "vite-plus/test";
import type { AgentRecord } from "../../src/types.js";
import type { Theme } from "../../src/ui/types.js";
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
const TASK = "audit the diff";
const ANSWER = "two findings, one nit";

interface RunFixture {
  status: AgentRecord["lifecycle"]["status"];
  result?: string;
  error?: string;
  launched?: boolean;
}

function runRecord(fixture: RunFixture): AgentRecord {
  return {
    id: FULL_ID,
    display: {
      type: "audit" as AgentRecord["display"]["type"],
      description: TASK,
      ...(fixture.launched ? { invocation: { runInBackground: true } } : {}),
    },
    lifecycle: { status: fixture.status, startedAt: 100, started: true },
    execution: { settled: false, settlementCount: 0 },
    workflow: { name: "audit", description: TASK, prompt: TASK, remoteId: "wf-remote-1" },
    stats: { toolUses: 0, compactionCount: 0, lifetimeUsage: { input: 0, output: 0, cacheWrite: 0, cost: 0 } },
    ...(fixture.result === undefined ? {} : { result: fixture.result }),
    ...(fixture.error === undefined ? {} : { error: fixture.error }),
  };
}

interface Card {
  content?: Array<{ type: string; text?: string }>;
  args?: Record<string, unknown>;
}

/** The card as a reader sees it, through the renderer Pi registers on the tool. */
function cardText(
  record: AgentRecord | undefined,
  options: { expanded?: boolean; card?: Card; theme?: Theme } = {},
): string {
  mockGetRecord.mockReturnValue(record);
  const component = renderWorkflowResult(
    { content: options.card?.content ?? [], details: { agentId: FULL_ID } },
    { expanded: options.expanded ?? true },
    options.theme ?? defaultTheme,
    { isError: false, invalidate: () => {}, args: options.card?.args },
  );
  return component
    .render(240)
    .filter((line): line is string => typeof line === "string")
    .join("\n");
}

/** A theme that keeps the text and records, in call order, the role it was painted for. */
function recordingTheme(): { roles: string[]; theme: Theme } {
  const roles: string[] = [];
  return {
    roles,
    theme: {
      ...defaultTheme,
      fg: (role: string, text: string) => {
        if (text.trim() !== "") roles.push(`${role}: ${text.trim()}`);
        return text;
      },
    },
  };
}

/** The call line as Pi sees it at one expansion state. */
function callText(args: Record<string, unknown>, expanded: boolean): string {
  const context = { state: {}, toolCallId: "workflow-call", expanded };
  return renderWorkflowCall(args, defaultTheme, context).render(240).join("\n");
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetRecord.mockReset();
  mockGetRecord.mockReturnValue(undefined);
  mockListAgents.mockReset();
  mockListAgents.mockReturnValue([]);
});

describe("the Workflow result card", () => {
  it("follows a background run from its task to its settled answer", () => {
    const receipt = "Workflow a1b2c3d4 is running remotely (server workflow_id wf-remote-1).";
    const live = cardText(runRecord({ status: "running", launched: true }), {
      expanded: false,
      card: { content: [{ type: "text", text: receipt }] },
    });
    expect(live).toContain(TASK);
    expect(live).not.toContain(receipt);

    const settled = cardText(runRecord({ status: "completed", launched: true, result: ANSWER }), {
      expanded: false,
      card: { content: [{ type: "text", text: receipt }] },
    });
    expect(settled).toContain(ANSWER);
    expect(settled).not.toContain(receipt);
  });

  it("keeps the rest of a settled answer for the expanded card, not the call's text", () => {
    const record = runRecord({ status: "completed", result: "PREVIEW_TOKEN\n\nHIDDEN_TOKEN" });
    const collapsed = cardText(record, {
      expanded: false,
      card: { content: [{ type: "text", text: "STALE_CALL_TEXT" }] },
    });

    expect(collapsed).toContain("PREVIEW_TOKEN");
    expect(collapsed).not.toContain("HIDDEN_TOKEN");
    expect(collapsed).not.toContain("STALE_CALL_TEXT");
    expect(cardText(record, { expanded: true })).toContain("HIDDEN_TOKEN");
  });

  it("shows the supplied parameters only on the expanded card", () => {
    const record = runRecord({ status: "completed" });
    const args = { repo_path: "REPO_TOKEN", branch: "BRANCH_TOKEN", prompt: "PROMPT_TOKEN" };

    const collapsed = cardText(record, { expanded: false, card: { args } });
    expect(collapsed).not.toContain("REPO_TOKEN");
    expect(collapsed).not.toContain("PROMPT_TOKEN");

    const expanded = cardText(record, { expanded: true, card: { args } });
    expect(expanded).toContain("REPO_TOKEN");
    expect(expanded).toContain("BRANCH_TOKEN");
    expect(expanded).toContain("PROMPT_TOKEN");
  });

  it("marks a failed run as failed in its own rows, not only by its background", () => {
    const reason = "the endpoint refused the run";
    const { roles, theme } = recordingTheme();

    expect(cardText(runRecord({ status: "error", error: reason }), { expanded: false, theme })).toContain(reason);
    expect(roles).toEqual(["error: \u2717", `toolOutput: ${SHORT_ID} (audit workflow) error`, `error: ${reason}`]);

    roles.length = 0;
    cardText(runRecord({ status: "completed", result: ANSWER }), { expanded: false, theme });
    expect(roles).toEqual([`toolOutput: ${SHORT_ID} (audit workflow) completed`, `toolOutput: ${ANSWER}`]);
  });

  it("keeps the call's own text when the run has no record", () => {
    const text = "cleared after the call returned";
    expect(cardText(undefined, { card: { content: [{ type: "text", text }] } })).toContain(text);
  });
});

describe("the Workflow call line", () => {
  it("names the workflow without listing the parameters at any expansion state", () => {
    const args = { workflow: "audit", prompt: "PROMPT_TOKEN", repo_path: "REPO_TOKEN", branch: "BRANCH_TOKEN" };

    for (const runInBackground of [false, true]) {
      for (const expanded of [false, true]) {
        const view = callText({ ...args, run_in_background: runInBackground }, expanded);
        expect(view).toContain("audit");
        expect(view).not.toContain("PROMPT_TOKEN");
        expect(view).not.toContain("REPO_TOKEN");
        expect(view).not.toContain("BRANCH_TOKEN");
      }
    }
  });
});

describe("the Workflow call's run lookup", () => {
  it("remembers the run's id from the call's tool id for later repaints", () => {
    const record = runRecord({ status: "running" });
    record.display.toolCallId = "workflow-call";
    mockGetRecord.mockReturnValue(record);
    mockListAgents.mockReturnValue([record]);
    const state: Record<string, unknown> = {};

    renderWorkflowCall({ workflow: "audit", prompt: "Review changes" }, defaultTheme, {
      toolCallId: "workflow-call",
      state,
    });
    expect(state.agentId).toBe(FULL_ID);

    mockGetRecord.mockClear();
    renderWorkflowCall({ workflow: "audit", prompt: "Review changes" }, defaultTheme, { state });
    expect(mockGetRecord).toHaveBeenCalledWith(FULL_ID);
  });
});
