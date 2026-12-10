/**
 * agent-widget.test.ts — Tests for widget rendering.
 */

import { describe, it, expect, vi, beforeEach } from "vite-plus/test";
import { agentConfigMock } from "../agent-types-mock.js";
import type { AgentManager } from "../../src/agents/agent-manager.js";
import type { ProcessProbe } from "../../src/agents/process-probe.js";
import type { LiveView, AgentRecord } from "../../src/types.js";
import { AgentWidget, formatMs } from "../../src/ui/agent-widget.js";
import {
  makeMockManager,
  renderWidgetLines,
  makeRunningAgent,
  makeFinishedAgent,
  makeWorkflowRun,
  makeActivity,
} from "./widget-helpers.js";
import { asAgentSession } from "../pi-boundaries.js";

/* ------------------------------------------------------------------ */
/*  Mock setup                                                        */
/* ------------------------------------------------------------------ */

vi.mock("../../src/agents/agent-types.js", () => ({
  getConfig: (type: string) => ({
    displayName: type.charAt(0).toUpperCase() + type.slice(1),
    tools: [],
    maxTurns: undefined,
    thinkingLevel: undefined,
  }),
  getAgentConfig: agentConfigMock(),
}));

// ANSI-aware mocks for truncateToWidth and visibleWidth
// These mocks properly handle ANSI escape codes like the real implementation
// oxlint-disable-next-line no-control-regex -- ANSI color escapes contain a control character.
const ANSI_REGEX = /\x1b\[[0-9;]*m/g;

function stripAnsi(text: string): string {
  return text.replace(ANSI_REGEX, "");
}

vi.mock("@earendil-works/pi-tui", () => ({
  truncateToWidth: (text: string, width: number, ellipsis: string = "...") => {
    const visible = stripAnsi(text);
    if (visible.length <= width) return text;
    // Simplified truncation: just cut and add ellipsis
    // Real implementation preserves ANSI, but this mock verifies the interface
    const truncated = visible.slice(0, width - ellipsis.length);
    return truncated + ellipsis;
  },
  visibleWidth: (text: string) => stripAnsi(text).length,
}));

/** UI context mock with the real setStatus signature for typed call inspection. */
function makeUICtx() {
  return {
    setStatus: vi.fn<(key: string, text?: string) => void>(),
    setWidget: vi.fn(),
  };
}

/* ------------------------------------------------------------------ */
/*  Tests                                                             */
/* ------------------------------------------------------------------ */

describe("widget rendering format", () => {
  let widget: AgentWidget;
  let manager: AgentManager;
  let activity: Map<string, LiveView>;

  beforeEach(() => {
    manager = makeMockManager([]);
    activity = new Map();
    widget = new AgentWidget(manager, (id) => activity.get(id));
  });

  describe("last running agent", () => {
    it("uses 2-space prefix for last running agent header", () => {
      const agent = makeRunningAgent("a1");
      activity.set("a1", makeActivity("a1"));
      manager.listAgents = () => [agent];

      const lines = renderWidgetLines(widget);
      expect(lines[1]).toMatch(/^  /);
    });

    it("uses │ for last running agent activity line", () => {
      const agent = makeRunningAgent("a1");
      activity.set("a1", makeActivity("a1"));
      manager.listAgents = () => [agent];

      const lines = renderWidgetLines(widget);
      // Activity line is the second line (index 2, after heading)
      // Connector is colored with agent color (dim fallback)
      expect(lines[2]).toMatch(/^\[dim:  [│└]/);
    });

    it("places outputFile line before activity line", () => {
      const agent = makeRunningAgent("a1");
      agent.display.outputFile = "/tmp/pi-agent-outputs/test.log";
      activity.set("a1", makeActivity("a1"));
      manager.listAgents = () => [agent];

      const lines = renderWidgetLines(widget);
      // line[1] = header, line[2] = outputFile, line[3] = activity
      expect(lines[2]).toContain("tail -f");
      // Connector is colored with agent color (dim fallback)
      expect(lines[3]).toMatch(/^\[dim:  [│└]/);
      expect(lines[3]).toContain("reading");
    });

    it("activity line uses └ connector", () => {
      const agent = makeRunningAgent("a1");
      activity.set("a1", makeActivity("a1"));
      manager.listAgents = () => [agent];

      const lines = renderWidgetLines(widget);
      // Connector is colored with agent color (dim fallback)
      expect(lines[2]).toMatch(/^\[dim:  └/);
    });
  });

  describe("multiple running agents", () => {
    it("uses 2-space prefix for all agent headers", () => {
      const a1 = makeRunningAgent("a1");
      const a2 = makeRunningAgent("a2");
      activity.set("a1", makeActivity("a1"));
      activity.set("a2", makeActivity("a2"));
      manager.listAgents = () => [a1, a2];

      const lines = renderWidgetLines(widget);
      expect(lines[1]).toMatch(/^  /);
      expect(lines[3]).toMatch(/^  /);
    });

    it("uses spaces for all activity lines", () => {
      const a1 = makeRunningAgent("a1");
      const a2 = makeRunningAgent("a2");
      activity.set("a1", makeActivity("a1"));
      activity.set("a2", makeActivity("a2"));
      manager.listAgents = () => [a1, a2];

      const lines = renderWidgetLines(widget);
      // Connectors are colored with agent color (dim fallback)
      expect(lines[2]).toMatch(/^\[dim:  [│└]/);
      expect(lines[4]).toMatch(/^\[dim:  [│└]/);
    });

    it("places outputFile before activity for each running agent", () => {
      const a1 = makeRunningAgent("a1");
      a1.display.outputFile = "/tmp/out1.log";
      const a2 = makeRunningAgent("a2");
      a2.display.outputFile = "/tmp/out2.log";
      activity.set("a1", makeActivity("a1"));
      activity.set("a2", makeActivity("a2"));
      manager.listAgents = () => [a1, a2];

      const lines = renderWidgetLines(widget);
      // a1: header[1], outputFile[2], activity[3]; a2: header[4], outputFile[5], activity[6]
      expect(lines[2]).toContain("out1.log");
      expect(lines[3]).toContain("reading");
      expect(lines[5]).toContain("out2.log");
      expect(lines[6]).toContain("reading");
    });
  });

  describe("finished agents", () => {
    it("uses 2-space prefix for finished agent headers", () => {
      const a1 = makeFinishedAgent("a1");
      const a2 = makeFinishedAgent("a2");
      manager.listAgents = () => [a1, a2];

      const lines = renderWidgetLines(widget);
      expect(lines[1]).toMatch(/^  /);
      expect(lines[2]).toMatch(/^  /);
    });

    it("uses spaces for tail-f line of last finished agent", () => {
      const a1 = makeFinishedAgent("a1");
      a1.display.outputFile = "/tmp/pi-agent-outputs/test.log";
      manager.listAgents = () => [a1];
      const lines = renderWidgetLines(widget);
      // tail-f line should have spaces only (no connector)
      expect(lines[2]).toMatch(/^\[dim:\s{4}/);
      expect(lines[2]).toContain("tail -f");
    });

    it("outputFile lines use spaces for all finished agents", () => {
      const a1 = makeFinishedAgent("a1");
      a1.display.outputFile = "/tmp/out1.log";
      const a2 = makeFinishedAgent("a2");
      a2.display.outputFile = "/tmp/out2.log";
      manager.listAgents = () => [a1, a2];
      const lines = renderWidgetLines(widget);
      // All tail-f lines use spaces only (no connector) for finished agents
      expect(lines[2]).toMatch(/^\[dim:\s{4}/);
      expect(lines[4]).toMatch(/^\[dim:\s{4}/);
      expect(lines[2]).toContain("out1.log");
      expect(lines[4]).toContain("out2.log");
    });
  });

  describe("mixed running and finished", () => {
    it("uses 2-space prefix for all items regardless of type", () => {
      const running = makeRunningAgent("r1");
      const finished = makeFinishedAgent("f1");
      activity.set("r1", makeActivity("r1"));
      manager.listAgents = () => [finished, running];

      const lines = renderWidgetLines(widget);
      expect(lines[1]).toMatch(/^  /); // finished agent
      expect(lines[2]).toMatch(/^  /); // running agent
    });
  });
});

/* ------------------------------------------------------------------ */
/*  Compact mode and max lines tests                                 */
/* ------------------------------------------------------------------ */

describe("compact mode", () => {
  let widget: AgentWidget;
  let manager: AgentManager;
  let activity: Map<string, LiveView>;

  beforeEach(() => {
    manager = makeMockManager([]);
    activity = new Map();
    widget = new AgentWidget(manager, (id) => activity.get(id));
  });

  it("defaults to non-compact mode and renders multi-line", () => {
    const agent = makeRunningAgent("a1");
    activity.set("a1", makeActivity("a1"));
    manager.listAgents = () => [agent];

    const lines = renderWidgetLines(widget);
    // Full mode: heading + 1 header + 1 activity metadata line = 3 lines
    expect(lines.length).toBeGreaterThanOrEqual(3);
  });

  it("compact mode renders running agent as single line (no metadata lines)", () => {
    widget.setCompactMode(true);
    widget.setWidgetShortcut(true);
    const agent = makeRunningAgent("a1");
    activity.set("a1", makeActivity("a1"));
    manager.listAgents = () => [agent];

    const lines = renderWidgetLines(widget);
    // Heading + 1 line for compact agent (no activity metadata line)
    expect(lines).toHaveLength(2);
    // The agent line should contain the activity inline
    expect(lines[1]).toContain("reading");
  });

  it("full mode renders running agent with metadata lines", () => {
    widget.setCompactMode(false);
    const agent = makeRunningAgent("a1");
    activity.set("a1", makeActivity("a1"));
    manager.listAgents = () => [agent];

    const lines = renderWidgetLines(widget);
    // Heading + 1 header + 1 activity metadata line
    expect(lines.length).toBeGreaterThanOrEqual(3);
  });
});

describe("max lines configuration", () => {
  let widget: AgentWidget;
  let manager: AgentManager;
  let activity: Map<string, LiveView>;

  beforeEach(() => {
    manager = makeMockManager([]);
    activity = new Map();
    widget = new AgentWidget(manager, (id) => activity.get(id));
  });

  it("setMaxLines updates the full mode max lines", () => {
    widget.setMaxLines(8);
    const agents = Array.from({ length: 8 }, (_, i) => makeRunningAgent(`a${i}`));
    for (const a of agents) activity.set(a.id, makeActivity(a.id));
    manager.listAgents = () => agents;

    const lines = renderWidgetLines(widget);
    // Should be capped at 8 lines (1 heading + 7 body max)
    expect(lines.length).toBeLessThanOrEqual(8);
  });

  it("setMaxLinesCompact updates compact mode max lines", () => {
    widget.setCompactMode(true);
    widget.setWidgetShortcut(true);
    widget.setMaxLinesCompact(3);
    const agents = Array.from({ length: 5 }, (_, i) => makeRunningAgent(`a${i}`));
    for (const a of agents) activity.set(a.id, makeActivity(a.id));
    manager.listAgents = () => agents;

    const lines = renderWidgetLines(widget);
    // Should be capped at 3 lines (1 heading + 2 body max)
    expect(lines.length).toBeLessThanOrEqual(3);
  });

  it("shows overflow indicator when agents exceed max lines", () => {
    widget.setMaxLines(5);
    const agents = Array.from({ length: 10 }, (_, i) => makeRunningAgent(`a${i}`));
    for (const a of agents) activity.set(a.id, makeActivity(a.id));
    manager.listAgents = () => agents;

    const lines = renderWidgetLines(widget);
    const hasOverflow = lines.some((l: string) => l.includes("more"));
    expect(hasOverflow).toBe(true);
  });
});

describe("formatMs", () => {
  it("formats hours, minutes, and seconds", () => {
    expect(formatMs(3661000)).toBe("1h 1m 1s");
  });

  it("formats minutes and seconds only", () => {
    expect(formatMs(337500)).toBe("5m 37s");
  });

  it("formats seconds only", () => {
    expect(formatMs(10000)).toBe("10s");
  });

  it("formats exactly zero seconds as <1s", () => {
    expect(formatMs(0)).toBe("<1s");
  });

  it("formats values under 1 second as <1s", () => {
    expect(formatMs(999)).toBe("<1s");
  });

  it("rounds down seconds (no decimals)", () => {
    expect(formatMs(1999)).toBe("1s");
  });

  it("handles exactly 1 hour", () => {
    expect(formatMs(3600000)).toBe("1h");
  });

  it("handles hours and seconds, zero minutes", () => {
    expect(formatMs(3601000)).toBe("1h 1s");
  });

  it("handles non-finite values as <1s", () => {
    expect(formatMs(Infinity)).toBe("<1s");
    expect(formatMs(NaN)).toBe("<1s");
  });

  it("handles negative values as <1s", () => {
    expect(formatMs(-1000)).toBe("<1s");
  });

  it("formats large durations", () => {
    expect(formatMs(90061000)).toBe("25h 1m 1s");
  });

  it("formatMs(1000) is exactly 1s, not <1s", () => {
    expect(formatMs(1000)).toBe("1s");
  });
});

describe("getLiveView callback", () => {
  it("uses getLiveView to show tool activity for running agents", () => {
    const manager = makeMockManager([]);
    // Simulate coordinator's liveView map with real activity data
    const coordinatorViews = new Map<string, LiveView>();
    coordinatorViews.set("a1", {
      activeTools: new Map([
        ["read_123", "read"],
        ["bash_456", "bash"],
      ]),
      responseText: "",
    });

    const widget = new AgentWidget(manager, (id: string) => coordinatorViews.get(id));

    const agent = makeRunningAgent("a1");
    manager.listAgents = () => [agent];

    const lines = renderWidgetLines(widget);
    // lines[0] = heading, lines[1] = header (└─), lines[2] = activity metadata line
    expect(lines.length).toBeGreaterThanOrEqual(3);
    const metadataLine = lines[2];
    expect(metadataLine).toContain("reading");
    expect(metadataLine).toContain("running command");
    expect(metadataLine).not.toContain("thinking…");
  });

  it("shows how long the oldest bash call has been running, once past a second", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(100_000);
      const manager = makeMockManager([]);
      let startedAt = 99_500;
      manager.getToolStartedAt = (_agentId, toolCallId) => (toolCallId === "c1" ? startedAt : 99_900);
      const views = new Map<string, LiveView>([
        [
          "a1",
          {
            activeTools: new Map([
              ["c2", "bash"],
              ["c1", "bash"],
            ]),
            responseText: "",
          },
        ],
      ]);
      // A probe that finds nothing: the age comes from the watchdog clock, not from /proc.
      const noPrograms: ProcessProbe = { runningPrograms: () => Promise.resolve([]) };
      const widget = new AgentWidget(manager, (id: string) => views.get(id), noPrograms);
      widget.setShowBashPrograms(true);
      manager.listAgents = () => [makeRunningAgent("a1")];

      // Below a second the age would flicker on every repaint.
      const untimed = renderWidgetLines(widget)[2];

      startedAt = 88_000;
      const timed = renderWidgetLines(widget)[2];
      expect(timed).not.toBe(untimed);
      expect(timed).toContain("(12s)");

      // Off is the shipped default: the call is still reported, without anything sampled or timed.
      widget.setShowBashPrograms(false);
      expect(renderWidgetLines(widget)[2]).toBe(untimed);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns undefined for unknown agent", () => {
    const manager = makeMockManager([]);
    const liveViews = new Map<string, LiveView>();
    // liveViews has no entry for a1
    const widget = new AgentWidget(manager, (id: string) => liveViews.get(id));

    const agent = makeRunningAgent("a1");
    manager.listAgents = () => [agent];

    const lines = renderWidgetLines(widget);
    expect(lines.length).toBeGreaterThanOrEqual(3);
    // No activity data → shows thinking
    expect(lines[2]).toContain("thinking…");
  });

  it("shows getLiveView data for running agents", () => {
    const manager = makeMockManager([]);
    const liveViews = new Map<string, LiveView>();
    liveViews.set("a1", {
      activeTools: new Map([["read_1", "read"]]),
      responseText: "",
    });

    const widget = new AgentWidget(manager, (id: string) => liveViews.get(id));

    const agent = makeRunningAgent("a1");
    manager.listAgents = () => [agent];

    const lines = renderWidgetLines(widget);
    expect(lines.length).toBeGreaterThanOrEqual(3);
    expect(lines[2]).toContain("reading");
  });

  it("shows streaming response text from getLiveView", () => {
    const manager = makeMockManager([]);
    const liveViews = new Map<string, LiveView>();
    liveViews.set("a1", {
      activeTools: new Map(),
      responseText: "Here is my response to the user…",
    });

    const widget = new AgentWidget(manager, (id: string) => liveViews.get(id));

    const agent = makeRunningAgent("a1");
    manager.listAgents = () => [agent];

    const lines = renderWidgetLines(widget);
    expect(lines.length).toBeGreaterThanOrEqual(3);
    expect(lines[2]).toContain("Here is my response");
    expect(lines[2]).not.toContain("thinking…");
  });
});

/* ------------------------------------------------------------------ */
/*  Bash program sampling (widget-side)                                */
/* ------------------------------------------------------------------ */

describe("widget bash program sampling", () => {
  /** Fake probe: `sessions` gets one entry per sample taken, `settled()` drains the widget's handler. */
  function makeProbe(programs: string[], failing = false) {
    const sessions: string[] = [];
    let pending: Promise<string[]> = Promise.resolve([]);
    const probe: ProcessProbe = {
      runningPrograms: (sessionId) => {
        sessions.push(sessionId);
        pending = failing ? Promise.reject(new Error("EACCES")) : Promise.resolve(programs);
        return pending;
      },
    };
    return { probe, sessions, settled: () => pending.catch(() => {}) };
  }

  interface Host {
    programs?: string[];
    enabled?: boolean;
    failing?: boolean;
    /** `null` means this platform has no probe, so it must stay distinct from "not given". */
    probe?: ProcessProbe | null;
    /** Leave the setting alone, the way a caller that never synced the store does. */
    unset?: boolean;
    tools?: [string, string][];
    sessionManager?: Record<string, unknown>;
  }

  /** One running agent, painted through the render seam, with a bash call running by default. */
  function mountBash(options: Host = {}) {
    const fake = makeProbe(options.programs ?? ["sleep"], options.failing ?? false);
    const probe = options.probe === undefined ? fake.probe : options.probe;
    const manager = makeMockManager([]);
    const agent = makeRunningAgent("a1");
    agent.execution.session = asAgentSession({
      sessionManager: options.sessionManager ?? { getSessionId: () => "child-1" },
    });
    manager.listAgents = () => [agent];
    // A call that started an hour ago: an elapsed time in the line can only come from this feature.
    manager.getToolStartedAt = () => Date.now() - 3_600_000;
    const view: LiveView = { activeTools: new Map(options.tools ?? [["c1", "bash"]]), responseText: "" };
    const widget = new AgentWidget(manager, () => view, probe);
    if (!options.unset) widget.setShowBashPrograms(options.enabled ?? true);
    return {
      view,
      manager,
      sessions: fake.sessions,
      settled: fake.settled,
      activity: () => renderWidgetLines(widget)[2] ?? "",
    };
  }

  it.each([
    { name: "the setting is off", options: { enabled: false } satisfies Host, age: false },
    { name: "this platform has no probe", options: { probe: null } satisfies Host, age: false },
    { name: "nobody has set the setting", options: { unset: true } satisfies Host, age: false },
    { name: "no bash call is running", options: { tools: [["r1", "read"]] } satisfies Host, age: false },
    // The age comes from the watchdog's own clock, so a session that cannot name itself still has one.
    { name: "the session cannot say which session it is", options: { sessionManager: {} } satisfies Host, age: true },
  ])("takes no sample when $name", async ({ options, age }) => {
    const host = mountBash({ programs: ["sleep"], ...options });

    host.activity();
    await host.settled();

    expect(host.sessions).toEqual([]);
    expect(host.activity()).not.toContain("sleep");
    // A parenthesised age in the line can only come from this feature's clock reading.
    expect(/\(\d/.test(host.activity())).toBe(age);
  });

  it("keeps the activity line when the session throws on being asked which session it is", () => {
    const host = mountBash({
      sessionManager: {
        getSessionId: () => {
          throw new Error("unexpected session");
        },
      },
    });

    const line = host.activity();

    expect(host.sessions).toEqual([]);
    // Not an empty render: the call and its age are still there, only the programs are missing.
    expect(line).not.toBe("");
    expect(/\(\d/.test(line)).toBe(true);
    expect(line).not.toContain("sleep");
  });

  it("names the programs of the sampled session", async () => {
    const host = mountBash({ programs: ["sleep", "sleep", "cat"] });

    host.activity();
    await host.settled();

    expect(host.sessions).toEqual(["child-1"]);
    expect(host.activity()).toContain("sleep");
    expect(host.activity()).toContain("\u00d72");
    expect(host.activity()).toContain("cat");
  });

  it("samples once a second however often the widget repaints, and keeps the last programs meanwhile", async () => {
    vi.useFakeTimers();
    try {
      const host = mountBash();
      host.activity();
      host.activity();
      await host.settled();
      expect(host.sessions).toHaveLength(1);

      vi.advanceTimersByTime(1_100);
      const line = host.activity();
      expect(host.sessions).toHaveLength(2); // a second sample is in flight
      expect(line).toContain("sleep"); // the first one is still what the line says
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps sampling after the clock steps backwards", async () => {
    vi.useFakeTimers();
    try {
      const host = mountBash();
      host.activity();
      await host.settled();

      vi.setSystemTime(Date.now() - 5 * 60_000); // an NTP step, or a resumed VM syncing its clock
      vi.advanceTimersByTime(1_100);
      host.activity();

      expect(host.sessions).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts a later call without the programs of the call it replaced", async () => {
    const host = mountBash();
    host.activity();
    await host.settled();
    expect(host.activity()).toContain("sleep");

    // One call ends and another takes its place: the same count, a different question to ask /proc,
    // and no repaint in between.
    host.view.activeTools.delete("c1");
    host.view.activeTools.set("c2", "bash");
    expect(host.activity()).not.toContain("sleep");
  });

  it("takes one sample for a set of calls, whichever order they arrived in", async () => {
    const host = mountBash({ tools: [] });
    host.view.activeTools.set("c1", "bash");
    host.view.activeTools.set("c2", "bash");
    host.activity();
    await host.settled();

    // The same two calls, listed in the other order: the same question, so the same answer serves.
    host.view.activeTools = new Map([
      ["c2", "bash"],
      ["c1", "bash"],
    ]);
    host.activity();

    expect(host.sessions).toHaveLength(1);
    expect(host.activity()).toContain("sleep");
  });

  it("ignores a sample that lands after its calls were replaced", async () => {
    // A walk the kernel has not answered yet, so the calls can move on underneath it.
    const walks: { resolve: (programs: string[]) => void }[] = [];
    const probe: ProcessProbe = { runningPrograms: () => new Promise((resolve) => walks.push({ resolve })) };
    const host = mountBash({ probe });

    host.activity();
    host.view.activeTools.set("c2", "bash");
    host.activity();
    expect(walks).toHaveLength(2);

    walks[0]?.resolve(["stale"]);
    await Promise.resolve();
    expect(host.activity()).not.toContain("stale");
    // The late result must not take over the slot the current calls stamped, or the next repaint
    // finds a mismatch and walks /proc all over again.
    expect(walks).toHaveLength(2);

    walks[1]?.resolve(["make"]);
    await Promise.resolve();
    expect(host.activity()).toContain("make");
  });

  it("keeps a denied read out of the line and asks again after the window", async () => {
    vi.useFakeTimers();
    try {
      const host = mountBash({ failing: true });
      host.activity();
      await host.settled();
      host.activity();
      expect(host.sessions).toHaveLength(1);
      expect(host.activity()).not.toContain("sleep");

      vi.advanceTimersByTime(1_100);
      host.activity();
      await host.settled();
      expect(host.sessions).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("workflow run row", () => {
  const NOTE = [
    "Workflow run w1w1w1w1 is still running remotely.",
    "Check it later with AgentStatus using id w1w1w1w1.",
  ].join("\n");

  let manager: AgentManager;
  let widget: AgentWidget;

  beforeEach(() => {
    manager = makeMockManager([]);
    widget = new AgentWidget(manager, () => undefined);
  });

  it("shows the run's live note as its activity, on one physical row", () => {
    manager.listAgents = () => [makeWorkflowRun("w1w1w1w1", { note: NOTE })];

    const lines = renderWidgetLines(widget);

    expect(lines).toHaveLength(3);
    expect(lines[1]).toContain("audit workflow");
    expect(lines[2]).toContain("Workflow run w1w1w1w1 is still running remotely.");
    expect(lines.join("\n")).not.toContain("Check it later");
  });

  it("shows the newest progress line while the run has no note", () => {
    manager.listAgents = () => [
      makeWorkflowRun("w1w1w1w1", { progress: ["analysis dispatched", "\u2713 review done"] }),
    ];

    const lines = renderWidgetLines(widget);

    expect(lines).toHaveLength(3);
    expect(lines[2]).toContain("\u2713 review done");
    expect(lines.join("\n")).not.toContain("analysis dispatched");
  });

  it("keeps the generic activity line for a run that has said nothing yet", () => {
    manager.listAgents = () => [makeWorkflowRun("w1w1w1w1")];

    const lines = renderWidgetLines(widget);

    expect(lines).toHaveLength(3);
    expect(lines[2]).toContain("thinking…");
  });

  it("names the running node without the call path that addresses it", () => {
    const run = makeWorkflowRun("w1w1w1w1", {
      progress: ["build.simplify dispatched", "simplify is reading the diff"],
    });
    run.workflow!.items = [
      { type: "node-status", node: "build", status: "dispatched" },
      { type: "node-status", node: "build.simplify", status: "dispatched" },
    ];
    manager.listAgents = () => [run];

    const lines = renderWidgetLines(widget);

    expect(lines[1]).toContain("audit simplify");
    expect(lines[2]).toContain("simplify is reading the diff");
    expect(lines[2]).not.toContain("node ");
    expect(lines.join("\n")).not.toContain("workflow");
    expect(lines.join("\n")).not.toContain("build.simplify");
  });

  it("names the current node in the header and shows only the tool in the activity", () => {
    const run = makeWorkflowRun("w1w1w1w1", { progress: ["  build tool bash"] });
    run.workflow!.items = [
      { type: "node-status", node: "build", status: "dispatched" },
      { type: "activity", node: "build", activity: "bash" },
    ];
    manager.listAgents = () => [run];

    const lines = renderWidgetLines(widget);

    expect(lines[1]).toContain("audit build");
    expect(lines[1]).not.toContain("workflow");
    expect(lines[2]).toContain("bash");
    expect(lines[2]).not.toContain("build tool");
  });

  it("shows the run's name, description, current node, elapsed time and newest progress", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(100_000);
      const run = makeWorkflowRun("w1w1w1w1", { progress: ["analysis dispatched", "review is reading the diff"] });
      run.lifecycle.startedAt = 40_000;
      run.workflow!.items = [
        { type: "node-status", node: "analysis", status: "dispatched" },
        { type: "node-status", node: "analysis", status: "completed" },
        { type: "node-status", node: "review", status: "dispatched" },
      ];
      manager.listAgents = () => [run];

      const lines = renderWidgetLines(widget);

      expect(lines[1]).toContain("audit review");
      expect(lines[1]).toContain("Inspect a repository");
      expect(lines[1]).toContain("1m");
      expect(lines[2]).toContain("review is reading the diff");
      expect(lines[2]).not.toContain("node ");
      expect(lines[2]).not.toContain("analysis dispatched");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("renderFinishedLine context percent", () => {
  it("uses stats.contextPercent for finished agents without execution.session", () => {
    const uiCtx = makeUICtx();
    const activity = new Map();
    const manager = makeMockManager([]);
    const widget = new AgentWidget(manager, (id) => activity.get(id));
    widget.setUICtx(uiCtx);

    const finished = makeFinishedAgent("f1");
    // Set context percent in stats (what agent-manager writes at completion)
    finished.stats.contextPercent = 72;
    // No session on execution — the display code must NOT reach here
    finished.execution = { settled: false, settlementCount: 0 };
    manager.listAgents = () => [finished];

    // Track what buildStatsParts receives by mocking getSessionContextPercent
    // indirectly: the widget should render without needing execution.session
    const lines = renderWidgetLines(widget);
    expect(lines.some((l: string) => l.includes("Finished agent f1"))).toBe(true);
    // The stats line must show the recorded 72% context usage.
    expect(lines.some((l: string) => l.includes("72%"))).toBe(true);
  });

  it("prefers record execution.session for running agents context percent", () => {
    const uiCtx = makeUICtx();
    const activity = new Map();
    const manager = makeMockManager([]);
    const widget = new AgentWidget(manager, (id) => activity.get(id));
    widget.setUICtx(uiCtx);

    const running = makeRunningAgent("a1");
    running.stats.contextPercent = 50;
    running.execution = {
      settled: false,
      settlementCount: 0,
      session: asAgentSession({
        getSessionStats: () => ({ contextUsage: { percent: 85 } }),
      }),
    };
    activity.set("a1", makeActivity("a1"));
    manager.listAgents = () => [running];

    const lines = renderWidgetLines(widget);
    expect(lines.length).toBeGreaterThan(0);

    // The session's 85% must win over stats.contextPercent's 50% in the stats line
    expect(lines.some((l: string) => l.includes("85%"))).toBe(true);
    expect(lines.some((l: string) => l.includes("50%"))).toBe(false);
  });
});

describe("renderFinishedLine watchdog stop", () => {
  it("shows the watchdog reason for a tool-timeout kill", () => {
    const uiCtx = makeUICtx();
    const activity = new Map();
    const manager = makeMockManager([]);
    const widget = new AgentWidget(manager, (id) => activity.get(id));
    widget.setUICtx(uiCtx);

    const agent = makeFinishedAgent("f1");
    agent.lifecycle.status = "stopped";
    agent.lifecycle.stoppedBy = "watchdog";
    agent.lifecycle.stopDetail = { kind: "tool", toolName: "bash", elapsedMs: 45 * 60_000 };
    manager.listAgents = () => [agent];

    const lines = renderWidgetLines(widget);
    expect(lines.some((l: string) => l.includes("watchdog: bash >45m"))).toBe(true);
  });

  it("shows a plain stopped line for a user stop (no watchdog summary)", () => {
    const uiCtx = makeUICtx();
    const activity = new Map();
    const manager = makeMockManager([]);
    const widget = new AgentWidget(manager, (id) => activity.get(id));
    widget.setUICtx(uiCtx);

    const agent = makeFinishedAgent("f1");
    agent.lifecycle.status = "stopped";
    agent.lifecycle.stoppedBy = "user";
    manager.listAgents = () => [agent];

    const lines = renderWidgetLines(widget);
    const stoppedLine = lines.find((l: string) => l.includes("Finished agent f1"));
    expect(stoppedLine).toContain(" stopped");
    expect(stoppedLine).not.toContain("watchdog");
  });
});

/* ------------------------------------------------------------------ */
/*  Stats visibility integration tests                               */
/* ------------------------------------------------------------------ */

describe("stats visibility integration", () => {
  let widget: AgentWidget;
  let manager: AgentManager;
  let activity: Map<string, LiveView>;

  beforeEach(() => {
    manager = makeMockManager([]);
    activity = new Map();
    widget = new AgentWidget(manager, (id) => activity.get(id));
  });

  it("hides tools count when showTools is false", () => {
    widget.setStatsVisibility({ showTools: false });
    const agent = makeRunningAgent("a1");
    agent.stats.toolUses = 10;
    activity.set("a1", makeActivity("a1"));
    manager.listAgents = () => [agent];

    const lines = renderWidgetLines(widget);
    const allText = lines.join(" ");
    expect(allText).not.toContain("⚒");
  });

  it("hides time when showTime is false", () => {
    widget.setStatsVisibility({ showTime: false });
    const agent = makeRunningAgent("a1");
    agent.lifecycle.startedAt = Date.now() - 65_000; // would render "1m 5s"
    activity.set("a1", makeActivity("a1"));
    manager.listAgents = () => [agent];

    const lines = renderWidgetLines(widget);
    const allText = lines.join(" ");
    // The running agent started 65s ago so would show "1m 5s" — should be absent
    expect(allText).not.toContain("1m 5s");
  });

  it("shows time when showTime is true (default)", () => {
    const agent = makeRunningAgent("a1");
    agent.lifecycle.startedAt = Date.now() - 65_000; // renders "1m 5s"
    activity.set("a1", makeActivity("a1"));
    manager.listAgents = () => [agent];

    const lines = renderWidgetLines(widget);
    const allText = lines.join(" ");
    expect(allText).toContain("1m 5s");
  });

  it("hides context percent and compactions when showContext is false", () => {
    widget.setStatsVisibility({ showContext: false });
    const agent = makeRunningAgent("a1");
    agent.stats.compactionCount = 3;
    agent.execution = {
      settled: false,
      settlementCount: 0,
      session: asAgentSession({
        getSessionStats: () => ({ contextUsage: { percent: 75 } }),
      }),
    };
    activity.set("a1", makeActivity("a1"));
    manager.listAgents = () => [agent];

    const lines = renderWidgetLines(widget);
    const allText = lines.join(" ");
    expect(allText).not.toContain("%");
    expect(allText).not.toContain("↻");
  });

  it("hides cost when showCost is false via statsVisibility", () => {
    widget.setStatsVisibility({ showCost: false });
    const agent = makeRunningAgent("a1");
    agent.stats.lifetimeUsage.cost = 1.5;
    activity.set("a1", makeActivity("a1"));
    manager.listAgents = () => [agent];

    const lines = renderWidgetLines(widget);
    const allText = lines.join(" ");
    expect(allText).not.toContain("$");
  });

  it("hides tools in finished agent stats when showTools is false", () => {
    widget.setStatsVisibility({ showTools: false });
    const agent = makeFinishedAgent("a1");
    agent.stats.toolUses = 15;
    manager.listAgents = () => [agent];

    const lines = renderWidgetLines(widget);
    const allText = lines.join(" ");
    expect(allText).not.toContain("⚒");
  });

  it("shows all stats when visibility flags are all true (default)", () => {
    // Don't set any visibility flags — defaults should show everything
    const agent = makeRunningAgent("a1");
    agent.stats.compactionCount = 1;
    agent.stats.lifetimeUsage.cost = 0.5;
    agent.execution = {
      settled: false,
      settlementCount: 0,
      session: asAgentSession({
        getSessionStats: () => ({ contextUsage: { percent: 60 } }),
      }),
    };
    activity.set("a1", makeActivity("a1"));
    manager.listAgents = () => [agent];

    const lines = renderWidgetLines(widget);
    const allText = lines.join(" ");
    expect(allText).toContain("⚒");
    expect(allText).toContain("⟳");
    expect(allText).toContain("↑");
    expect(allText).toContain("$");
  });
});

describe("description truncation", () => {
  it("does not truncate descriptions to 50 chars when terminal is wide", () => {
    const agent = makeRunningAgent("test-1");
    agent.display.description = "a".repeat(100);
    const testManager = makeMockManager([agent]);
    const widget = new AgentWidget(testManager, () => undefined);

    const lines = renderWidgetLines(widget);

    const descLine = lines.find((l: string) => l.includes("aaa"));
    expect(descLine).toBeDefined();
    expect(descLine).toContain(agent.display.description);
  });

  it("stats remain visible when descriptions are long", () => {
    const agent = makeRunningAgent("test-1");
    agent.display.description = "x".repeat(500);
    const testManager = makeMockManager([agent]);
    const widget = new AgentWidget(testManager, () => ({ activeTools: new Map(), responseText: "" }));

    const lines = renderWidgetLines(widget);

    const headerLine = lines.find((l: string) => l.includes("**Builder**"));
    expect(headerLine).toBeDefined();
    // Stats (tool uses, turns) should be visible in the output
    expect(headerLine).toContain("5"); // toolUses: 5
    expect(headerLine).toContain("3"); // turnCount: 3
  });

  it("descriptions grow with terminal width", () => {
    const agent = makeRunningAgent("test-1");
    agent.display.description = "Test description that should grow with width";
    const testManager = makeMockManager([agent]);
    const widget = new AgentWidget(testManager, () => undefined);

    // Render at narrow width
    const narrowTUI = { terminal: { columns: 80 } };
    const narrowLines = renderWidgetLines(widget, narrowTUI);
    const narrowDescLine = narrowLines.find((l: string) => l.includes("Test description"));

    // Render at wide width
    const wideTUI = { terminal: { columns: 200 } };
    const wideLines = renderWidgetLines(widget, wideTUI);
    const wideDescLine = wideLines.find((l: string) => l.includes("Test description"));

    // Both should contain the description (truncation happens but description is present)
    expect(narrowDescLine).toBeDefined();
    expect(wideDescLine).toBeDefined();
    // The wide terminal should show more of the description
    // (less truncated since more space available)
    const narrowDescMatch = narrowDescLine?.match(/Test description[^\]]*/);
    const wideDescMatch = wideDescLine?.match(/Test description[^\]]*/);
    if (narrowDescMatch && wideDescMatch) {
      // Wide terminal should have longer visible description
      expect(wideDescMatch[0].length).toBeGreaterThanOrEqual(narrowDescMatch[0].length);
    }
  });

  it("ANSI escape codes in descriptions survive truncation", () => {
    const agent = makeRunningAgent("test-1");
    // Description with ANSI codes (simulating colored text)
    agent.display.description = "\x1b[31mRed description\x1b[0m with color";
    const testManager = makeMockManager([agent]);
    const widget = new AgentWidget(testManager, () => undefined);

    const lines = renderWidgetLines(widget);
    const descLine = lines.find((l: string) => l.includes("Red description"));
    expect(descLine).toBeDefined();
    // ANSI codes must not break rendering; verify the visible text survives.
    expect(descLine).toContain("Red description");
  });

  it("compact mode prioritizes description over activity when space is tight", () => {
    const agent = makeRunningAgent("test-1");
    agent.display.description = "A".repeat(100);
    const testManager = makeMockManager([agent]);
    const widget = new AgentWidget(testManager, () => undefined);
    widget.setCompactMode(true);

    // Mock activity with long text
    const liveView = {
      activeTools: new Map(),
      responseText: "",
    };
    const getLiveView = () => liveView;
    const widget2 = new AgentWidget(testManager, getLiveView);
    widget2.setCompactMode(true);

    // Force activity to be long enough to trigger prioritization
    liveView.activeTools = new Map([
      ["read", "read"],
      ["bash", "bash"],
      ["edit", "edit"],
    ]);

    // Render at narrow width to trigger the prioritization logic
    const narrowTUI = { terminal: { columns: 60 } };
    const lines = renderWidgetLines(widget2, narrowTUI);

    // Find the compact line (should have description and possibly activity)
    const compactLine = lines.find((l: string) => l.includes("AAA"));
    expect(compactLine).toBeDefined();
    expect(compactLine).toContain("AAA");
  });
});

describe("finished-agent time window", () => {
  let widget: AgentWidget;
  let manager: AgentManager;

  type RenderedState = {
    visible: string[];
    arrow: string | null;
    readout: string | null;
  };

  /** Render the widget and extract visible agent ids, arrow target, and nav readout. */
  function renderState(w: AgentWidget): RenderedState {
    const lines = renderWidgetLines(w);
    const visible: string[] = [];
    let arrow: string | null = null;
    for (const line of lines) {
      const m = line.match(/agent ([\w-]+)/);
      if (!m) continue;
      if (line.includes("→")) arrow = m[1];
      visible.push(m[1]);
    }
    const heading = lines[0] ?? "";
    const readout = heading.match(/\d+\/\d+/)?.[0] ?? null;
    return { visible, arrow, readout };
  }

  function finishedAgent(id: string, completedMinutesAgo: number): AgentRecord {
    const agent = makeFinishedAgent(id);
    agent.lifecycle.completedAt = Date.now() - completedMinutesAgo * 60_000;
    return agent;
  }

  beforeEach(() => {
    manager = makeMockManager([]);
    widget = new AgentWidget(manager, () => undefined);
  });

  it("shows a finished agent while it is inside the retention window", () => {
    widget.setFinishedRetentionMinutes(5);
    manager.listAgents = () => [finishedAgent("a1", 2)];
    expect(renderState(widget).visible).toEqual(["a1"]);
  });

  it("hides a finished agent once the retention window has elapsed", () => {
    widget.setFinishedRetentionMinutes(5);
    manager.listAgents = () => [finishedAgent("a1", 10)];
    expect(renderState(widget).visible).toEqual([]);
  });

  it("keeps running and queued agents visible regardless of age", () => {
    widget.setFinishedRetentionMinutes(1);
    const running = makeRunningAgent("r1");
    running.lifecycle.startedAt = Date.now() - 30 * 60_000;
    const queued: AgentRecord = {
      id: "q1",
      display: { type: "builder", description: "Queued agent q1" },
      lifecycle: { status: "queued", startedAt: Date.now() - 30 * 60_000, started: false },
      execution: { settled: false, settlementCount: 0 },
      stats: {
        toolUses: 0,
        compactionCount: 0,
        lifetimeUsage: { input: 0, output: 0, cacheWrite: 0, cost: 0 },
        turnCount: 1,
        maxTurns: 30,
      },
    };
    manager.listAgents = () => [running, queued];
    widget.navActivate(); // queued rows render individually during navigation
    expect(renderState(widget).visible).toEqual(["r1", "q1"]);
  });

  it("applies the window uniformly across finished statuses (no linger bonuses)", () => {
    widget.setFinishedRetentionMinutes(5);
    const stopped = finishedAgent("s1", 10);
    stopped.lifecycle.status = "stopped";
    manager.listAgents = () => [stopped];
    expect(renderState(widget).visible).toEqual([]);
  });

  it("hides a finished row from the widget while the menu still lists the record", () => {
    widget.setFinishedRetentionMinutes(5);
    const agent = finishedAgent("a1", 10);
    manager.listAgents = () => [agent];
    expect(renderState(widget).visible).toEqual([]);
    expect(manager.listAgents()).toHaveLength(1);
  });

  it("hides a finished row as time passes the window, on the next render", () => {
    vi.useFakeTimers();
    try {
      const agent = finishedAgent("a1", 2);
      manager.listAgents = () => [agent];
      widget.setFinishedRetentionMinutes(5);
      expect(renderState(widget).visible).toEqual(["a1"]);
      vi.advanceTimersByTime(4 * 60_000); // now 6 minutes past completion
      expect(renderState(widget).visible).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("applies a window change on the next render", () => {
    const agent = finishedAgent("a1", 2);
    manager.listAgents = () => [agent];
    widget.setFinishedRetentionMinutes(5);
    expect(renderState(widget).visible).toEqual(["a1"]);
    widget.setFinishedRetentionMinutes(1);
    expect(renderState(widget).visible).toEqual([]);
  });

  it("defaults to a 1-minute window when no setter has been called", () => {
    // 15s old — inside the default window
    manager.listAgents = () => [finishedAgent("a1", 0.25)];
    expect(renderState(widget).visible).toEqual(["a1"]);
    // 3 min old — outside the default window
    manager.listAgents = () => [finishedAgent("a1", 3)];
    expect(renderState(widget).visible).toEqual([]);
  });
});
