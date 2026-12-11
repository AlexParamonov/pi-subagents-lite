/**
 * worktree-widget-display.test.ts — the worktree label in the widget, through the public render seam.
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

describe("widget worktree label", () => {
  let widget: AgentWidget;
  let manager: AgentManager;
  let activity: Map<string, LiveView>;

  beforeEach(() => {
    manager = makeMockManager([]);
    activity = new Map();
    widget = new AgentWidget(manager, (id) => activity.get(id));
  });

  it("shows the worktree label on the metadata line in full mode", () => {
    const agent = makeRunningAgent("a1", { worktreeLabel: "feature/packages/web" });
    activity.set("a1", makeActivity("a1"));
    manager.listAgents = () => [agent];

    const lines = renderWidgetLines(widget);
    const metadataLine = lines.find((l: string) => l.includes("feature/packages/web"));
    expect(metadataLine).toContain("@");
  });

  it("renders no @-prefixed garbage for an agent without a worktree", () => {
    const agent = makeRunningAgent("a1");
    activity.set("a1", makeActivity("a1"));
    manager.listAgents = () => [agent];

    const lines = renderWidgetLines(widget);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join(" ")).not.toContain("@");
  });

  it("hides the label in compact mode", () => {
    widget.setCompactMode(true);
    widget.setWidgetShortcut(true);
    widget.setMaxLinesCompact(20);
    const agent = makeRunningAgent("a1", { worktreeLabel: "feature/packages/web" });
    activity.set("a1", makeActivity("a1"));
    manager.listAgents = () => [agent];

    const lines = renderWidgetLines(widget);
    expect(lines.some((l: string) => l.includes("feature/packages/web"))).toBe(false);
  });
});
