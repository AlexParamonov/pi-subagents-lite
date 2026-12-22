/**
 * events-session-liveness.test.ts — the wiring in events.ts: one liveness hold per setup,
 * registered on session_start and released first thing on session_shutdown, with isActive
 * reading the live manager rather than a snapshot.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vite-plus/test";
import { createMockExtensionAPI, fakeCtx, makeAgentRecord, type MockExtensionAPI } from "./fixtures.js";
import { asExtensionAPI } from "./pi-boundaries.js";
import { installFakeHostRegistry, uninstallFakeHostRegistry, type FakeProvider } from "./session-liveness-host.js";

const h = vi.hoisted(() => {
  const events: string[] = [];
  const manager = {
    listAgents: vi.fn((): unknown[] => []),
    dispose: vi.fn(async () => {
      events.push("dispose");
    }),
  };
  return { events, manager };
});

vi.mock("@earendil-works/pi-coding-agent", () => ({
  getAgentDir: () => "/home/test/.pi/agent",
}));

vi.mock("../src/agents/agent-types.js", () => ({
  getConfig: vi.fn(),
  registerAgents: vi.fn(),
  getAvailableTypes: vi.fn(() => []),
  setAgentScanDirs: vi.fn(),
  scanAndMerge: vi.fn().mockResolvedValue(new Map()),
}));

vi.mock("../src/agents/agent-manager.js", () => ({
  AgentManager: class AgentManager {
    setOnComplete(): void {}
    setOnRecordTouched(): void {}
  },
}));

vi.mock("../src/ui/agent-widget.js", () => ({
  AgentWidget: class AgentWidget {},
}));

vi.mock("../src/spawn/spawn-coordinator.js", () => ({
  SpawnCoordinator: class SpawnCoordinator {},
}));

vi.mock("../src/agents/tool-execution.js", () => ({
  toolCallListener: vi.fn(),
}));

vi.mock("../src/registration.js", () => ({
  registerAgentTool: vi.fn(),
}));

vi.mock("../src/shell.js", () => ({
  getManager: vi.fn(() => h.manager),
  getWidget: vi.fn(() => null),
  getStore: vi.fn(() => ({
    agent: { disableDefaultAgents: false },
    workflows: { enabled: false },
    setDeps: vi.fn(),
    setProjectDir: vi.fn(),
    reload: vi.fn(),
    notifyToolsExpanded: vi.fn(),
    dispose: vi.fn(),
  })),
  getCoordinator: vi.fn(() => null),
  getPiInstance: vi.fn(() => null),
  getSessionCtx: vi.fn(() => ({})),
  setSessionCtx: vi.fn(),
  setManager: vi.fn(),
  setWidget: vi.fn(),
  setCoordinator: vi.fn(),
}));

vi.mock("@earendil-works/pi-tui", () => ({
  matchesKey: vi.fn(() => false),
  isKeyRelease: vi.fn(() => false),
  truncateToWidth: (text: string) => text,
  Editor: class Editor {},
  Container: class Container {},
  Markdown: class Markdown {},
  Spacer: class Spacer {},
  Text: class Text {},
  getKeybindings: () => ({ matches: () => false }),
  visibleWidth: (text: string) => text.length,
}));

const { setupEventListeners } = await import("../src/events.js");

type Listener = (event: unknown, ctx: unknown) => Promise<void> | void;

function listener(api: MockExtensionAPI, event: string): Listener {
  const found = api.listeners.find((entry) => entry.event === event);
  if (!found) throw new Error(`no ${event} listener was registered`);
  return found.handler;
}

let api: MockExtensionAPI;
let providers: Map<string, FakeProvider>;

beforeEach(() => {
  h.events.length = 0;
  h.manager.listAgents.mockReturnValue([]);
  h.manager.dispose.mockClear();
  providers = installFakeHostRegistry(() => h.events.push("release")).providers;
  api = createMockExtensionAPI();
  setupEventListeners(asExtensionAPI(api.api));
});

afterEach(uninstallFakeHostRegistry);

describe("session liveness wiring", () => {
  it("reports the session on session_start and releases it before disposing on session_shutdown", async () => {
    const ctx = fakeCtx();

    await listener(api, "session_start")(undefined, ctx);
    expect(providers.has("session-1")).toBe(true);

    await listener(api, "session_shutdown")(undefined, ctx);
    expect(h.events).toEqual(["release", "dispose"]);
  });

  it("reports activity from the live manager", async () => {
    await listener(api, "session_start")(undefined, fakeCtx());
    const provider = providers.get("session-1");
    expect(provider).toBeDefined();

    h.manager.listAgents.mockReturnValue([
      makeAgentRecord({ id: "11111111-2222-400", lifecycle: { status: "running" } }),
      makeAgentRecord({ id: "11111111-2222-401", lifecycle: { status: "completed" } }),
    ]);
    expect(provider!.isActive()).toBe(true);

    h.manager.listAgents.mockReturnValue([]);
    expect(provider!.isActive()).toBe(false);
  });
});
