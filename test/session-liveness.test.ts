/**
 * session-liveness.test.ts — the provider pi-subagents-lite registers with the host's session
 * liveness registry: what it registers, when it releases, and how it behaves when the host is
 * missing, incompatible or broken.
 */

import { describe, it, expect, vi, afterEach, type Mock } from "vite-plus/test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { fakeCtx } from "./fixtures.js";
import { defaultSessionManager } from "./mock-utils.js";
import { asExtensionContext } from "./pi-boundaries.js";
import { createSessionLiveness } from "../src/session-liveness.js";

/** The registry key PiChamber and pi-web share. */
const REGISTRY_KEY = Symbol.for("@agegr/pi-web/session-liveness/v1");

interface FakeProvider {
  name: string;
  sessionId: string;
  sessionFile?: string;
  isActive: () => boolean;
}

function globalState(): Record<symbol, unknown> {
  return globalThis as unknown as Record<symbol, unknown>;
}

function installRaw(value: unknown): void {
  globalState()[REGISTRY_KEY] = value;
}

function clearRegistry(): void {
  delete globalState()[REGISTRY_KEY];
}

/** Install a compatible fake registry and expose what it recorded. */
function installRegistry() {
  const providers = new Map<string, FakeProvider>();
  const events: string[] = [];
  const releases: Array<Mock<() => void>> = [];

  const register = vi.fn((provider: FakeProvider) => {
    events.push(`register:${provider.sessionId}`);
    providers.set(provider.sessionId, provider);
    const release = vi.fn(() => {
      events.push(`release:${provider.sessionId}`);
      // A stale provider's release must not remove the provider that replaced it.
      if (providers.get(provider.sessionId) === provider) providers.delete(provider.sessionId);
    });
    releases.push(release);
    return release;
  });
  const hasActiveProvider = vi.fn((_session: string, _onFailure?: () => boolean) => false);

  installRaw({ version: 1, register, hasActiveProvider });
  return { registry: { register, hasActiveProvider }, providers, events, releases };
}

/** A context whose session manager overrides only the fields a test needs. */
function ctxWith(overrides: Partial<ExtensionContext["sessionManager"]>): ExtensionContext {
  return asExtensionContext({
    ...fakeCtx(),
    sessionManager: { ...defaultSessionManager(), ...overrides },
  });
}

afterEach(clearRegistry);

describe("createSessionLiveness", () => {
  it("registers the provider fields and the exact isActive callback", () => {
    const { registry } = installRegistry();
    const isActive = vi.fn(() => true);
    const hold = createSessionLiveness(isActive);

    hold.register(fakeCtx());

    expect(registry.register).toHaveBeenCalledOnce();
    const provider = registry.register.mock.calls[0][0];
    expect(provider).toMatchObject({
      name: "pi-subagents-lite",
      sessionId: "session-1",
      sessionFile: "/home/test/.pi/sessions/session.json",
    });
    expect(provider.isActive).toBe(isActive);
    expect(Object.keys(provider).sort()).toEqual(["isActive", "name", "sessionFile", "sessionId"]);
  });

  it("omits sessionFile when the session manager reports an empty path", () => {
    const { registry } = installRegistry();
    const hold = createSessionLiveness(() => false);

    hold.register(ctxWith({ getSessionFile: () => "" }));

    const provider = registry.register.mock.calls[0][0];
    expect(provider.sessionId).toBe("session-1");
    expect("sessionFile" in provider).toBe(false);
  });

  it("releases the previous provider before re-registering the same session", () => {
    const { registry, providers, events } = installRegistry();
    const hold = createSessionLiveness(() => false);
    const ctx = fakeCtx();

    hold.register(ctx);
    hold.register(ctx);

    expect(events).toEqual(["register:session-1", "release:session-1", "register:session-1"]);
    expect(providers.get("session-1")).toBe(registry.register.mock.calls[1][0]);
  });

  it("releases the previous hold when re-registering after the registry disappeared", () => {
    const { releases } = installRegistry();
    const hold = createSessionLiveness(() => false);
    const ctx = fakeCtx();

    hold.register(ctx);
    clearRegistry();
    hold.register(ctx);

    expect(releases).toHaveLength(1);
    expect(releases[0]).toHaveBeenCalledOnce();
  });

  it("releases two sessions independently", () => {
    const { providers } = installRegistry();
    const hold = createSessionLiveness(() => false);
    const first = ctxWith({ getSessionId: () => "session-a" });
    const second = ctxWith({ getSessionId: () => "session-b" });

    hold.register(first);
    hold.register(second);
    hold.release(first);

    expect(providers.has("session-a")).toBe(false);
    expect(providers.has("session-b")).toBe(true);

    hold.release(second);
    expect(providers.has("session-b")).toBe(false);
  });

  it("is a no-op when the registry is missing", () => {
    clearRegistry();
    const hold = createSessionLiveness(() => false);

    expect(() => hold.register(fakeCtx())).not.toThrow();
    expect(() => hold.release(fakeCtx())).not.toThrow();
  });

  it("is a no-op when the registry version is incompatible", () => {
    const register = vi.fn();
    installRaw({ version: 2, register, hasActiveProvider: vi.fn() });
    const hold = createSessionLiveness(() => false);

    hold.register(fakeCtx());

    expect(register).not.toHaveBeenCalled();
  });

  it("does not let a throwing registry version getter escape register or release", () => {
    const registry: Record<string, unknown> = { register: vi.fn(() => () => {}) };
    Object.defineProperty(registry, "version", {
      get() {
        throw new Error("broken host registry");
      },
    });
    installRaw(registry);
    const hold = createSessionLiveness(() => false);
    const ctx = fakeCtx();

    expect(() => hold.register(ctx)).not.toThrow();
    expect(() => hold.release(ctx)).not.toThrow();
  });

  it("stays usable after a host register that returns a non-function", () => {
    const brokenRegister = vi.fn(() => undefined as unknown as () => void);
    installRaw({ version: 1, register: brokenRegister, hasActiveProvider: vi.fn() });
    const hold = createSessionLiveness(() => false);
    const ctx = fakeCtx();

    hold.register(ctx);
    expect(brokenRegister).toHaveBeenCalledOnce();
    expect(() => hold.release(ctx)).not.toThrow();

    const { providers } = installRegistry();
    hold.register(ctx);
    expect(providers.has("session-1")).toBe(true);
    expect(() => hold.release(ctx)).not.toThrow();
    expect(providers.has("session-1")).toBe(false);
  });

  it("swallows a host register that throws", () => {
    installRaw({
      version: 1,
      register: vi.fn(() => {
        throw new Error("host register failed");
      }),
      hasActiveProvider: vi.fn(),
    });
    const hold = createSessionLiveness(() => false);

    expect(() => hold.register(fakeCtx())).not.toThrow();
  });

  it("releases idempotently", () => {
    const { releases } = installRegistry();
    const hold = createSessionLiveness(() => false);
    const ctx = fakeCtx();

    hold.register(ctx);
    hold.release(ctx);
    hold.release(ctx);

    expect(releases).toHaveLength(1);
    expect(releases[0]).toHaveBeenCalledOnce();
  });

  it("swallows a host release that throws", () => {
    installRaw({
      version: 1,
      register: vi.fn(() => () => {
        throw new Error("host release failed");
      }),
      hasActiveProvider: vi.fn(),
    });
    const hold = createSessionLiveness(() => false);
    const ctx = fakeCtx();

    hold.register(ctx);
    expect(() => hold.release(ctx)).not.toThrow();
    expect(() => hold.release(ctx)).not.toThrow();
  });

  it("does not let a throwing getSessionId escape register or release", () => {
    installRegistry();
    const hold = createSessionLiveness(() => false);
    const ctx = ctxWith({
      getSessionId: () => {
        throw new Error("no session id");
      },
    });

    expect(() => hold.register(ctx)).not.toThrow();
    expect(() => hold.release(ctx)).not.toThrow();
  });

  it("does not let a throwing getSessionFile escape register", () => {
    installRegistry();
    const hold = createSessionLiveness(() => false);
    const ctx = ctxWith({
      getSessionFile: () => {
        throw new Error("no session file");
      },
    });

    expect(() => hold.register(ctx)).not.toThrow();
    expect(() => hold.release(ctx)).not.toThrow();
  });
});
