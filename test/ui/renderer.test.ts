import { describe, it, expect, vi, beforeEach } from "vite-plus/test";
import type { Component } from "@earendil-works/pi-tui";
import { defaultTheme } from "../mock-utils.js";

/* ------------------------------------------------------------------ */
/*  Mock setup — capture Text content for assertions                  */
/* ------------------------------------------------------------------ */

const renderedTextRows: string[] = [];
const markdownSources: string[] = [];

vi.mock("@earendil-works/pi-tui", () => ({
  Container: class {
    children: Component[] = [];
    addChild(c: Component) {
      this.children.push(c);
    }
    clear() {
      this.children = [];
    }
  },
  Spacer: class {},
  Text: class {
    constructor(text: string, _x?: number, _y?: number) {
      renderedTextRows.push(text);
    }
  },
  TruncatedText: class {
    constructor(text: string, _x?: number, _y?: number) {
      renderedTextRows.push(text);
    }
  },
  Markdown: class {
    constructor(text: string) {
      markdownSources.push(text);
    }
  },
  Box: class {
    constructor(_paddingX?: number, _paddingY?: number) {}
    children: Component[] = [];
    addChild(c: Component) {
      this.children.push(c);
    }
  },
  visibleWidth: (text: string) => text.length,
}));

beforeEach(() => {
  renderedTextRows.length = 0;
  markdownSources.length = 0;
});

vi.mock("../../src/shell.js", () => ({
  getManager: vi.fn(() => null),
  getStore: vi.fn(() => ({
    agent: {
      showAgentColors: true,
      outputTranscript: false,
      outputThinkingBufferSize: 0,
      showCompletionCards: true,
      agentStatusLimit: 0,
      modelDisplayStyle: "name" as const,
      modelThinkingPlacement: "header" as const,
      statusBarFormat: "full" as const,
    },
  })),
}));

vi.mock("../../src/ui/format.js", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("../../src/ui/format.js");
  return {
    ...actual,
    buildStatsParts: vi.fn(() => ["5 uses", "3 turns"]),
    formatMs: vi.fn(() => "1m0s"),
    getDisplayName: vi.fn((type: string) => type.charAt(0).toUpperCase() + type.slice(1)),
    buildModelThinkingTag: vi.fn((m: string | undefined, t: string | undefined) => {
      const p = [m, t].filter(Boolean);
      return p.length ? `(${p.join(" • ")})` : "";
    }),
    resolveModelLabel: vi.fn(
      (style: "id" | "name", name?: string, id?: string) => (style === "name" ? name : id)?.trim() || undefined,
    ),
  };
});

// Import after mocks are set up
import type { AgentLifecycle, AgentRecord } from "../../src/types.js";
import { SHORT_ID_LENGTH } from "../../src/types.js";
import { buildAgentDetails, formatResultContent } from "../../src/record-result.js";
import { fakeCtx, fakePi, makeAgentRecord } from "../fixtures.js";
import { AgentManager } from "../../src/agents/agent-manager.js";
import {
  renderSubagentResult,
  renderAgentToolCall,
  renderAgentToolResult,
  registerAgentInvalidation,
  invalidateAgentRow,
  cleanupInvalidations,
} from "../../src/ui/renderer.js";
import { getManager } from "../../src/shell.js";

/* ------------------------------------------------------------------ */
/*  Helpers                                                           */
/* ------------------------------------------------------------------ */

const SHOW_COST = false;

const renderedText = () => renderedTextRows.join("\n");

/* ------------------------------------------------------------------ */
/*  Tests                                                             */
/* ------------------------------------------------------------------ */

describe("renderSubagentResult — completion visibility", () => {
  it.each([{ expanded: false }, { expanded: true }, {}])(
    "returns an empty component when hiding is enabled (%j)",
    (options) => {
      const result = renderSubagentResult(
        {
          content: '[Subagent "builder" a1b2c3d4 completed]\n\nVendor fetch fails on the first attempt.',
          details: { type: "builder", description: "Fix the flaky fetch test", status: "completed", turnCount: 3 },
        },
        options,
        defaultTheme,
        SHOW_COST,
        "id",
        true,
      );

      expect(result.children).toHaveLength(0);
      expect(renderedTextRows).toHaveLength(0);
    },
  );
});

describe("renderSubagentResult — worktree path display", () => {
  it("shows worktree path in details pane for a completed agent with stats", () => {
    const message = {
      content: "Agent output",
      details: {
        type: "builder",
        description: "Build something",
        turnCount: 5,
        worktreePath: "/wt/feature",
        status: "completed",
      },
    };

    renderSubagentResult(message, { expanded: false }, defaultTheme, SHOW_COST);

    const allText = renderedText();
    expect(allText).toContain("worktree: /wt/feature");
  });

  it("shows worktree path in fallback result line (no turnCount)", () => {
    const message = {
      content: "Agent output",
      details: {
        type: "builder",
        description: "Build something",
        worktreePath: "/wt/feature/packages/web",
      },
    };

    renderSubagentResult(message, { expanded: false }, defaultTheme, SHOW_COST);

    const allText = renderedText();
    expect(allText).toContain("worktree: /wt/feature/packages/web");
  });
});

/* ------------------------------------------------------------------ */
/*  Completion-card reply previews                                    */
/* ------------------------------------------------------------------ */

/**
 * A settled background agent's nudge exactly as emitIndividualNudge sends it: the envelope line over
 * formatResultContent output, details from buildAgentDetails.
 */
function nudge(
  result: string,
  lifecycle: Partial<AgentLifecycle>,
  opts: { error?: string; worktreePath?: string } = {},
) {
  const record = makeAgentRecord({
    result,
    ...(opts.error === undefined ? {} : { error: opts.error }),
    display: {
      description: "Fix the flaky fetch test",
      outputFile: "/tmp/pi-out.log",
      ...(opts.worktreePath === undefined ? {} : { worktreePath: opts.worktreePath }),
    },
    lifecycle: { startedAt: 1000, started: true, ...lifecycle },
  });
  return {
    content:
      `[Subagent "${record.display.type}" ${record.id.slice(0, SHORT_ID_LENGTH)} ${record.lifecycle.status}]\n\n` +
      formatResultContent(record),
    details: buildAgentDetails(record, { includeStats: true, includeStatus: true }),
  };
}

/** The same details bag an older session file holds: everything but the field added in this version. */
function withoutPreview(details: Record<string, unknown>): Record<string, unknown> {
  const { replyPreview: _preview, ...stored } = details;
  return stored;
}

describe("renderSubagentResult — collapsed reply preview row", () => {
  it("uses the supplied reply preview on a collapsed completion card", () => {
    renderSubagentResult(
      nudge("Vendor fetch fails on the first attempt.\n\nIt retries twice, then writes the log.", {
        status: "completed",
      }),
      { expanded: false },
      defaultTheme,
      SHOW_COST,
    );

    expect(renderedText()).toContain("  Vendor fetch fails on the first attempt.");
    expect(renderedText()).not.toContain("It retries twice");
  });
  it("does not reconstruct a preview for a stored message without replyPreview", () => {
    const message = nudge("Vendor fetch fails on the first attempt.", { status: "completed" });

    renderSubagentResult(
      { content: message.content, details: withoutPreview(message.details) },
      { expanded: false },
      defaultTheme,
      SHOW_COST,
    );

    expect(renderedText()).not.toContain("Vendor fetch fails on the first attempt.");
  });
  it("shows the complete reply when a completion card is expanded", () => {
    renderSubagentResult(
      nudge("Line one.\n\nLine two.", { status: "completed" }),
      { expanded: true },
      defaultTheme,
      SHOW_COST,
    );

    const body = markdownSources.join("\n");
    expect(body).toContain("Line one.");
    expect(body).toContain("Line two.");
    expect(body.match(/Line one\./g)).toHaveLength(1);
  });
  it("shows the reply preview even when a nudge carries no stats", () => {
    const message = nudge("Line one.\n\nLine two.", { status: "completed" });
    const { turnCount: _turnCount, ...detailsWithoutStats } = message.details;

    renderSubagentResult(
      { content: message.content, details: detailsWithoutStats },
      { expanded: false },
      defaultTheme,
      SHOW_COST,
    );

    const card = renderedText();
    expect(card).toContain("Line one.");
    expect(card).toContain("Fix the flaky fetch test");
    expect(card).not.toContain("5 uses");
  });
});

/* ------------------------------------------------------------------ */
/*  The card a settlement message with no usage accounting gets        */
/* ------------------------------------------------------------------ */

/**
 * A Workflow run's settlement message exactly as the Nudge batch sends it: the run's own header over
 * the one text it published, details from the snapshot built without stats.
 */
function workflowNudge(status: AgentLifecycle["status"], text = "two findings, one nit") {
  const record = makeAgentRecord({
    id: "aaaaaaaa1111",
    ...(status === "completed" ? { result: text } : { error: text }),
    display: { type: "audit" as AgentRecord["display"]["type"], description: "audit the diff" },
    lifecycle: { status, startedAt: 1000, completedAt: 61_000, started: true },
    workflow: { name: "audit", prompt: "audit the diff", remoteId: "wf-1", progress: [] },
  });
  return {
    content: `[Workflow "audit" ${record.id.slice(0, SHORT_ID_LENGTH)} ${status}]\n\n${text}`,
    details: { ...buildAgentDetails(record, { includeStatus: true, includeStats: false }), kind: "workflow" },
  };
}

describe("renderSubagentResult — a run with no usage accounting", () => {
  it("uses workflow identity and published text on its result card", () => {
    renderSubagentResult(workflowNudge("completed"), { expanded: true }, defaultTheme, SHOW_COST);

    const card = renderedText();
    expect(card).toContain("audit workflow");
    expect(card).toContain("audit the diff");
    expect(card).not.toMatch(/\d+ uses|\d+ turns/);
    expect(markdownSources.join("\n")).toContain("two findings, one nit");

    renderedTextRows.length = 0;
    renderSubagentResult(workflowNudge("error", "audit failed"), { expanded: true }, defaultTheme, SHOW_COST);
    expect(renderedText()).toContain("✗");
  });
  it("collapses to the reply preview the snapshot carries", () => {
    renderSubagentResult(workflowNudge("completed"), { expanded: false }, defaultTheme, SHOW_COST);

    expect(renderedText()).toContain("two findings, one nit");
  });
});

describe("renderAgentToolResult — final answer", () => {
  it("strips terminal control sequences before markdown parses the expanded foreground answer", () => {
    renderAgentToolResult(
      {
        content: [{ type: "text", text: "**bold**\u001b[31m finding" }],
        details: { description: "Review the diff", turnCount: 2 },
      },
      { expanded: true },
      defaultTheme,
      SHOW_COST,
    );

    expect(markdownSources).toEqual(["**bold** finding"]);
  });
});

describe("renderAgentToolResult — background agent expansion", () => {
  const backgroundResult = {
    content: [{ type: "text", text: "[Agent queued] Success! You delegated to an agent." }],
    details: {
      type: "builder",
      description: "Fix vendor approach",
      agentId: "agent-abc-123",
      status: "queued",
    },
  };

  describe("expanded", () => {
    const launched = {
      ...backgroundResult,
      details: {
        ...backgroundResult.details,
        modelName: "Sonnet",
        modelId: "claude-sonnet-4-5",
        thinkingLevel: "high",
      },
    };
    const args = { prompt: "Fix it\nthoroughly" };
    it("reveals launch details only when a background result is expanded", () => {
      renderAgentToolResult(launched, { expanded: false }, defaultTheme, SHOW_COST, "id", { args });
      const collapsed = renderedText();
      expect(collapsed).toContain("Fix vendor approach");
      expect(collapsed).not.toContain("Fix it");
      expect(collapsed).not.toContain("agent id:");

      renderedTextRows.length = 0;
      renderAgentToolResult(launched, { expanded: true }, defaultTheme, SHOW_COST, "id", { args });
      const expanded = renderedText();
      expect(expanded).toContain("model: claude-sonnet-4-5 • high");
      expect(expanded).toContain("agent id: agent-abc-123");
      expect(expanded).toContain("Fix it");
      expect(expanded).toContain("thoroughly");
    });
  });
});

describe("renderAgentToolCall", () => {
  it("shows model override when present", () => {
    renderAgentToolCall({ agent: "builder", _modelOverride: "claude-3" }, defaultTheme);

    const allText = renderedText();
    expect(allText).toContain("(claude-3)");
  });

  it.each([
    { background: false, fallback: "▸" },
    { background: true, fallback: "◆" },
  ])(
    "uses the call's actual record, then falls back after Clear (background=$background)",
    async ({ background, fallback }) => {
      const manager = new AgentManager();
      vi.mocked(getManager).mockReturnValue(manager);
      try {
        const id = manager.spawn(fakePi(), fakeCtx(), "builder", "task", {
          description: "task",
          signal: AbortSignal.abort(),
        });
        const toolCallId = "call-1";
        manager.getRecord(id)!.display.toolCallId = toolCallId;
        const context = { toolCallId, state: {} };

        renderAgentToolCall({ agent: "builder", run_in_background: background }, defaultTheme, context);
        expect(manager.clear(id)).toBe(true);
        renderAgentToolCall({ agent: "builder" }, defaultTheme, context);

        expect(renderedTextRows).toEqual(["■ Builder", `${fallback} Builder`]);
      } finally {
        vi.mocked(getManager).mockReturnValue(null);
        await manager.dispose();
      }
    },
  );

  it("invalidates the current row callback once, then drops it on cleanup", () => {
    const previous = vi.fn();
    const current = vi.fn();
    registerAgentInvalidation("agent-1", previous);
    registerAgentInvalidation("agent-1", current);

    invalidateAgentRow("agent-1");
    cleanupInvalidations();
    invalidateAgentRow("agent-1");

    expect(previous).not.toHaveBeenCalled();
    expect(current).toHaveBeenCalledOnce();
  });
});
