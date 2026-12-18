/**
 * events-session-liveness.test.ts — the wiring in events.ts: one liveness hold per setup,
 * registered on session_start and released first thing on session_shutdown, with isActive
 * reading the live manager rather than a snapshot.
 */

import { describe, it, expect, vi, beforeEach } from "vite-plus/test";
import { createMockExtensionAPI, fakeCtx, makeAgentRecord, type MockExtensionAPI } from "./fixtures.js";
import { asExtensionAPI } from "./pi-boundaries.js";

const h = vi.hoisted(() => {
  const captured: { isActive?: () => boolean } = {};
  const register = vi.fn();
  const release = vi.fn();
  const manager = {
    listAgents: vi.fn((): unknown[] => []),
    dispose: vi.fn(async () => {}),
  };
  const createSessionLiveness = vi.fn((isActive: () => boolean) => {
    captured.isActive = isActive;
    return { register, release };
  });
  return { captured, register, release, manager, createSessionLiveness };
});

vi.mock("../src/session-liveness.js", () => ({
  createSessionLiveness: h.createSessionLiveness,
}));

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

vi.mock("../src/agents/default-agents.js", () => ({
  DEFAULT_AGENTS: new Map(),
}));

vi.mock("../src/agents/agent-discovery.js", () => ({
  scanAgentFilesInDir: vi.fn().mockResolvedValue(new Map()),
  mergeAgents: vi.fn(),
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

vi.mock("../src/ui/result-viewer.js", () => ({
  ResultViewer: class ResultViewer {},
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

vi.mock("../src/ui/format.js", () => ({
  formatMs: vi.fn(() => "0s"),
  buildStatsParts: vi.fn(() => []),
  getDisplayName: vi.fn((type: string) => type),
}));

vi.mock("../src/ui/menu/menus.js", () => ({
  buildAgentsMenu: vi.fn(() => null),
  buildAgentSpawnMenu: vi.fn(() => null),
  buildAgentRunningMenu: vi.fn(() => null),
  buildAgentConcurrencyMenu: vi.fn(() => null),
  buildAgentDebugMenu: vi.fn(() => null),
  buildAgentModelSettingsMenu: vi.fn(() => null),
  buildAgentSpawnWizardMenu: vi.fn(() => null),
  buildAgentSystemPromptMenu: vi.fn(() => null),
  buildAgentWidgetSettingsMenu: vi.fn(() => null),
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

beforeEach(() => {
  h.register.mockClear();
  h.release.mockClear();
  h.createSessionLiveness.mockClear();
  h.manager.listAgents.mockReturnValue([]);
  h.manager.dispose.mockClear();
  api = createMockExtensionAPI();
  setupEventListeners(asExtensionAPI(api.api));
});

describe("session liveness wiring", () => {
  it("registers on session_start and releases on session_shutdown", async () => {
    const ctx = fakeCtx();

    await listener(api, "session_start")(undefined, ctx);
    expect(h.register).toHaveBeenCalledWith(ctx);

    await listener(api, "session_shutdown")(undefined, ctx);
    expect(h.release).toHaveBeenCalledWith(ctx);
    // The hold must be released before the manager it reads is disposed.
    expect(h.manager.dispose).toHaveBeenCalledOnce();
    expect(h.release.mock.invocationCallOrder[0]).toBeLessThan(h.manager.dispose.mock.invocationCallOrder[0]);
  });

  it("keeps isActive reading the live manager", async () => {
    await listener(api, "session_start")(undefined, fakeCtx());

    expect(h.captured.isActive).toBeTypeOf("function");

    h.manager.listAgents.mockReturnValue([
      makeAgentRecord({ id: "11111111-2222-400", lifecycle: { status: "running" } }),
      makeAgentRecord({ id: "11111111-2222-401", lifecycle: { status: "completed" } }),
    ]);
    expect(h.captured.isActive!()).toBe(true);

    h.manager.listAgents.mockReturnValue([]);
    expect(h.captured.isActive!()).toBe(false);
  });
});
