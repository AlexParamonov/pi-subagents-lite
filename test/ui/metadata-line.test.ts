/**
 * metadata-line.test.ts — where the model/thinking tag lands, through the widget's render seam.
 */

import { describe, it, expect, vi, beforeEach } from "vite-plus/test";
import { agentConfigMock } from "../agent-types-mock.js";
import type { AgentManager } from "../../src/agents/agent-manager.js";
import type { LiveView } from "../../src/types.js";
import { AgentWidget } from "../../src/ui/agent-widget.js";
import { makeMockManager, renderWidgetLines, makeRunningAgent, makeActivity } from "./widget-helpers.js";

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

const MODEL_THINKING_OPTS = {
  invocation: { modelName: "haiku", thinkingLevel: "medium" as const },
  withSession: true,
};

describe("metadata line assembly", () => {
  let widget: AgentWidget;
  let manager: AgentManager;
  let activity: Map<string, LiveView>;

  beforeEach(() => {
    manager = makeMockManager([]);
    activity = new Map();
    widget = new AgentWidget(manager, (id) => activity.get(id));
  });

  it("moves model + thinking from header to metadata line when placement is 'metadata'", () => {
    widget.setCompactMode(false);
    widget.setModelThinkingPlacement("metadata");
    const agent = makeRunningAgent("a1", MODEL_THINKING_OPTS);
    activity.set("a1", makeActivity("a1"));
    manager.listAgents = () => [agent];

    const lines = renderWidgetLines(widget);

    expect(lines[1]).not.toContain("(haiku • medium)");
    expect(lines[2]).toContain("haiku • medium");
  });

  it("keeps model + thinking in the header in compact mode regardless of placement", () => {
    widget.setForceCompact(true);
    widget.setModelThinkingPlacement("metadata");
    const agent = makeRunningAgent("a1", MODEL_THINKING_OPTS);
    activity.set("a1", makeActivity("a1"));
    manager.listAgents = () => [agent];

    expect(renderWidgetLines(widget)[1]).toContain("(haiku • medium)");
  });
});
