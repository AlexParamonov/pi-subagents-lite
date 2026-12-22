/**
 * events-session-liveness.test.ts — the wiring in events.ts: one liveness hold per setup,
 * registered on session_start and released first thing on session_shutdown, with isActive
 * reading the live manager rather than a snapshot.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vite-plus/test";
import { createMockExtensionAPI, fakeCtx, makeAgentRecord, type MockExtensionAPI } from "./fixtures.js";
import { asExtensionAPI, asExtensionContext } from "./pi-boundaries.js";
import { installEventsMocks } from "./events-mocks.js";
import { installFakeHostRegistry, uninstallFakeHostRegistry, type FakeProvider } from "./session-liveness-host.js";
import { defaultSessionManager } from "./mock-utils.js";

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

const shellState = {
  manager: h.manager,
  widget: null as unknown,
  store: {
    agent: { disableDefaultAgents: false },
    workflows: { enabled: false },
    setDeps: vi.fn(),
    setProjectDir: vi.fn(),
    reload: vi.fn(),
    notifyToolsExpanded: vi.fn(),
    dispose: vi.fn(),
  },
};

installEventsMocks({ shell: shellState });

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
  shellState.manager = h.manager;
  shellState.widget = null;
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

  it("scopes the activity check to the current session", async () => {
    await listener(api, "session_start")(undefined, fakeCtx());
    const first = providers.get("session-1")!;
    h.manager.listAgents.mockReturnValue([
      makeAgentRecord({ id: "11111111-2222-400", lifecycle: { status: "running" } }),
    ]);
    expect(first.isActive()).toBe(true);

    const secondCtx = asExtensionContext({
      ...fakeCtx(),
      sessionManager: { ...defaultSessionManager(), getSessionId: () => "session-2" },
    });
    await listener(api, "session_start")(undefined, secondCtx);

    expect(providers.get("session-2")!.isActive()).toBe(true);
    expect(first.isActive()).toBe(false);
  });

  it("registers the hold before startup work that can fail", async () => {
    shellState.store.reload.mockImplementationOnce(() => {
      throw new Error("config failed");
    });

    await expect(listener(api, "session_start")(undefined, fakeCtx())).rejects.toThrow("config failed");

    expect(providers.has("session-1")).toBe(true);
  });
});
