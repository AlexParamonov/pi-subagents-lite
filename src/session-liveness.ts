/**
 * session-liveness.ts — the provider pi-subagents-lite registers with the host's session
 * liveness registry.
 *
 * PiChamber and pi-web expose the registry on globalThis under a shared symbol. The host asks
 * registered providers before unloading an idle session and before reloading or recreating a
 * session runtime, so background work started by an extension can keep the session alive.
 * A missing or incompatible registry is ignored, and host register/release failures do not
 * escape into the session.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** The registry key PiChamber and pi-web share. */
const REGISTRY_KEY = Symbol.for("@agegr/pi-web/session-liveness/v1");

interface SessionLivenessProvider {
  name: string;
  sessionId: string;
  sessionFile?: string;
  isActive: () => boolean;
}

interface SessionLivenessRegistry {
  version: number;
  register: (provider: SessionLivenessProvider) => () => void;
}

export interface SessionLiveness {
  register(ctx: ExtensionContext): void;
  release(ctx: ExtensionContext): void;
}

/** The host registry, or undefined when it is missing or incompatible. */
function getRegistry(): SessionLivenessRegistry | undefined {
  const registry = (globalThis as unknown as Record<symbol, unknown>)[REGISTRY_KEY];
  if (typeof registry !== "object" || registry === null) return undefined;
  const candidate = registry as Partial<SessionLivenessRegistry>;
  if (candidate.version !== 1 || typeof candidate.register !== "function") return undefined;
  return candidate as SessionLivenessRegistry;
}

export function createSessionLiveness(isActive: (sessionId: string) => boolean): SessionLiveness {
  // One release per session: a session can be re-registered before its previous hold is released.
  const releases = new Map<string, () => void>();

  const releaseSession = (sessionId: string): void => {
    const release = releases.get(sessionId);
    if (!release) return;
    // Delete first so a throwing host release cannot make the hold release twice.
    releases.delete(sessionId);
    try {
      release();
    } catch {
      // A broken host must not escape into the session.
    }
  };

  return {
    register(ctx: ExtensionContext): void {
      const sessionId = ctx.sessionManager.getSessionId();
      if (!sessionId) return;
      releaseSession(sessionId);

      const registry = getRegistry();
      if (!registry) return;

      const provider: SessionLivenessProvider = {
        name: "pi-subagents-lite",
        sessionId,
        isActive: () => isActive(sessionId),
      };
      const sessionFile = ctx.sessionManager.getSessionFile();
      if (sessionFile) provider.sessionFile = sessionFile;

      try {
        releases.set(sessionId, registry.register(provider));
      } catch {
        // A host register that fails leaves no hold; a later register still works.
      }
    },

    release(ctx: ExtensionContext): void {
      releaseSession(ctx.sessionManager.getSessionId());
    },
  };
}
