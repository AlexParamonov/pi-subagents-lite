import { mockModules, resetMocks, createMockSession } from "./agent-runner-mocks.js";
import { describe, it, expect, beforeEach, vi } from "vite-plus/test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fakeCtx, fakePi as makeFakePi } from "../fixtures.js";
import { runAgent } from "../../src/agents/agent-runner.js";

const fakePi = makeFakePi();

describe("runAgent — the child session's id", () => {
  beforeEach(() => {
    resetMocks();
    fakePi.exec.mockResolvedValue({ code: 0, stdout: "true" });
    const session = createMockSession();
    session.getActiveToolNames.mockReturnValue(["read", "bash", "edit"]);
    mockModules.mockCreateAgentSession.mockResolvedValue({ session, extensionsResult: {} });
  });

  it("is the agent's id, so the PI_SESSION_ID of its bash calls names the agent", async () => {
    await runAgent(fakeCtx(), "test-agent", "do something", { pi: fakePi, agentId: "0a1b2c3d-4e5f-6a7b" });

    expect(vi.mocked(SessionManager.inMemory).mock.calls.at(-1)?.[1]).toEqual({ id: "0a1b2c3d-4e5f-6a7b" });
  });

  it("is left to pi when the run has no agent id", async () => {
    await runAgent(fakeCtx(), "test-agent", "do something", { pi: fakePi });

    expect(vi.mocked(SessionManager.inMemory).mock.calls.at(-1)?.[1]).toBeUndefined();
  });
});
