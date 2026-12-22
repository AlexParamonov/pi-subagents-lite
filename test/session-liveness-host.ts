/**
 * session-liveness-host.ts — fake host session liveness registry shared by the provider and
 * events wiring tests. Mirrors the registry PiChamber and pi-web expose on globalThis.
 */

import { vi, type Mock } from "vite-plus/test";

/** The registry key PiChamber and pi-web share. */
export const SESSION_LIVENESS_KEY = Symbol.for("@agegr/pi-web/session-liveness/v1");

export interface FakeProvider {
  name: string;
  sessionId: string;
  sessionFile?: string;
  isActive: () => boolean;
}

export interface FakeHostRegistry {
  providers: Map<string, FakeProvider>;
  releases: Array<Mock<() => void>>;
  register: Mock<(provider: FakeProvider) => Mock<() => void>>;
}

/** Install a compatible fake registry; its releases call onRelease and remove their own provider. */
export function installFakeHostRegistry(onRelease?: () => void): FakeHostRegistry {
  const providers = new Map<string, FakeProvider>();
  const releases: Array<Mock<() => void>> = [];
  const register: Mock<(provider: FakeProvider) => Mock<() => void>> = vi.fn((provider: FakeProvider) => {
    providers.set(provider.sessionId, provider);
    const release: Mock<() => void> = vi.fn(() => {
      onRelease?.();
      // A stale provider's release must not remove the provider that replaced it.
      if (providers.get(provider.sessionId) === provider) providers.delete(provider.sessionId);
    });
    releases.push(release);
    return release;
  });

  (globalThis as unknown as Record<symbol, unknown>)[SESSION_LIVENESS_KEY] = { version: 1, register };
  return { providers, releases, register };
}

export function uninstallFakeHostRegistry(): void {
  delete (globalThis as unknown as Record<symbol, unknown>)[SESSION_LIVENESS_KEY];
}
