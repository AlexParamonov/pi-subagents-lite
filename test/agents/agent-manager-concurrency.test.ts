/**
 * agent-manager-concurrency.test.ts — Concurrency limiting for AgentManager.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vite-plus/test";
import { fakeCtx, fakePi, makeResolvablePromise } from "../fixtures.js";
import { mockModules, mockRunResult, type OnAgentComplete } from "./manager-mocks.js";
import { AgentManager } from "../../src/agents/agent-manager.js";
import type { ConcurrencyConfig } from "../../src/agents/agent-manager.js";

describe("AgentManager concurrency", () => {
  let manager: AgentManager;
  let onComplete: Mock<OnAgentComplete>;

  beforeEach(() => {
    mockModules.resetUuidCounter();
    mockModules.mockRunAgent.mockReset();
    mockModules.mockContinueAgentSession.mockReset();
    onComplete = vi.fn<OnAgentComplete>();
  });

  afterEach(() => {
    void manager?.dispose().catch(() => {});
  });

  function start(config: ConcurrencyConfig): void {
    manager = new AgentManager(onComplete, config);
  }

  /** Spawn a background agent on a model; returns its id. */
  function spawn(prompt: string, modelKey: string, isBackground = true): string {
    return manager.spawn(fakePi(), fakeCtx(), "general-purpose", prompt, {
      description: prompt,
      modelKey,
      isBackground,
    });
  }

  function status(id: string) {
    return manager.getRecord(id)?.lifecycle.status;
  }

  it("starts all agents when under per-model limit", () => {
    start({ default: 4, models: {} });
    mockModules.mockRunAgent.mockResolvedValue(mockRunResult());

    const ids = ["task 1", "task 2", "task 3"].map((task) => spawn(task, "llamacpp/4b_small"));

    expect(ids.map(status)).toEqual(["running", "running", "running"]);
    expect(mockModules.mockRunAgent).toHaveBeenCalledTimes(3);
  });

  it("queues agents when per-model limit is reached", () => {
    start({ default: 1, models: { "llamacpp/4b_small": 1 } });

    const deferred = makeResolvablePromise();
    mockModules.mockRunAgent.mockReturnValue(deferred.promise);

    const id1 = spawn("task 1", "llamacpp/4b_small");
    const id2 = spawn("task 2", "llamacpp/4b_small");

    expect(status(id1)).toBe("running");
    expect(status(id2)).toBe("queued");
    expect(mockModules.mockRunAgent).toHaveBeenCalledTimes(1);

    deferred.resolve(mockRunResult());
  });

  it("starts queued agent when running agent completes", async () => {
    start({ default: 1, models: { "llamacpp/4b_small": 1 } });

    const deferred1 = makeResolvablePromise();
    const deferred2 = makeResolvablePromise();
    mockModules.mockRunAgent.mockReturnValueOnce(deferred1.promise).mockReturnValueOnce(deferred2.promise);

    const id1 = spawn("task 1", "llamacpp/4b_small");
    const id2 = spawn("task 2", "llamacpp/4b_small");

    expect(status(id2)).toBe("queued");

    deferred1.resolve(mockRunResult());
    await manager.getRecord(id1)!.execution.promise;

    expect(status(id2)).toBe("running");
    expect(mockModules.mockRunAgent).toHaveBeenCalledTimes(2);

    deferred2.resolve(mockRunResult());
  });

  it("queues agents per-model independently", () => {
    start({ default: 4, models: { "llamacpp/27b": 1, "llamacpp/4b": 4 } });

    const deferred1 = makeResolvablePromise();
    const deferred2 = makeResolvablePromise();
    const deferred3 = makeResolvablePromise();
    mockModules.mockRunAgent
      .mockReturnValueOnce(deferred1.promise)
      .mockReturnValueOnce(deferred2.promise)
      .mockReturnValueOnce(deferred3.promise);

    const id1 = spawn("task 1", "llamacpp/27b");
    const id2 = spawn("task 2", "llamacpp/4b");
    const id3 = spawn("task 3", "llamacpp/27b");

    expect(status(id1)).toBe("running");
    expect(status(id2)).toBe("running");
    expect(status(id3)).toBe("queued");
    expect(mockModules.mockRunAgent).toHaveBeenCalledTimes(2);

    deferred1.resolve(mockRunResult());
    deferred2.resolve(mockRunResult());
    deferred3.resolve(mockRunResult());
  });

  it("applies default limit for unknown models", () => {
    start({ default: 2, models: {} });

    const deferred = makeResolvablePromise();
    mockModules.mockRunAgent.mockReturnValue(deferred.promise);

    const ids = ["task 1", "task 2", "task 3"].map((task) => spawn(task, "claude/sonnet"));

    expect(ids.map(status)).toEqual(["running", "running", "queued"]);
    expect(mockModules.mockRunAgent).toHaveBeenCalledTimes(2);

    deferred.resolve(mockRunResult());
  });

  it("applies per-provider limit to all models from that provider", () => {
    start({ default: 4, providers: { llamacpp: 2 }, models: {} });

    const deferred1 = makeResolvablePromise();
    const deferred2 = makeResolvablePromise();
    const deferred3 = makeResolvablePromise();
    mockModules.mockRunAgent
      .mockReturnValueOnce(deferred1.promise)
      .mockReturnValueOnce(deferred2.promise)
      .mockReturnValueOnce(deferred3.promise);

    const id1 = spawn("task 1", "llamacpp/4b");
    const id2 = spawn("task 2", "llamacpp/27b");
    const id3 = spawn("task 3", "llamacpp/3b");
    const id4 = spawn("task 4", "claude/sonnet");

    expect(status(id1)).toBe("running");
    expect(status(id2)).toBe("running");
    expect(status(id3)).toBe("queued");
    expect(status(id4)).toBe("running");
    expect(mockModules.mockRunAgent).toHaveBeenCalledTimes(3);

    deferred1.resolve(mockRunResult());
    deferred2.resolve(mockRunResult());
    deferred3.resolve(mockRunResult());
  });

  it("per-model limit overrides per-provider limit", () => {
    start({ default: 4, providers: { llamacpp: 2 }, models: { "llamacpp/4b": 1 } });

    const deferred = makeResolvablePromise();
    mockModules.mockRunAgent.mockReturnValue(deferred.promise);

    const id1 = spawn("task 1", "llamacpp/4b");
    const id2 = spawn("task 2", "llamacpp/4b");

    expect(status(id1)).toBe("running");
    expect(status(id2)).toBe("queued");
    expect(mockModules.mockRunAgent).toHaveBeenCalledTimes(1);

    deferred.resolve(mockRunResult());
  });

  it("applies new limit when setConcurrency is called", () => {
    start({ default: 1, models: { "llamacpp/4b": 1 } });

    const deferred = makeResolvablePromise();
    mockModules.mockRunAgent.mockReturnValue(deferred.promise);

    spawn("task 1", "llamacpp/4b");
    const id2 = spawn("task 2", "llamacpp/4b");
    expect(status(id2)).toBe("queued");

    manager.setConcurrency({ default: 1, models: { "llamacpp/4b": 2 } });

    expect(status(id2)).toBe("running");
    expect(mockModules.mockRunAgent).toHaveBeenCalledTimes(2);

    deferred.resolve(mockRunResult());
  });

  it("reset to defaults clears per-model and per-provider slots", () => {
    start({ default: 4, providers: { llamacpp: 2 }, models: { "llamacpp/4b": 1, "claude/sonnet": 2 } });

    const deferred = makeResolvablePromise();
    mockModules.mockRunAgent.mockReturnValue(deferred.promise);

    const id1 = spawn("task 1", "llamacpp/4b");
    const id2 = spawn("task 2", "claude/sonnet");
    expect(status(id1)).toBe("running");
    expect(status(id2)).toBe("running");

    manager.setConcurrency({ default: 4 });

    const ids = ["task 3", "task 4", "task 5"].map((task) => spawn(task, "llamacpp/4b"));

    expect(ids.map(status)).toEqual(["running", "running", "running"]);
    expect(mockModules.mockRunAgent).toHaveBeenCalledTimes(5);

    deferred.resolve(mockRunResult());
  });

  it("running agent under removed slot still settles without error", async () => {
    start({ default: 4, models: { "llamacpp/4b": 1 } });

    const deferred1 = makeResolvablePromise();
    const deferred2 = makeResolvablePromise();
    mockModules.mockRunAgent.mockReturnValueOnce(deferred1.promise).mockReturnValueOnce(deferred2.promise);

    const id1 = spawn("task 1", "llamacpp/4b");
    expect(status(id1)).toBe("running");

    manager.setConcurrency({ default: 4, models: {} });

    const id2 = spawn("task 2", "llamacpp/4b");
    expect(status(id2)).toBe("running");

    deferred1.resolve(mockRunResult());
    await manager.getRecord(id1)!.execution.promise;

    expect(status(id1)).toBe("completed");
    expect(onComplete).toHaveBeenCalledTimes(1);

    deferred2.resolve(mockRunResult());
  });

  it("queues foreground agent when limit is reached", async () => {
    start({ default: 1, models: { "llamacpp/4b": 1 } });

    const deferred1 = makeResolvablePromise();
    const deferred2 = makeResolvablePromise();
    mockModules.mockRunAgent.mockReturnValueOnce(deferred1.promise).mockReturnValueOnce(deferred2.promise);

    const id1 = spawn("bg task", "llamacpp/4b");
    const id2 = spawn("fg task", "llamacpp/4b", false);

    expect(status(id1)).toBe("running");
    expect(status(id2)).toBe("queued");
    expect(mockModules.mockRunAgent).toHaveBeenCalledTimes(1);

    deferred1.resolve(mockRunResult());
    await manager.getRecord(id1)!.execution.promise;
    expect(status(id2)).toBe("running");
    expect(mockModules.mockRunAgent).toHaveBeenCalledTimes(2);
    deferred2.resolve(mockRunResult());
  });
});
