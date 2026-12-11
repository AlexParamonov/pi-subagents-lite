import { describe, it, expect, vi, beforeEach, afterEach } from "vite-plus/test";
import { fakeCtx, fakePi as makeFakePi } from "../fixtures.js";
import { mockModules, defaultAgentConfig, resetMocks, createPendingPromptSession } from "./agent-runner-mocks.js";
import { runAgent } from "../../src/agents/agent-runner.js";

const fakePi = makeFakePi();

describe("runAgent — notify buffering", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetMocks();
    fakePi.exec.mockResolvedValue({ code: 0, stdout: "true" });
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  // Trigger the mutual-exclusion warning (tools + excludeTools both set).
  function setupPendingRun() {
    const { session, promptStarted, resolvePrompt } = createPendingPromptSession();
    session.getActiveToolNames.mockReturnValue(["read", "bash", "edit"]);
    mockModules.mockCreateAgentSession.mockResolvedValue({ session, extensionsResult: {} });
    mockModules.mockGetAgentConfig.mockReturnValue({
      ...defaultAgentConfig,
      tools: ["read", "bash"],
      excludeTools: ["write"],
    });
    return { promptStarted, resolvePrompt };
  }

  it("delivers buffered warnings through ctx.ui.notify only after the turn loop", async () => {
    const { promptStarted, resolvePrompt } = setupPendingRun();
    const ctx = fakeCtx({ ui: { notify: vi.fn() } });

    const promise = runAgent(ctx, "test-agent", "do something", { pi: fakePi });

    await promptStarted;
    expect(ctx.ui.notify).not.toHaveBeenCalled();

    resolvePrompt();
    await promise;

    expect(ctx.ui.notify).toHaveBeenCalledTimes(1);
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("both tools and exclude_tools set"), "warning");
  });

  it("falls back to console.warn after the turn loop when ctx.ui.notify is unavailable", async () => {
    const { promptStarted, resolvePrompt } = setupPendingRun();
    const ctx = fakeCtx({ ui: undefined });

    const promise = runAgent(ctx, "test-agent", "do something", { pi: fakePi });

    await promptStarted;
    expect(warnSpy).not.toHaveBeenCalled();

    resolvePrompt();
    await promise;

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("both tools and exclude_tools set"));
  });
});
