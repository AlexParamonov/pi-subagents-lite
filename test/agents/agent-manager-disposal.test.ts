/**
 * agent-manager-disposal.test.ts — Lifecycle hardening: every child session
 * terminates through the shared teardown (abort, session_shutdown, dispose)
 * exactly once, whatever the trigger: clear, parent dispose, or a run that
 * settles after its record vanished (cleared mid-setup / stopped mid-setup).
 *
 * Shared mocks: manager-mocks.ts.
 */

import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vite-plus/test";
import { fakeCtx, fakePi, makeResolvablePromise } from "../fixtures.js";
import {
  mockModules,
  mockAgentSession,
  mockRunResult,
  type MockAgentSession,
  type OnAgentComplete,
} from "./manager-mocks.js";
import { AgentManager } from "../../src/agents/agent-manager.js";
import type { AgentSession } from "@earendil-works/pi-coding-agent";

describe("AgentManager session disposal", () => {
  let manager: AgentManager;
  let onComplete: Mock<OnAgentComplete>;

  const callOrder = (session: MockAgentSession): string[] => {
    const order: string[] = [];
    session.abort.mockImplementation(async () => {
      order.push("abort");
    });
    session.extensionRunner.emit.mockImplementation(async () => {
      order.push("shutdown");
      return undefined;
    });
    session.dispose.mockImplementation(() => {
      order.push("dispose");
    });
    return order;
  };

  beforeEach(() => {
    mockModules.resetUuidCounter();
    mockModules.mockRunAgent.mockReset();
    mockModules.mockContinueAgentSession.mockReset();
    onComplete = vi.fn<OnAgentComplete>();
  });

  afterEach(() => {
    void manager?.dispose().catch(() => {});
  });

  /** One cast per file: the real session type down to the mock's vi.fn surface. */
  function mockOf(session: AgentSession): MockAgentSession {
    return session as unknown as MockAgentSession;
  }

  function spawnForeground(prompt: string, options: Record<string, unknown> = {}): string {
    return manager.spawn(fakePi(), fakeCtx(), "general-purpose", prompt, {
      description: prompt,
      modelKey: "test/model",
      ...options,
    });
  }

  describe("stray processes", () => {
    beforeEach(() => mockModules.mockReapProcesses.mockClear());

    it("reaps when a run settles while the session stays alive, without rescanning on disposal", async () => {
      manager = new AgentManager(onComplete);
      const session = mockAgentSession({ sessionId: "sess-run" });
      mockModules.mockRunAgent.mockResolvedValue(mockRunResult({ session }));
      const id = spawnForeground("task");

      await manager.getRecord(id)!.execution.promise;

      expect(mockModules.mockReapProcesses).toHaveBeenCalledOnce();
      expect(mockModules.mockReapProcesses).toHaveBeenCalledWith("sess-run");
      expect(session.dispose).not.toHaveBeenCalled();

      manager.clear(id);
      await manager.dispose();

      expect(mockModules.mockReapProcesses).toHaveBeenCalledOnce();
      expect(session.dispose).toHaveBeenCalledOnce();
    });

    it("reaps a still-running record's session on dispose", async () => {
      manager = new AgentManager(onComplete);
      const session = mockAgentSession({ sessionId: "sess-active" });
      const run = makeResolvablePromise();
      mockModules.mockRunAgent.mockReturnValue(run.promise);
      spawnForeground("task");
      mockModules.mockRunAgent.mock.calls[0][3].onSessionCreated(session);

      const disposing = manager.dispose();
      run.resolve(mockRunResult({ session }));
      await disposing;

      expect(mockModules.mockReapProcesses).toHaveBeenCalledOnce();
      expect(mockModules.mockReapProcesses).toHaveBeenCalledWith("sess-active");
    });
  });

  it("clear() then dispose(): teardown in order, the session disposed exactly once", async () => {
    manager = new AgentManager(onComplete);
    mockModules.mockRunAgent.mockResolvedValue(mockRunResult());
    const id = spawnForeground("task");
    await manager.getRecord(id)!.execution.promise;
    const session = mockOf(manager.getRecord(id)!.execution.session!);
    const order = callOrder(session);

    manager.clear(id);
    await manager.dispose();

    expect(order).toEqual(["abort", "shutdown", "dispose"]);
    expect(session.dispose).toHaveBeenCalledTimes(1);
    expect(session.extensionRunner.emit).toHaveBeenCalledWith({ type: "session_shutdown", reason: "quit" });
  });

  it("disposes a run's session that settles after its record vanished (cleared mid-setup)", async () => {
    manager = new AgentManager(onComplete);
    const deferred = makeResolvablePromise();
    mockModules.mockRunAgent.mockReturnValue(deferred.promise);
    const controller = new AbortController();
    const id = spawnForeground("task", { signal: controller.signal });
    const gate = manager.getRecord(id)!.execution.promise!;

    controller.abort();
    manager.clear(id);
    expect(manager.getRecord(id)).toBeUndefined();

    const lateSession = mockAgentSession();
    deferred.resolve(mockRunResult({ session: lateSession }));
    await gate;
    await manager.dispose();

    expect(lateSession.dispose).toHaveBeenCalledTimes(1);
    expect(lateSession.extensionRunner.emit).toHaveBeenCalledWith({ type: "session_shutdown", reason: "quit" });
  });

  it("dispose() awaits in-flight settlements and their session teardowns before returning", async () => {
    manager = new AgentManager(onComplete);
    const deferred = makeResolvablePromise();
    mockModules.mockRunAgent.mockReturnValue(deferred.promise);
    const _id = spawnForeground("task");
    const lateSession = mockAgentSession();

    const disposing = manager.dispose();
    deferred.resolve(mockRunResult({ session: lateSession }));
    await disposing;

    expect(lateSession.dispose).toHaveBeenCalledTimes(1);
  });

  it("dispose() drains session teardowns before returning", async () => {
    manager = new AgentManager(onComplete);
    mockModules.mockRunAgent.mockResolvedValue(mockRunResult());
    const id = spawnForeground("task");
    await manager.getRecord(id)!.execution.promise;
    const session = mockOf(manager.getRecord(id)!.execution.session!);

    await manager.dispose();
    expect(session.dispose).toHaveBeenCalledTimes(1);
    expect(session.abort).toHaveBeenCalledTimes(1);
    expect(session.extensionRunner.emit).toHaveBeenCalledTimes(1);
  });
});
