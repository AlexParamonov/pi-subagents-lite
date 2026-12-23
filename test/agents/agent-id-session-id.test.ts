import { randomUUID } from "node:crypto";
import { describe, it, expect, vi } from "vite-plus/test";

describe("an agent id as a pi session id", () => {
  it("is accepted by pi's real SessionManager, whatever the random id looks like", async () => {
    const { SessionManager } = await vi.importActual<typeof import("@earendil-works/pi-coding-agent")>(
      "@earendil-works/pi-coding-agent",
    );
    for (let i = 0; i < 500; i++) {
      // The manager's scheme: a UUID cut to 17 characters.
      const id = randomUUID().slice(0, 17);

      expect(SessionManager.inMemory("/tmp", { id }).getSessionId()).toBe(id);
    }
  });
});
