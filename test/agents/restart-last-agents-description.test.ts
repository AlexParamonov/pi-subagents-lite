/**
 * restart-last-agents-description.test.ts — The description a replayed Agent call is
 * re-spawned and reported under.
 *
 * Seam: handleRestartLastAgents → resolveAndSpawn → coordinator.spawn intent and the
 * labels it collects. A historical call that carries no description is described by the
 * first line of its prompt, capped at 80 characters.
 */

import { describe, it, expect, vi, beforeEach } from "vite-plus/test";
import type { ExtensionCommandContext, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import type { JsonObject, ToolCall } from "@earendil-works/pi-ai";
import { fakeCtx, shellMock } from "../fixtures.js";
import { asCommandContext } from "../pi-boundaries.js";
import type { AgentRecord } from "../../src/types.js";
import type { SpawnIntent, SpawnResult } from "../../src/spawn/spawn-coordinator.js";
import type { AgentConfig } from "../../src/agents/types.js";
import type { TypeResolution } from "../../src/agents/agent-types.js";

const { mockCoordinatorSpawn, mockGetAgentConfig } = vi.hoisted(() => ({
  mockCoordinatorSpawn: vi.fn<(pi: unknown, ctx: unknown, intent: SpawnIntent) => Promise<SpawnResult>>(async () => ({
    agentId: "agent-id-1",
    record: fakeRecord(),
    isBackground: true,
  })),
  mockGetAgentConfig: vi.fn<() => AgentConfig | undefined>(() => ({
    name: "general-purpose",
    description: "Test agent",
    systemPrompt: "test prompt",
    maxTurns: 25,
  })),
}));

function fakeRecord(): AgentRecord {
  return {
    id: "agent-id-1",
    display: { type: "general-purpose", description: "Do it" },
    lifecycle: { status: "running", startedAt: Date.now(), started: false },
    execution: { settled: false, settlementCount: 0 },
    stats: {
      lifetimeUsage: { input: 0, output: 0, cacheWrite: 0, cost: 0 },
      toolUses: 0,
      compactionCount: 0,
    },
  };
}

vi.mock("../../src/agents/agent-types.js", () => ({
  resolveTypeOrDiscover: vi.fn(async (type: string): Promise<TypeResolution> => ({ kind: "resolved", key: type })),
  getAgentConfig: mockGetAgentConfig,
  resolveType: vi.fn((type: string) => ({ kind: "resolved", key: type })),
  discoverNewAgents: vi.fn(async () => 0),
}));

vi.mock("../../src/shell.js", () =>
  shellMock({
    coordinator: { spawn: mockCoordinatorSpawn },
    store: {
      get agent() {
        return {
          graceTurns: 6,
          forceBackground: false,
          defaultMaxTurns: 25,
        };
      },
      modelFor: () => "",
    },
  }),
);

import { handleRestartLastAgents } from "../../src/agents/restart-last-agents.js";

/** A session history holding one Agent tool call with the given arguments. */
function historyWithCall(args: JsonObject): ExtensionCommandContext {
  const entry = {
    type: "message",
    id: "a1",
    parentId: null,
    timestamp: new Date().toISOString(),
    message: {
      role: "assistant",
      content: [
        { type: "toolCall", id: "tc-1", name: "Agent", arguments: args } satisfies ToolCall & { type: "toolCall" },
      ],
    },
  } as SessionMessageEntry;
  const ctx = asCommandContext(fakeCtx());
  vi.mocked(ctx.sessionManager.getEntries).mockReturnValue([entry]);
  return ctx;
}

function lastSpawnDescription(): string {
  return mockCoordinatorSpawn.mock.calls[0][2].description;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("a replayed Agent call without a description", () => {
  it("is re-spawned and reported under the first line of its prompt", async () => {
    const result = await handleRestartLastAgents(historyWithCall({ prompt: "Audit the diff\nthen summarise" }));

    expect(result).toEqual({ restarted: ["general-purpose: Audit the diff"], skipped: [] });
    expect(lastSpawnDescription()).toBe("Audit the diff");
  });

  it("caps a first line longer than 80 characters", async () => {
    const line = "x".repeat(97);

    const result = await handleRestartLastAgents(historyWithCall({ prompt: `${line}\nthen summarise` }));

    expect(result.restarted).toEqual([`general-purpose: ${"x".repeat(80)}`]);
    expect(lastSpawnDescription()).toBe("x".repeat(80));
  });
});

describe("a replayed Agent call with a description", () => {
  it("is re-spawned and reported under that description", async () => {
    const result = await handleRestartLastAgents(
      historyWithCall({ prompt: "first\nsecond", description: "Given description" }),
    );

    expect(result).toEqual({ restarted: ["general-purpose: Given description"], skipped: [] });
    expect(lastSpawnDescription()).toBe("Given description");
  });
});
