/**
 * session-liveness.test.ts — the provider pi-subagents-lite registers with the host's session
 * liveness registry: what it registers, when it releases, and how host failures are contained.
 */

import { describe, it, expect, vi, afterEach } from "vite-plus/test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { fakeCtx } from "./fixtures.js";
import { defaultSessionManager } from "./mock-utils.js";
import { asExtensionContext } from "./pi-boundaries.js";
import { installFakeHostRegistry, SESSION_LIVENESS_KEY, uninstallFakeHostRegistry } from "./session-liveness-host.js";
import { createSessionLiveness } from "../src/session-liveness.js";

function installRaw(value: unknown): void {
  (globalThis as unknown as Record<symbol, unknown>)[SESSION_LIVENESS_KEY] = value;
}

/** A context whose session manager overrides only the fields a test needs. */
function ctxWith(overrides: Partial<ExtensionContext["sessionManager"]>): ExtensionContext {
  return asExtensionContext({
    ...fakeCtx(),
    sessionManager: { ...defaultSessionManager(), ...overrides },
  });
}

afterEach(uninstallFakeHostRegistry);

describe("createSessionLiveness", () => {
  it("registers the provider with its session scoped to the activity check", () => {
    const { register, providers } = installFakeHostRegistry();
    const isActive = vi.fn((_sessionId: string) => true);
    const hold = createSessionLiveness(isActive);

    hold.register(fakeCtx());

    expect(register).toHaveBeenCalledOnce();
    const provider = providers.get("session-1");
    expect(provider).toMatchObject({
      name: "pi-subagents-lite",
      sessionId: "session-1",
      sessionFile: "/home/test/.pi/sessions/session.json",
    });
    expect(provider!.isActive()).toBe(true);
    expect(isActive).toHaveBeenCalledWith("session-1");
  });

  it("omits sessionFile when the session has none", () => {
    const { providers } = installFakeHostRegistry();
    const hold = createSessionLiveness(() => false);

    hold.register(ctxWith({ getSessionFile: () => "" }));

    const provider = providers.get("session-1");
    expect(provider).toBeDefined();
    expect("sessionFile" in provider!).toBe(false);
  });

  it("releases the previous hold when the same session registers again", () => {
    const { register, providers, releases } = installFakeHostRegistry();
    const hold = createSessionLiveness(() => false);
    const ctx = fakeCtx();

    hold.register(ctx);
    hold.register(ctx);

    expect(releases[0]).toHaveBeenCalledOnce();
    expect(providers.get("session-1")).toBe(register.mock.calls[1][0]);

    uninstallFakeHostRegistry();
    hold.register(ctx);

    expect(releases[1]).toHaveBeenCalledOnce();
  });

  it("releases each session independently", () => {
    const { providers } = installFakeHostRegistry();
    const hold = createSessionLiveness(() => false);
    const first = ctxWith({ getSessionId: () => "session-a" });
    const second = ctxWith({ getSessionId: () => "session-b" });

    hold.register(first);
    hold.register(second);
    hold.release(first);

    expect(providers.has("session-a")).toBe(false);
    expect(providers.has("session-b")).toBe(true);
  });

  it("ignores a missing or incompatible registry", () => {
    const hold = createSessionLiveness(() => false);
    const ctx = fakeCtx();

    expect(() => hold.register(ctx)).not.toThrow();
    expect(() => hold.release(ctx)).not.toThrow();

    const register = vi.fn();
    installRaw({ version: 2, register });
    hold.register(ctx);

    expect(register).not.toHaveBeenCalled();
  });

  it("keeps working after a host register throws", () => {
    installRaw({
      version: 1,
      register: vi.fn(() => {
        throw new Error("host register failed");
      }),
    });
    const hold = createSessionLiveness(() => false);
    const ctx = fakeCtx();

    expect(() => hold.register(ctx)).not.toThrow();

    const { providers, releases } = installFakeHostRegistry();
    hold.register(ctx);
    hold.release(ctx);

    expect(releases[0]).toHaveBeenCalledOnce();
    expect(providers.has("session-1")).toBe(false);
  });

  it("releases once even when the host release throws", () => {
    const release = vi.fn(() => {
      throw new Error("host release failed");
    });
    installRaw({ version: 1, register: vi.fn(() => release) });
    const hold = createSessionLiveness(() => false);
    const ctx = fakeCtx();

    hold.register(ctx);
    expect(() => hold.release(ctx)).not.toThrow();
    expect(() => hold.release(ctx)).not.toThrow();

    expect(release).toHaveBeenCalledOnce();
  });
});
