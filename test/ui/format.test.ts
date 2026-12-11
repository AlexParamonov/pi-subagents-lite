/**
 * format.test.ts — Tests for display formatting helpers.
 *
 * buildStatsParts accepts a `visible` parameter controlling which stat
 * parts appear in the output. All flags default to true for backward
 * compatibility.
 *
 * getDisplayName resolves the display name for any agent type (visible or
 * hidden) from the type registry, falling back to name / "Agent".
 */

import { describe, it, expect, beforeEach, vi } from "vite-plus/test";
import {
  buildStatsParts,
  formatToolDuration,
  getDisplayName,
  buildMetadataLineParts,
  describeActivity,
  formatPrograms,
  recordDescription,
  type BashActivity,
} from "../../src/ui/format.js";
import { registerAgents } from "../../src/agents/agent-types.js";
import type { AgentConfig } from "../../src/agents/types.js";
import type { AgentRecord } from "../../src/types.js";
import { asAgentSession } from "../pi-boundaries.js";

// Mutable mock store state for testing functions that depend on getStore()
let mockShowAgentColors = true;

vi.mock("../../src/shell.js", () => ({
  getStore: () => ({
    agent: {
      get showAgentColors() {
        return mockShowAgentColors;
      },
    },
  }),
}));

const mockTheme = {
  fg: (_color: string, text: string) => text,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => text,
};

const allStats = {
  toolUses: 5,
  turnCount: 3,
  maxTurns: 30,
  input: 1000,
  output: 500,
  contextPercent: 50,
  compactions: 2,
  cost: 1.23,
  durationMs: 65000,
};

describe("buildStatsParts — visible flag: showTools", () => {
  it("excludes toolUses when showTools is false", () => {
    const parts = buildStatsParts(allStats, mockTheme, { showTools: false });
    expect(parts.some((p) => p.includes("⚒"))).toBe(false);
  });
});

describe("buildStatsParts — visible flag: showTurns", () => {
  it("excludes turns when showTurns is false", () => {
    const parts = buildStatsParts(allStats, mockTheme, { showTurns: false });
    expect(parts.some((p) => p.includes("⟳"))).toBe(false);
  });

  it("includes turns when showTurns is true (default)", () => {
    const parts = buildStatsParts(allStats, mockTheme);
    expect(parts.some((p) => p.includes("⟳"))).toBe(true);
  });
});

describe("buildStatsParts — visible flag: showInput/showOutput", () => {
  it("excludes token display when showInput and showOutput are both false", () => {
    const parts = buildStatsParts(allStats, mockTheme, { showInput: false, showOutput: false });
    expect(parts.some((p) => p.includes("↑") || p.includes("↓"))).toBe(false);
  });

  it("excludes only input when showInput is false", () => {
    const parts = buildStatsParts(allStats, mockTheme, { showInput: false });
    expect(parts.some((p) => p.includes("↑"))).toBe(false);
    expect(parts.some((p) => p.includes("↓"))).toBe(true);
  });

  it("excludes only output when showOutput is false", () => {
    const parts = buildStatsParts(allStats, mockTheme, { showOutput: false });
    expect(parts.some((p) => p.includes("↑"))).toBe(true);
    expect(parts.some((p) => p.includes("↓"))).toBe(false);
  });
});

describe("buildStatsParts — visible flag: showContext", () => {
  it("excludes context percent and compactions when showContext is false", () => {
    const parts = buildStatsParts(allStats, mockTheme, { showContext: false });
    expect(parts.some((p) => p.includes("%"))).toBe(false);
    expect(parts.some((p) => p.includes("↻"))).toBe(false);
  });

  it("includes context percent when showContext is true (default)", () => {
    const parts = buildStatsParts(allStats, mockTheme);
    expect(parts.some((p) => p.includes("%"))).toBe(true);
    expect(parts.some((p) => p.includes("↻"))).toBe(true);
  });
});

describe("buildStatsParts — visible flag: showCost", () => {
  it("excludes cost when showCost is false", () => {
    const parts = buildStatsParts(allStats, mockTheme, { showCost: false });
    expect(parts.some((p) => p.includes("$"))).toBe(false);
  });

  it("includes cost when showCost is true (default)", () => {
    const parts = buildStatsParts(allStats, mockTheme);
    expect(parts.some((p) => p.includes("$"))).toBe(true);
  });
});

describe("buildStatsParts — visible flag: showTime", () => {
  it("excludes time when showTime is false", () => {
    const parts = buildStatsParts(allStats, mockTheme, { showTime: false });
    expect(parts.some((p) => p.includes("m") || p.includes("s") || p.includes("<1s"))).toBe(false);
  });

  it("includes time when durationMs is provided and showTime is true", () => {
    const parts = buildStatsParts(allStats, mockTheme);
    expect(parts.some((p) => p.includes("1m"))).toBe(true);
  });
});

describe("buildStatsParts — all visible flags false", () => {
  it("returns empty array when all flags are false", () => {
    const parts = buildStatsParts(allStats, mockTheme, {
      showTools: false,
      showTurns: false,
      showInput: false,
      showOutput: false,
      showContext: false,
      showCost: false,
      showTime: false,
    });
    expect(parts).toEqual([]);
  });
});

describe("buildStatsParts — cost behavior", () => {
  it("does not include cost when not provided", () => {
    const parts = buildStatsParts(
      {
        toolUses: 5,
        turnCount: 3,
        maxTurns: 30,
        input: 1000,
        output: 500,
        contextPercent: 50,
        compactions: 2,
        durationMs: 65000,
      },
      mockTheme,
    );
    expect(parts.some((p) => p.includes("$"))).toBe(false);
  });

  it("does not include cost when cost is 0", () => {
    const parts = buildStatsParts({ ...allStats, cost: 0 }, mockTheme);
    expect(parts.some((p) => p.includes("$"))).toBe(false);
  });

  it("includes cost formatted as dollar amount", () => {
    const parts = buildStatsParts(allStats, mockTheme);
    expect(parts.some((p) => /^\$\d+\.\d{2}$/.test(p))).toBe(true);
  });
});

describe("getDisplayName", () => {
  beforeEach(() => {
    const agents = new Map<string, AgentConfig>();

    agents.set("visible-agent", {
      name: "visible-agent",
      displayName: "Visible Agent Display",
      description: "A visible agent",
      systemPrompt: "test",
    });

    agents.set("hidden-agent", {
      name: "hidden-agent",
      displayName: "Hidden Agent Display",
      description: "A hidden agent",
      hidden: true,
      systemPrompt: "test",
    });

    agents.set("no-display-name", {
      name: "no-display-name",
      description: "An agent without displayName",
      systemPrompt: "test",
    });

    registerAgents(agents);
  });

  it("returns displayName for visible agents", () => {
    expect(getDisplayName("visible-agent")).toBe("Visible Agent Display");
  });

  it("returns displayName for hidden agents", () => {
    // Hidden agents resolve from their own config, not general-purpose's "Agent".
    expect(getDisplayName("hidden-agent")).toBe("Hidden Agent Display");
  });

  it("falls back to name when displayName is not set", () => {
    expect(getDisplayName("no-display-name")).toBe("no-display-name");
  });

  it("falls back to 'Agent' when agent type is not found", () => {
    expect(getDisplayName("non-existent-agent")).toBe("Agent");
  });
});

function makeAgentRecord(overrides?: Partial<AgentRecord>): AgentRecord {
  return {
    id: "test-agent",
    lifecycle: { status: "running", startedAt: Date.now() - 60000, started: true },
    display: {
      type: "builder",
      description: "Test agent",
      worktreeLabel: undefined,
      outputFile: undefined,
      invocation: { modelName: "haiku", thinkingLevel: "medium" },
    },
    execution: {
      settled: false,
      settlementCount: 0,
      session: asAgentSession({ model: { id: "haiku", name: "Haiku" }, thinkingLevel: "medium" }),
    },
    stats: {
      toolUses: 5,
      compactionCount: 0,
      lifetimeUsage: { input: 1000, output: 500, cacheWrite: 0, cost: 0 },
      turnCount: 3,
      maxTurns: 30,
    },
    ...overrides,
  };
}

describe("buildMetadataLineParts", () => {
  describe("part order", () => {
    it("omits model/thinking by default (placement defaults to 'header')", () => {
      const agent = makeAgentRecord({
        display: {
          type: "builder",
          description: "Test",
          worktreeLabel: "my-feature",
          outputFile: undefined,
          invocation: { modelName: "haiku", thinkingLevel: "medium" },
        },
      });
      const parts = buildMetadataLineParts(agent, "name");
      // Default placement is 'header' - model/thinking stays out of the metadata line
      expect(parts[0]).toBe("@my-feature");
      expect(parts.length).toBe(1);
    });
  });

  describe("model display style", () => {
    it("uses model name when style is 'name'", () => {
      const agent = makeAgentRecord({
        display: {
          type: "builder",
          description: "Test",
          invocation: { modelName: "haiku", thinkingLevel: undefined },
        },
        execution: {
          settled: false,
          settlementCount: 0,
          session: asAgentSession({ model: { id: "claude-3-haiku", name: "Haiku" } }),
        },
      });
      const parts = buildMetadataLineParts(agent, "name", undefined, "metadata");
      expect(parts[0]).toBe("Haiku");
    });

    it("uses model id when style is 'id'", () => {
      const agent = makeAgentRecord({
        display: {
          type: "builder",
          description: "Test",
          invocation: { modelName: "haiku", thinkingLevel: undefined },
        },
        execution: {
          settled: false,
          settlementCount: 0,
          session: asAgentSession({ model: { id: "claude-3-haiku", name: "Haiku" } }),
        },
      });
      const parts = buildMetadataLineParts(agent, "id", undefined, "metadata");
      expect(parts[0]).toBe("claude-3-haiku");
    });
  });
});

describe("describeActivity", () => {
  it("does not truncate response text longer than 60 characters", () => {
    const longResponse = "a".repeat(100);
    const result = describeActivity(new Map(), longResponse);
    expect(result.length).toBe(100);
    expect(result).toBe(longResponse);
  });

  // The activity line is this function's only output, so each row pins one decision by the tokens that
  // decision puts in the line or keeps out, not by the whole sentence.
  it.each([
    {
      name: "shows the sampled programs of a bash call",
      tools: [["bash_1", "bash"]],
      bash: { programs: ["sleep", "cat"] },
      has: ["sleep", "cat"],
    },
    {
      // An empty sample must be invisible: the line is the one an un-timed call gets.
      name: "shows nothing sampled while no sample has landed yet",
      tools: [["bash_1", "bash"]],
      bash: { programs: [] },
      sameAsUntimed: true,
    },
    {
      name: "counts parallel bash calls as calls, not as files",
      tools: [
        ["bash_1", "bash"],
        ["bash_2", "bash"],
      ],
      has: ["2 commands"],
    },
    {
      name: "lets the programs speak instead of the call count",
      tools: [
        ["bash_1", "bash"],
        ["bash_2", "bash"],
      ],
      bash: { programs: ["make"] },
      has: ["make"],
    },
    {
      // A tool named "running command" (unmapped, or a future powershell label) shares bash's label.
      name: "attributes the programs to the bash call, not to a tool with the same label",
      tools: [["x1", "running command"]],
      bash: { programs: ["make"] },
      has: ["running command"],
      hasNot: ["make", "running:"],
    },
    {
      // Below a second the age would flicker on every repaint: the line is the one an un-timed call gets.
      name: "keeps an under-a-second age out of the line",
      tools: [["bash_1", "bash"]],
      bash: { elapsedMs: 999 },
      sameAsUntimed: true,
    },
    {
      name: "shows the bash call's age once it passes a second",
      tools: [["bash_1", "bash"]],
      bash: { elapsedMs: 12_000 },
      has: ["(12s)"],
    },
    {
      name: "puts the age on the bash part the moment it passes a second, and leaves the other part alone",
      tools: [
        ["read_1", "read"],
        ["bash_1", "bash"],
        ["bash_2", "bash"],
      ],
      bash: { elapsedMs: 1_000 },
      has: ["reading", "commands (1s)"],
      hasNot: ["reading ("],
    },
    {
      name: "keeps counting tools that share one label",
      tools: [
        ["grep_1", "grep"],
        ["find_1", "find"],
      ],
      has: ["2 patterns"],
    },
    {
      name: "keeps bash's programs out of a line without a bash call",
      tools: [["read_1", "read"]],
      bash: { programs: ["make"] },
      hasNot: ["make"],
    },
  ] satisfies {
    name: string;
    tools: [string, string][];
    bash?: BashActivity;
    has?: string[];
    hasNot?: string[];
    sameAsUntimed?: boolean;
  }[])("$name", ({ tools, bash, has = [], hasNot = [], sameAsUntimed }) => {
    const line = describeActivity(new Map(tools), undefined, bash);
    for (const token of has) expect(line).toContain(token);
    for (const token of hasNot) expect(line).not.toContain(token);
    if (sameAsUntimed) expect(line).toBe(describeActivity(new Map(tools)));
  });
});

describe("formatPrograms", () => {
  it.each([
    // First-seen order, not alphabetical: a permuted fixture is what makes the ordering rule fail
    // if it is replaced by a sort.
    { names: ["make", "sleep", "cat", "sleep"], expected: "make, sleep \u00d72, cat" },
    { names: ["a", "b", "c", "d", "e", "f", "g"], expected: "a, b, c, d +3" },
    { names: ["a", "a", "b", "c", "d", "e", "e"], expected: "a \u00d72, b, c, d +1" },
  ])("$names -> $expected", ({ names, expected }) => {
    expect(formatPrograms(names)).toBe(expected);
  });
});

describe("recordDescription", () => {
  const endpoint = "http://127.0.0.1:4100";

  it("names a Workflow run by the first line of its task, then by the endpoint it went to", () => {
    const record = makeAgentRecord({
      display: { type: "builder", description: endpoint },
      workflow: { name: "audit", prompt: "Audit the diff\nthen summarise", remoteId: "wf-1" },
    });

    expect(recordDescription(record)).toBe(`Audit the diff  ${endpoint}`);
  });

  it("takes the first line that has content, trimmed, when the task opens with blank lines", () => {
    const record = makeAgentRecord({
      display: { type: "builder", description: endpoint },
      workflow: { name: "audit", prompt: "\n  \n  Audit the diff  \nsecond line", remoteId: "wf-1" },
    });

    expect(recordDescription(record)).toBe(`Audit the diff  ${endpoint}`);
  });

  it("keeps an agent record's own description", () => {
    const record = makeAgentRecord({ display: { type: "builder", description: "Reviews the diff" } });

    expect(recordDescription(record)).toBe("Reviews the diff");
  });
});

describe("formatToolDuration", () => {
  it("omits durations below a tenth of a second and formats longer runs", () => {
    expect(formatToolDuration(0)).toBeUndefined();
    expect(formatToolDuration(42)).toBeUndefined();
    expect(formatToolDuration(99)).toBeUndefined();
    expect(formatToolDuration(100)).toBe("0.1s");
    expect(formatToolDuration(999)).toBe("1.0s");
    expect(formatToolDuration(999.6)).toBe("1.0s");
    expect(formatToolDuration(1000)).toBe("1.0s");
    expect(formatToolDuration(4200)).toBe("4.2s");
    expect(formatToolDuration(59_940)).toBe("59.9s"); // still seconds at the minute boundary
    expect(formatToolDuration(90_000)).toBe("1m 30s");
    expect(formatToolDuration(7_384_000)).toBe("2h 3m 4s");
    expect(formatToolDuration(-5)).toBeUndefined();
  });
});
