/**
 * agent-runner-context-prompt.test.ts — Context files, system prompt modes,
 * project trust, defaultTools, and custom mode tests for agent-runner.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vite-plus/test";
import fs from "node:fs";
import { fakeCtx, fakePi as makeFakePi } from "../fixtures.js";
import { mockModules, defaultConfig, defaultAgentConfig, resetMocks, createMockSession } from "./agent-runner-mocks.js";
import type { CreateAgentSessionOptions, Skill } from "@earendil-works/pi-coding-agent";

const fakePi = makeFakePi();

import { runAgent, resolveEffectiveSystemPromptMode } from "../../src/agents/agent-runner.js";
import { BUILTIN_EXTENSION_FACTORIES } from "../../src/agents/builtin-extensions.js";

describe("runAgent — context file gating", () => {
  beforeEach(() => {
    resetMocks();
    fakePi.exec.mockResolvedValue({ code: 0, stdout: "true" });
  });

  it("loads context files when includeContextFiles is true", async () => {
    const session = createMockSession();
    session.getActiveToolNames.mockReturnValue(["read", "bash", "edit"]);
    mockModules.mockCreateAgentSession.mockResolvedValue({ session, extensionsResult: {} });
    mockModules.mockIncludeContextFiles = true;
    mockModules.mockLoadProjectContextFiles.mockReturnValue([{ path: "AGENTS.md", content: "project instructions" }]);

    await runAgent(fakeCtx(), "test-agent", "do something", { pi: fakePi });

    expect(mockModules.mockLoadProjectContextFiles).toHaveBeenCalled();
    expect(mockModules.mockBuildAgentPrompt).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        contextFiles: [{ path: "AGENTS.md", content: "project instructions" }],
      }),
      expect.anything(),
    );
  });

  it("does NOT load context files when includeContextFiles is false", async () => {
    const session = createMockSession();
    session.getActiveToolNames.mockReturnValue(["read", "bash", "edit"]);
    mockModules.mockCreateAgentSession.mockResolvedValue({ session, extensionsResult: {} });
    mockModules.mockIncludeContextFiles = false;

    await runAgent(fakeCtx(), "test-agent", "do something", { pi: fakePi });

    expect(mockModules.mockLoadProjectContextFiles).not.toHaveBeenCalled();
    expect(mockModules.mockBuildAgentPrompt).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.not.objectContaining({ contextFiles: expect.anything() }),
      expect.anything(),
    );
  });

  it("context file loading failure is non-fatal", async () => {
    const session = createMockSession();
    session.getActiveToolNames.mockReturnValue(["read", "bash", "edit"]);
    mockModules.mockCreateAgentSession.mockResolvedValue({ session, extensionsResult: {} });
    mockModules.mockIncludeContextFiles = true;
    mockModules.mockLoadProjectContextFiles.mockImplementation(() => {
      throw new Error("permission denied");
    });

    await runAgent(fakeCtx(), "test-agent", "do something", { pi: fakePi });

    expect(mockModules.mockLoadProjectContextFiles).toHaveBeenCalled();
    // buildAgentPrompt still called (without contextFiles)
    expect(mockModules.mockBuildAgentPrompt).toHaveBeenCalled();
  });
  it("includeContextFiles: false on the agent overrides the global ON setting", async () => {
    const session = createMockSession();
    session.getActiveToolNames.mockReturnValue(["read", "bash", "edit"]);
    mockModules.mockCreateAgentSession.mockResolvedValue({ session, extensionsResult: {} });
    mockModules.mockIncludeContextFiles = true;
    mockModules.mockGetAgentConfig.mockReturnValue({
      ...defaultAgentConfig,
      includeContextFiles: false,
    });

    await runAgent(fakeCtx(), "test-agent", "do something", { pi: fakePi });

    expect(mockModules.mockLoadProjectContextFiles).not.toHaveBeenCalled();
    expect(mockModules.mockBuildAgentPrompt).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.not.objectContaining({ contextFiles: expect.anything() }),
      expect.anything(),
    );
  });

  it("includeContextFiles: true on the agent overrides the global OFF setting", async () => {
    const session = createMockSession();
    session.getActiveToolNames.mockReturnValue(["read", "bash", "edit"]);
    mockModules.mockCreateAgentSession.mockResolvedValue({ session, extensionsResult: {} });
    mockModules.mockIncludeContextFiles = false;
    mockModules.mockGetAgentConfig.mockReturnValue({
      ...defaultAgentConfig,
      includeContextFiles: true,
    });
    mockModules.mockLoadProjectContextFiles.mockReturnValue([{ path: "AGENTS.md", content: "project instructions" }]);

    await runAgent(fakeCtx(), "test-agent", "do something", { pi: fakePi });

    expect(mockModules.mockLoadProjectContextFiles).toHaveBeenCalled();
    expect(mockModules.mockBuildAgentPrompt).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        contextFiles: [{ path: "AGENTS.md", content: "project instructions" }],
      }),
      expect.anything(),
    );
  });
});

/* ------------------------------------------------------------------ */
/*  runAgent — per-agent system prompt overrides (include_system_prompt) */
/* ------------------------------------------------------------------ */

describe("runAgent — include_system_prompt overrides", () => {
  let fsReadFileSyncSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetMocks();
    fakePi.exec.mockResolvedValue({ code: 0, stdout: "true" });
    fsReadFileSyncSpy = vi.spyOn(fs, "readFileSync");
  });

  afterEach(() => {
    fsReadFileSyncSpy.mockRestore();
  });

  function mockSession() {
    const session = createMockSession();
    session.getActiveToolNames.mockReturnValue(["read", "bash", "edit"]);
    mockModules.mockCreateAgentSession.mockResolvedValue({ session, extensionsResult: {} });
    return session;
  }

  it("includeSystemPrompt: true inherits the parent when global mode is replace", async () => {
    mockModules.mockSystemPromptMode = "replace";
    mockSession();
    mockModules.mockGetAgentConfig.mockReturnValue({
      ...defaultAgentConfig,
      includeSystemPrompt: true,
    });
    const ctx = fakeCtx();
    ctx.getSystemPrompt = vi.fn().mockReturnValue("parent prompt content");

    await runAgent(ctx, "test-agent", "do something", { pi: fakePi });

    expect(ctx.getSystemPrompt).toHaveBeenCalled();
    expect(mockModules.mockBuildAgentPrompt).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ parentSystemPrompt: "parent prompt content" }),
      "inherit",
    );
  });

  it("includeSystemPrompt: true inherits the parent when global mode is inherit", async () => {
    mockModules.mockSystemPromptMode = "inherit";
    mockSession();
    mockModules.mockGetAgentConfig.mockReturnValue({
      ...defaultAgentConfig,
      includeSystemPrompt: true,
    });
    const ctx = fakeCtx();
    ctx.getSystemPrompt = vi.fn().mockReturnValue("parent prompt content");

    await runAgent(ctx, "test-agent", "do something", { pi: fakePi });

    expect(mockModules.mockBuildAgentPrompt).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ parentSystemPrompt: "parent prompt content" }),
      "inherit",
    );
  });

  it("includeSystemPrompt: true uses the custom prompt when global mode is custom", async () => {
    mockModules.mockSystemPromptMode = "custom";
    mockSession();
    mockModules.mockGetAgentConfig.mockReturnValue({
      ...defaultAgentConfig,
      includeSystemPrompt: true,
    });
    fsReadFileSyncSpy.mockReturnValue("My custom system prompt");
    const ctx = fakeCtx();
    ctx.getSystemPrompt = vi.fn().mockReturnValue("parent prompt content");

    await runAgent(ctx, "test-agent", "do something", { pi: fakePi });

    expect(fsReadFileSyncSpy).toHaveBeenCalledWith(expect.stringContaining("subagents-lite-prompt.md"), "utf-8");
    expect(ctx.getSystemPrompt).not.toHaveBeenCalled();
    expect(mockModules.mockBuildAgentPrompt).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ customSystemPrompt: "My custom system prompt" }),
      "custom",
    );
  });

  it("includeSystemPrompt: false forces replace mode when global mode is custom", async () => {
    mockModules.mockSystemPromptMode = "custom";
    mockSession();
    mockModules.mockGetAgentConfig.mockReturnValue({
      ...defaultAgentConfig,
      includeSystemPrompt: false,
    });

    await runAgent(fakeCtx(), "test-agent", "do something", { pi: fakePi });

    expect(fsReadFileSyncSpy).not.toHaveBeenCalled();
    expect(mockModules.mockBuildAgentPrompt).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      "replace",
    );
  });

  it("includeSystemPrompt: false forces replace mode when global mode is inherit", async () => {
    mockModules.mockSystemPromptMode = "inherit";
    mockSession();
    mockModules.mockGetAgentConfig.mockReturnValue({
      ...defaultAgentConfig,
      includeSystemPrompt: false,
    });
    const ctx = fakeCtx();
    ctx.getSystemPrompt = vi.fn().mockReturnValue("parent prompt content");

    await runAgent(ctx, "test-agent", "do something", { pi: fakePi });

    expect(ctx.getSystemPrompt).not.toHaveBeenCalled();
    expect(mockModules.mockBuildAgentPrompt).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.not.objectContaining({ parentSystemPrompt: expect.anything() }),
      "replace",
    );
  });
});

/* ------------------------------------------------------------------ */
/*  resolveEffectiveSystemPromptMode — effective mode rule             */
/* ------------------------------------------------------------------ */

describe("resolveEffectiveSystemPromptMode", () => {
  it.each([
    ["replace", true, "inherit"],
    ["inherit", true, "inherit"],
    ["custom", true, "custom"],
    ["custom", false, "replace"],
    ["inherit", false, "replace"],
    ["replace", false, "replace"],
    ["replace", undefined, "replace"],
    ["custom", undefined, "custom"],
    ["inherit", undefined, "inherit"],
  ] as const)("global %s + override %s → %s", (globalMode, override, expected) => {
    expect(resolveEffectiveSystemPromptMode(globalMode, override)).toBe(expected);
  });
});
describe("runAgent — project trust threading", () => {
  beforeEach(() => {
    resetMocks();
    fakePi.exec.mockResolvedValue({ code: 0, stdout: "true" });
  });

  function mockSession() {
    const session = createMockSession();
    session.getActiveToolNames.mockReturnValue(["read", "bash", "edit"]);
    mockModules.mockCreateAgentSession.mockResolvedValue({ session, extensionsResult: {} });
    return session;
  }

  it("creates the settings manager trusted by default (projectTrusted not set)", async () => {
    mockSession();
    await runAgent(fakeCtx(), "test-agent", "do something", { pi: fakePi });

    expect(mockModules.mockSettingsManagerCreate).toHaveBeenCalledWith(
      "/home/test/project", // effectiveCwd
      "/home/test/.pi/agent",
      { projectTrusted: true },
    );
  });

  it("creates the settings manager untrusted for an untrusted cross-repo target", async () => {
    mockSession();
    await runAgent(fakeCtx(), "test-agent", "do something", {
      pi: fakePi,
      cwd: "/repo-b",
      projectTrusted: false,
    });

    expect(mockModules.mockSettingsManagerCreate).toHaveBeenCalledWith("/repo-b", "/home/test/.pi/agent", {
      projectTrusted: false,
    });
  });

  it("threads the same settings manager into the resource loader and the session", async () => {
    const settingsManager = {
      isProjectTrusted: () => false,
      getDefaultTools: () => undefined,
      getModelThinkingLevel: () => undefined,
    };
    mockModules.mockSettingsManagerCreate.mockReturnValue(settingsManager);

    const session = createMockSession();
    session.getActiveToolNames.mockReturnValue(["read", "bash", "edit"]);
    let sessionOpts: CreateAgentSessionOptions | undefined;
    mockModules.mockCreateAgentSession.mockImplementation((opts: CreateAgentSessionOptions) => {
      sessionOpts = opts;
      return Promise.resolve({ session, extensionsResult: {} });
    });

    await runAgent(fakeCtx(), "test-agent", "do something", { pi: fakePi, projectTrusted: false });

    // The loader opts carry the same manager instance
    expect(mockModules.getLoaderOpts().settingsManager).toBe(settingsManager);
    // And the session receives it via the settingsManager option
    expect(sessionOpts!.settingsManager).toBe(settingsManager);
  });
});

/* ------------------------------------------------------------------ */
/*  runAgent — session tool gate (delegation to pi)                    */
/* ------------------------------------------------------------------ */

describe("runAgent — session tool gate", () => {
  let sessionOpts: CreateAgentSessionOptions | undefined;

  beforeEach(() => {
    resetMocks();
    fakePi.exec.mockResolvedValue({ code: 0, stdout: "true" });
    const session = createMockSession();
    session.getActiveToolNames.mockReturnValue(["read", "bash", "edit"]);
    mockModules.mockCreateAgentSession.mockImplementation((opts: CreateAgentSessionOptions) => {
      sessionOpts = opts;
      return Promise.resolve({ session, extensionsResult: {} });
    });
  });

  it("silent frontmatter + implicit ON passes no tool override — pi applies defaultTools", async () => {
    await runAgent(fakeCtx(), "test-agent", "do something", { pi: fakePi });

    expect(sessionOpts).not.toHaveProperty("tools");
    expect(sessionOpts).not.toHaveProperty("noTools");
  });

  it("silent frontmatter + implicit OFF passes noTools: all", async () => {
    mockModules.mockLoadToolsImplicitly = false;
    await runAgent(fakeCtx(), "test-agent", "do something", { pi: fakePi });

    expect(sessionOpts!.noTools).toBe("all");
    expect(sessionOpts).not.toHaveProperty("tools");
  });

  it("explicit frontmatter registeredTools gates the session registry", async () => {
    mockModules.mockGetAgentConfig.mockReturnValue({ ...defaultAgentConfig, registeredTools: ["read", "bash"] });
    await runAgent(fakeCtx(), "test-agent", "do something", { pi: fakePi });

    expect(sessionOpts!.tools).toEqual(["read", "bash"]);
    expect(sessionOpts).not.toHaveProperty("noTools");
  });

  it("explicit frontmatter registeredTools gates even with implicit loading OFF", async () => {
    mockModules.mockLoadToolsImplicitly = false;
    mockModules.mockGetAgentConfig.mockReturnValue({ ...defaultAgentConfig, registeredTools: ["read"] });
    await runAgent(fakeCtx(), "test-agent", "do something", { pi: fakePi });

    expect(sessionOpts!.tools).toEqual(["read"]);
  });

  it("explicit frontmatter tools: false yields an empty registry", async () => {
    mockModules.mockGetConfig.mockReturnValue({ ...defaultConfig, tools: false });
    mockModules.mockGetAgentConfig.mockReturnValue({ ...defaultAgentConfig, tools: false });
    await runAgent(fakeCtx(), "test-agent", "do something", { pi: fakePi });

    expect(sessionOpts!.tools).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/*  runAgent — built-in extension factories for the child loader       */
/* ------------------------------------------------------------------ */

describe("runAgent — built-in extension factories", () => {
  beforeEach(() => {
    resetMocks();
    fakePi.exec.mockResolvedValue({ code: 0, stdout: "true" });
    const session = createMockSession();
    session.getActiveToolNames.mockReturnValue(["read", "bash", "edit"]);
    mockModules.mockCreateAgentSession.mockResolvedValue({ session, extensionsResult: {} });
  });

  it("passes the built-in factories to every child loader", async () => {
    await runAgent(fakeCtx(), "test-agent", "do something", { pi: fakePi });

    expect(mockModules.getLoaderOpts().extensionFactories).toBe(BUILTIN_EXTENSION_FACTORIES);
  });
});

/* ------------------------------------------------------------------ */
/*  runAgent — system prompt modes (replace, inherit, custom)         */
/* ------------------------------------------------------------------ */

describe("runAgent — system prompt modes", () => {
  beforeEach(() => {
    resetMocks();
    fakePi.exec.mockResolvedValue({ code: 0, stdout: "true" });
  });

  it("uses replace mode by default — passes 'replace' to buildAgentPrompt", async () => {
    mockModules.mockSystemPromptMode = "replace";
    const session = createMockSession();
    session.getActiveToolNames.mockReturnValue(["read", "bash", "edit"]);
    mockModules.mockCreateAgentSession.mockResolvedValue({ session, extensionsResult: {} });

    await runAgent(fakeCtx(), "test-agent", "do something", { pi: fakePi });

    expect(mockModules.mockBuildAgentPrompt).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.anything(),
      "replace",
    );
  });

  it("calls ctx.getSystemPrompt() when mode is inherit", async () => {
    mockModules.mockSystemPromptMode = "inherit";
    const session = createMockSession();
    session.getActiveToolNames.mockReturnValue(["read", "bash", "edit"]);
    mockModules.mockCreateAgentSession.mockResolvedValue({ session, extensionsResult: {} });

    const ctx = fakeCtx();
    ctx.getSystemPrompt = vi.fn().mockReturnValue("parent prompt content");

    await runAgent(ctx, "test-agent", "do something", { pi: fakePi });

    expect(ctx.getSystemPrompt).toHaveBeenCalled();
    expect(mockModules.mockBuildAgentPrompt).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ parentSystemPrompt: "parent prompt content" }),
      "inherit",
    );
  });

  it("falls back gracefully when getSystemPrompt throws in inherit mode", async () => {
    mockModules.mockSystemPromptMode = "inherit";
    const session = createMockSession();
    session.getActiveToolNames.mockReturnValue(["read", "bash", "edit"]);
    mockModules.mockCreateAgentSession.mockResolvedValue({ session, extensionsResult: {} });

    const ctx = fakeCtx({
      getSystemPrompt: vi.fn().mockImplementation(() => {
        throw new Error("no prompt");
      }),
      ui: { notify: vi.fn() },
    });

    await runAgent(ctx, "test-agent", "do something", { pi: fakePi });

    // Notified about the failure
    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("Failed to get parent system prompt"),
      "warning",
    );
    // buildAgentPrompt still called — without parentSystemPrompt
    expect(mockModules.mockBuildAgentPrompt).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.not.objectContaining({ parentSystemPrompt: expect.anything() }),
      "inherit",
    );
  });
});

/* ------------------------------------------------------------------ */
/*  runAgent — custom mode (file reading, fallback)                   */
/* ------------------------------------------------------------------ */

describe("runAgent — custom mode", () => {
  let fsReadFileSyncSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetMocks();
    fakePi.exec.mockResolvedValue({ code: 0, stdout: "true" });
    mockModules.mockSystemPromptMode = "custom";
    fsReadFileSyncSpy = vi.spyOn(fs, "readFileSync");
  });

  afterEach(() => {
    fsReadFileSyncSpy.mockRestore();
  });

  it("reads custom prompt file and passes content to buildAgentPrompt", async () => {
    fsReadFileSyncSpy.mockReturnValue("My custom system prompt");
    const session = createMockSession();
    session.getActiveToolNames.mockReturnValue(["read", "bash", "edit"]);
    mockModules.mockCreateAgentSession.mockResolvedValue({ session, extensionsResult: {} });

    await runAgent(fakeCtx(), "test-agent", "do something", { pi: fakePi });

    expect(fsReadFileSyncSpy).toHaveBeenCalledWith(expect.stringContaining("subagents-lite-prompt.md"), "utf-8");
    expect(mockModules.mockBuildAgentPrompt).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ customSystemPrompt: "My custom system prompt" }),
      "custom",
    );
  });

  it("falls back when custom file is missing (ENOENT)", async () => {
    const err = new Error("ENOENT") as NodeJS.ErrnoException;
    err.code = "ENOENT";
    fsReadFileSyncSpy.mockImplementation(() => {
      throw err;
    });
    const session = createMockSession();
    session.getActiveToolNames.mockReturnValue(["read", "bash", "edit"]);
    mockModules.mockCreateAgentSession.mockResolvedValue({ session, extensionsResult: {} });

    const ctx = fakeCtx({ ui: { notify: vi.fn() } });

    await runAgent(ctx, "test-agent", "do something", { pi: fakePi });

    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Custom prompt file not found"), "warning");
    // buildAgentPrompt called without customSystemPrompt
    expect(mockModules.mockBuildAgentPrompt).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.not.objectContaining({ customSystemPrompt: expect.anything() }),
      "custom",
    );
  });

  it("falls back when custom file is empty", async () => {
    fsReadFileSyncSpy.mockReturnValue("   "); // whitespace only
    const session = createMockSession();
    session.getActiveToolNames.mockReturnValue(["read", "bash", "edit"]);
    mockModules.mockCreateAgentSession.mockResolvedValue({ session, extensionsResult: {} });

    const ctx = fakeCtx({ ui: { notify: vi.fn() } });

    await runAgent(ctx, "test-agent", "do something", { pi: fakePi });

    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Custom prompt file is empty"), "warning");
    expect(mockModules.mockBuildAgentPrompt).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.anything(),
      expect.not.objectContaining({ customSystemPrompt: expect.anything() }),
      "custom",
    );
  });

  it("falls back when custom file is unreadable (other error)", async () => {
    fsReadFileSyncSpy.mockImplementation(() => {
      throw new Error("permission denied");
    });
    const session = createMockSession();
    session.getActiveToolNames.mockReturnValue(["read", "bash", "edit"]);
    mockModules.mockCreateAgentSession.mockResolvedValue({ session, extensionsResult: {} });

    const ctx = fakeCtx({ ui: { notify: vi.fn() } });

    await runAgent(ctx, "test-agent", "do something", { pi: fakePi });

    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Failed to read custom prompt file"), "warning");
  });
});

/* ------------------------------------------------------------------ */
/*  runAgent — skill pool resolution                                  */
/* ------------------------------------------------------------------ */

describe("runAgent — skill pool", () => {
  /** One pool entry as Pi's resolver returns one; only these fields are read by the two lookups. */
  const pool: Skill[] = [
    {
      name: "preloaded-skill",
      description: "From the resolved pool",
      filePath: "/skills/preloaded-skill/SKILL.md",
      baseDir: "/skills",
      sourceInfo: {} as Skill["sourceInfo"],
      disableModelInvocation: false,
    },
  ];

  beforeEach(() => {
    resetMocks();
    fakePi.exec.mockResolvedValue({ code: 0, stdout: "true" });
    const session = createMockSession();
    session.getActiveToolNames.mockReturnValue(["read", "bash", "edit"]);
    mockModules.mockCreateAgentSession.mockResolvedValue({ session, extensionsResult: {} });
  });

  // One resolution serves both lists, so the content the prompt injects and the listing it narrows
  // cannot disagree about which skills exist.
  it("resolves the pool once for a preload list and a skills whitelist", async () => {
    mockModules.mockLoadAllSkills.mockResolvedValue(pool);
    mockModules.mockGetConfig.mockReturnValue({ ...defaultConfig, skills: ["listed-skill"] });
    mockModules.mockGetAgentConfig.mockReturnValue({ ...defaultAgentConfig, preloadSkills: ["preloaded-skill"] });

    await runAgent(fakeCtx(), "test-agent", "do something", { pi: fakePi });

    expect(mockModules.mockLoadAllSkills).toHaveBeenCalledTimes(1);
    expect(mockModules.mockPreloadSkills).toHaveBeenCalledWith(pool, ["preloaded-skill"]);
    expect(mockModules.mockLoadSkillMeta).toHaveBeenCalledWith(pool, ["listed-skill"]);
  });

  // `skills: true` is Pi's own listing and no agent preloads, so nothing names a skill by name.
  it("resolves no pool when nothing names a skill by name", async () => {
    await runAgent(fakeCtx(), "test-agent", "do something", { pi: fakePi });

    expect(mockModules.mockLoadAllSkills).not.toHaveBeenCalled();
  });
});

/* ------------------------------------------------------------------ */
/*  runAgent — notify buffering (session tree corruption fix)          */
/* ------------------------------------------------------------------ */
