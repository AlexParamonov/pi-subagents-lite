/**
 * agent-widget-status.test.ts — the status bar at its real decisions: which sections appear,
 * where the cost comes from, and when the line is shown or dropped.
 */

import { describe, it, expect, vi } from "vite-plus/test";
import { agentConfigMock } from "../agent-types-mock.js";
import type { AgentManager } from "../../src/agents/agent-manager.js";
import type { LiveView } from "../../src/types.js";
import { AgentWidget } from "../../src/ui/agent-widget.js";
import { makeMockManager, makeRunningAgent, makeFinishedAgent } from "./widget-helpers.js";

vi.mock("../../src/agents/agent-types.js", () => ({
  getConfig: (type: string) => ({
    displayName: type.charAt(0).toUpperCase() + type.slice(1),
    tools: [],
    maxTurns: undefined,
    thinkingLevel: undefined,
  }),
  getAgentConfig: agentConfigMock(),
}));

vi.mock("@earendil-works/pi-tui", () => ({
  truncateToWidth: (text: string, _width: number) => text,
  visibleWidth: (text: string) => text.length,
}));

function makeUICtx() {
  return {
    setStatus: vi.fn<(key: string, text?: string) => void>(),
    setWidget: vi.fn(),
  };
}

/** Extract the status bar text from a widget's setStatus mock calls. */
function getStatusText(uiCtx: ReturnType<typeof makeUICtx>): string | undefined {
  const call = uiCtx.setStatus.mock.calls.find((c: unknown[]) => c[0] === "subagents");
  return call?.[1] as string | undefined;
}

describe("status bar format", () => {
  let uiCtx: ReturnType<typeof makeUICtx>;
  let activity: Map<string, LiveView>;
  let manager: AgentManager;
  let widget: AgentWidget;

  function mount(agents: ReturnType<typeof makeRunningAgent>[], cost = 0, done = 0) {
    uiCtx = makeUICtx();
    activity = new Map();
    manager = makeMockManager([], cost, done);
    widget = new AgentWidget(manager, (id) => activity.get(id));
    widget.setShowCost(true);
    widget.setUICtx(uiCtx);
    manager.listAgents = () => agents;
    widget.update();
  }

  it("shows the active count, done count and cost together", () => {
    const a1 = makeRunningAgent("a1");
    a1.stats.lifetimeUsage.cost = 0;
    mount([a1], 0.12, 5);

    expect(getStatusText(uiCtx)).toContain("◈ Agents: 1 active · 5 done · ");
  });

  it("omits the active count when nothing is active", () => {
    mount([makeFinishedAgent("f1")], 0.5, 3);

    const text = getStatusText(uiCtx);
    expect(text).not.toContain("active");
    expect(text).toContain("done");
  });

  it("omits the cost when it is zero", () => {
    const a1 = makeRunningAgent("a1");
    a1.stats.lifetimeUsage.cost = 0;
    mount([a1], 0, 2);

    expect(getStatusText(uiCtx)).not.toContain("$");
  });
});

describe("status bar cost from accumulator", () => {
  function mount(cost: number, done: number, showCost: boolean, agentCost: number) {
    const uiCtx = makeUICtx();
    const manager = makeMockManager([], cost, done);
    const widget = new AgentWidget(manager, () => undefined);
    widget.setShowCost(showCost);
    widget.setUICtx(uiCtx);
    const agent = makeRunningAgent("a1");
    agent.stats.lifetimeUsage.cost = agentCost;
    manager.listAgents = () => [agent];
    widget.update();
    return getStatusText(uiCtx);
  }

  it("adds the session accumulator to the running agents' cost", () => {
    expect(mount(1.23, 2, true, 0.05)).toContain("$1.28");
  });

  it("shows accumulated cost even when no running agent has cost", () => {
    expect(mount(2.5, 1, true, 0)).toContain("$2.50");
  });

  it("hides cost when showCost is false", () => {
    expect(mount(1.5, 1, false, 0.05)).not.toContain("$");
  });
});

describe("status line lifecycle (record-existence-driven)", () => {
  it("stays visible after rows age out of the retention window", () => {
    const uiCtx = makeUICtx();
    const manager = makeMockManager([], 0.01, 2);
    const widget = new AgentWidget(manager, () => undefined);
    widget.setShowCost(true);
    widget.setUICtx(uiCtx);

    const finished = makeFinishedAgent("f1"); // 30s old, inside the default 1-min window
    manager.listAgents = () => [finished];
    widget.update();

    finished.lifecycle.completedAt = Date.now() - 5 * 60_000;
    widget.update();

    expect(uiCtx.setWidget).toHaveBeenCalledWith("agents", undefined);
    expect(uiCtx.setStatus).not.toHaveBeenCalledWith("subagents", undefined);
    expect(getStatusText(uiCtx)).toContain("2 done");
  });

  it("hides the status line when zero records exist (Clear)", () => {
    const uiCtx = makeUICtx();
    const manager = makeMockManager([], 0.01, 2);
    const widget = new AgentWidget(manager, () => undefined);
    widget.setShowCost(true);
    widget.setUICtx(uiCtx);

    const finished = makeFinishedAgent("f1");
    manager.listAgents = () => [finished];
    widget.update();

    manager.listAgents = () => [];
    widget.update();

    expect(uiCtx.setStatus).toHaveBeenCalledWith("subagents", undefined);
    expect(uiCtx.setWidget).toHaveBeenCalledWith("agents", undefined);
  });

  it("re-shows with the active count when a new record spawns after a full clear", () => {
    const uiCtx = makeUICtx();
    const manager = makeMockManager([], 0, 0);
    const widget = new AgentWidget(manager, () => undefined);
    widget.setUICtx(uiCtx);

    manager.listAgents = () => [];
    widget.update();

    const queued = makeRunningAgent("q1");
    queued.lifecycle = { status: "queued", startedAt: Date.now(), started: false };
    manager.listAgents = () => [queued];
    widget.update();

    expect(getStatusText(uiCtx)).toContain("◈ Agents: 1 active");
    expect(uiCtx.setWidget).toHaveBeenCalledWith(
      "agents",
      expect.any(Function),
      expect.objectContaining({ placement: "aboveEditor" }),
    );
  });
});
