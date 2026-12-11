import { describe, it, expect, vi, beforeEach } from "vite-plus/test";
import { fakeCtx, fakePi as makeFakePi } from "../fixtures.js";
import { mockModules, resetMocks, createPendingPromptSession } from "./agent-runner-mocks.js";
import { runAgent } from "../../src/agents/agent-runner.js";

const fakePi = makeFakePi();

describe("runAgent — grace turns", () => {
  beforeEach(() => {
    resetMocks();
    fakePi.exec.mockResolvedValue({ code: 0, stdout: "true" });
  });

  it.each([
    // maxTurns=1, no graceTurns → default 6 → steer at turn 1, abort at turn 7
    { maxTurns: 1, graceTurns: undefined, abortAt: 7 },
    // maxTurns=2, graceTurns=3 → steer at turn 2, abort at turn 5
    { maxTurns: 2, graceTurns: 3, abortAt: 5 },
    // graceTurns=0 → steer at turn 2, abort one turn later (if/else-if: never both on one turn)
    { maxTurns: 2, graceTurns: 0, abortAt: 3 },
  ])(
    "steers at the max turn and aborts at maxTurns+graceTurns ($maxTurns+$graceTurns)",
    async ({ maxTurns, graceTurns, abortAt }) => {
      const { session, promptStarted, resolvePrompt } = createPendingPromptSession();
      session.getActiveToolNames.mockReturnValue(["read", "bash", "edit"]);
      mockModules.mockCreateAgentSession.mockResolvedValue({ session, extensionsResult: {} });

      const promise = runAgent(fakeCtx(), "test-agent", "do something", { pi: fakePi, maxTurns, graceTurns });

      await promptStarted;

      for (let turn = 1; turn < abortAt; turn++) {
        session._getListeners().forEach((fn) => fn({ type: "turn_end" }));
      }

      expect(session.steer).toHaveBeenCalled();
      expect(session.abort).not.toHaveBeenCalled();

      session._getListeners().forEach((fn) => fn({ type: "turn_end" }));
      expect(session.abort).toHaveBeenCalled();

      resolvePrompt();
      const result = await promise;
      expect(result.aborted).toBe(true);
    },
  );

  it("attaches rejection handlers to steer and abort", async () => {
    const { session, promptStarted, resolvePrompt } = createPendingPromptSession();
    session.getActiveToolNames.mockReturnValue(["read"]);
    mockModules.mockCreateAgentSession.mockResolvedValue({ session, extensionsResult: {} });

    // Both calls fire from inside a subscribe callback, so a rejected promise
    // escapes the run entirely instead of failing it — under
    // --unhandled-rejections=throw that takes down the host process. Rejection
    // is realistic here: steer/abort target a session already tearing down.
    //
    // Asserted via a .catch spy rather than process.on("unhandledRejection"):
    // vitest's runner intercepts unhandled rejections, so the leak version of
    // this test passed and reported nothing. That couples the test to `.catch`
    // specifically — rewriting the guard as try/await/catch would need this
    // updated.
    const steerPromise = Promise.reject(new Error("session closing"));
    const abortPromise = Promise.reject(new Error("already aborting"));
    // Mark handled before spying: the guard only attaches its handler a few
    // ticks later, and the gap would otherwise make the test itself leak.
    // spyOn installs an own `catch` afterwards, so the guard still hits the spy.
    steerPromise.catch(() => {});
    abortPromise.catch(() => {});
    const steerCatch = vi.spyOn(steerPromise, "catch");
    const abortCatch = vi.spyOn(abortPromise, "catch");
    session.steer = vi.fn(() => steerPromise);
    session.abort = vi.fn(() => abortPromise);

    const promise = runAgent(fakeCtx(), "test-agent", "do something", {
      pi: fakePi,
      maxTurns: 1,
      graceTurns: 1,
    });
    await promptStarted;

    // Turn 1 steers, turn 2 hard-aborts.
    for (let i = 0; i < 2; i++) {
      session._getListeners().forEach((fn) => fn({ type: "turn_end" }));
    }

    expect(steerCatch).toHaveBeenCalled();
    expect(abortCatch).toHaveBeenCalled();

    resolvePrompt();
    const result = await promise;
    // A rejected abort() must not change the reported outcome.
    expect(result.aborted).toBe(true);
  });

  it("handles a rejected abort fired from the parent signal", async () => {
    const { session, promptStarted, resolvePrompt } = createPendingPromptSession();
    session.getActiveToolNames.mockReturnValue(["read"]);
    mockModules.mockCreateAgentSession.mockResolvedValue({ session, extensionsResult: {} });

    const controller = new AbortController();
    const promise = runAgent(fakeCtx(), "test-agent", "do something", {
      pi: fakePi,
      signal: controller.signal,
    });
    await promptStarted;

    // forwardAbortSignal fires abort() from a signal listener, so a rejection
    // escapes the run. See "attaches rejection handlers to steer and abort"
    // for why this is a .catch spy and not an unhandledRejection assertion.
    const abortPromise = Promise.reject(new Error("already aborting"));
    abortPromise.catch(() => {});
    const abortCatch = vi.spyOn(abortPromise, "catch");
    session.abort = vi.fn(() => abortPromise);

    controller.abort();

    expect(session.abort).toHaveBeenCalled();
    expect(abortCatch).toHaveBeenCalled();

    resolvePrompt();
    await promise;
  });

  it("agent completes gracefully within grace period", async () => {
    const { session, promptStarted, resolvePrompt } = createPendingPromptSession();
    session.getActiveToolNames.mockReturnValue(["read", "bash", "edit"]);
    mockModules.mockCreateAgentSession.mockResolvedValue({ session, extensionsResult: {} });

    // maxTurns=1, graceTurns=5 → steer at turn 1, abort at turn 6
    const promise = runAgent(fakeCtx(), "test-agent", "do something", {
      pi: fakePi,
      maxTurns: 1,
      graceTurns: 5,
    });

    await promptStarted;

    // Fire 3 turns (within grace period) — should steer but not abort
    for (let i = 0; i < 3; i++) {
      session._getListeners().forEach((fn) => fn({ type: "turn_end" }));
    }

    expect(session.steer).toHaveBeenCalled();
    expect(session.abort).not.toHaveBeenCalled();

    resolvePrompt();
    const result = await promise;
    expect(result.aborted).toBe(false);
    expect(result.turnLimited).toBe(true);
  });
});
