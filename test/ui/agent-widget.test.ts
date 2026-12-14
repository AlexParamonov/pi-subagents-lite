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
  const durations: Array<[number, string]> = [
    [3661000, "1h 1m 1s"],
    [90061000, "25h 1m 1s"],
    [3600000, "1h"],
    [3601000, "1h 1s"],
    [337500, "5m 37s"],
    [10000, "10s"],
    [1000, "1s"],
    [1999, "1s"], // rounds down, no decimals
  ];

  it.each(durations)("formats %d ms as %s", (ms, text) => {
    expect(formatMs(ms)).toBe(text);
  });

  it.each([0, 999, -1000, Infinity, NaN])("formats the degenerate value %s as <1s", (ms) => {
    expect(formatMs(ms)).toBe("<1s");
  });
});

describe("getLiveView callback", () => {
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

  it("shows the run's name, its prompt line, current node, elapsed time and newest progress", () => {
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
      expect(lines[1]).toContain("audit the diff and report");
      expect(lines[1]).toContain("1m");
      expect(lines[2]).toContain("review is reading the diff");
      expect(lines[2]).not.toContain("node ");
      expect(lines[2]).not.toContain("analysis dispatched");
    } finally {
      vi.useRealTimers();
    }
  });

  it("paints a run's prompt line through the terminal boundary", () => {
    const run = makeWorkflowRun("w1w1w1w1");
    run.workflow!.prompt = "erase \u001b[2J the screen";
    manager.listAgents = () => [run];

    const lines = renderWidgetLines(widget);

    expect(lines[1]).toContain("erase");
    expect(lines[1]).not.toContain("\u001b[2J");
  });
});

describe("widget rows", () => {
  it("renders every line as one physical row, whichever surface the text came from", () => {
    const manager = makeMockManager([]);
    const widget = new AgentWidget(manager, () => undefined);
    const run = makeWorkflowRun("w1w1w1w1");
    run.workflow!.items = [{ type: "text", node: "review", text: "reviewing the diff\r\nthe paragraphs follow below" }];
    const failed = makeFinishedAgent("f2");
    failed.lifecycle.status = "error";
    failed.error = "connection refused\r\nafter 3 attempts";
    manager.listAgents = () => [run, failed];

    const lines = renderWidgetLines(widget);

    expect(lines.filter((line) => /[\r\n]/.test(line))).toEqual([]);
    // Folding keeps the words: a fix that drops what follows the break would hide them instead.
    expect(lines.join(" ")).toContain("the paragraphs follow below");
    expect(lines.join(" ")).toContain("after 3 attempts");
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

  it("keeps a finished agent's completion percent when its session still reports a live value", () => {
    const uiCtx = makeUICtx();
    const activity = new Map();
    const manager = makeMockManager([]);
    const widget = new AgentWidget(manager, (id) => activity.get(id));
    widget.setUICtx(uiCtx);

    const finished = makeFinishedAgent("f1");
    finished.stats.contextPercent = 42;
    finished.execution = {
      settled: false,
      settlementCount: 0,
      session: asAgentSession({
        getSessionStats: () => ({ contextUsage: { percent: 85 } }),
      }),
    };
    manager.listAgents = () => [finished];

    const lines = renderWidgetLines(widget);
    expect(lines.some((l: string) => l.includes("42%"))).toBe(true);
    expect(lines.some((l: string) => l.includes("85%"))).toBe(false);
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
