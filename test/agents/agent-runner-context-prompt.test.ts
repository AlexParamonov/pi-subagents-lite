/**
 * agent-runner-context-prompt.test.ts — Context files, system prompt modes,
 * project trust, defaultTools, and custom mode tests for agent-runner.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vite-plus/test";
import fs from "node:fs";
import { fakeCtx, fakePi as makeFakePi, makeSkill } from "../fixtures.js";
import { mockModules, defaultConfig, defaultAgentConfig, resetMocks, createMockSession } from "./agent-runner-mocks.js";
import type { CreateAgentSessionOptions } from "@earendil-works/pi-coding-agent";

const fakePi = makeFakePi();

import { runAgent, resolveEffectiveSystemPromptMode } from "../../src/agents/agent-runner.js";
import { BUILTIN_EXTENSION_FACTORIES } from "../../src/agents/builtin-extensions.js";

/** Install a run's session mock and return it. */
function setupRun() {
  const session = createMockSession();
  session.getActiveToolNames.mockReturnValue(["read", "bash", "edit"]);
  mockModules.mockCreateAgentSession.mockResolvedValue({ session, extensionsResult: {} });
  return session;
}

function run(ctx = fakeCtx(), options: Record<string, unknown> = {}) {
  return runAgent(ctx, "test-agent", "do something", { pi: fakePi, ...options });
}

/** The context argument buildAgentPrompt received. */
function promptContext(): Record<string, unknown> {
  return mockModules.mockBuildAgentPrompt.mock.calls[0][3] as Record<string, unknown>;
}

/** The mode argument buildAgentPrompt received. */
function promptMode(): string {
  return mockModules.mockBuildAgentPrompt.mock.calls[0][4] as string;
}

describe("runAgent — context file gating", () => {
  beforeEach(() => {
    resetMocks();
    fakePi.exec.mockResolvedValue({ code: 0, stdout: "true" });
  });

  it("loads context files when includeContextFiles is true", async () => {
    setupRun();
    mockModules.mockIncludeContextFiles = true;
    mockModules.mockLoadProjectContextFiles.mockReturnValue([{ path: "AGENTS.md", content: "project instructions" }]);

    await run();

    expect(mockModules.mockLoadProjectContextFiles).toHaveBeenCalled();
    expect(promptContext().contextFiles).toEqual([{ path: "AGENTS.md", content: "project instructions" }]);
  });

  it("does NOT load context files when includeContextFiles is false", async () => {
    setupRun();
    mockModules.mockIncludeContextFiles = false;

    await run();

    expect(mockModules.mockLoadProjectContextFiles).not.toHaveBeenCalled();
    expect(promptContext().contextFiles).toBeUndefined();
  });

  it("context file loading failure is non-fatal", async () => {
    setupRun();
    mockModules.mockIncludeContextFiles = true;
    mockModules.mockLoadProjectContextFiles.mockImplementation(() => {
      throw new Error("permission denied");
    });

    await run();

    expect(mockModules.mockLoadProjectContextFiles).toHaveBeenCalled();
    expect(mockModules.mockBuildAgentPrompt).toHaveBeenCalled();
    expect(promptContext().contextFiles).toBeUndefined();
  });

  it("includeContextFiles: false on the agent overrides the global ON setting", async () => {
    setupRun();
    mockModules.mockIncludeContextFiles = true;
    mockModules.mockGetAgentConfig.mockReturnValue({ ...defaultAgentConfig, includeContextFiles: false });

    await run();

    expect(mockModules.mockLoadProjectContextFiles).not.toHaveBeenCalled();
    expect(promptContext().contextFiles).toBeUndefined();
  });

  it("includeContextFiles: true on the agent overrides the global OFF setting", async () => {
    setupRun();
    mockModules.mockIncludeContextFiles = false;
    mockModules.mockGetAgentConfig.mockReturnValue({ ...defaultAgentConfig, includeContextFiles: true });
    mockModules.mockLoadProjectContextFiles.mockReturnValue([{ path: "AGENTS.md", content: "project instructions" }]);

    await run();

    expect(mockModules.mockLoadProjectContextFiles).toHaveBeenCalled();
    expect(promptContext().contextFiles).toEqual([{ path: "AGENTS.md", content: "project instructions" }]);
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

  it("includeSystemPrompt: true inherits the parent when global mode is replace", async () => {
    mockModules.mockSystemPromptMode = "replace";
    setupRun();
    const ctx = fakeCtx({ getSystemPrompt: vi.fn().mockReturnValue("parent prompt content") });
    mockModules.mockGetAgentConfig.mockReturnValue({ ...defaultAgentConfig, includeSystemPrompt: true });

    await run(ctx);

    expect(promptContext().parentSystemPrompt).toBe("parent prompt content");
    expect(promptMode()).toBe("inherit");
  });

  it("includeSystemPrompt: false forces replace mode when global mode is custom", async () => {
    mockModules.mockSystemPromptMode = "custom";
    setupRun();
    mockModules.mockGetAgentConfig.mockReturnValue({ ...defaultAgentConfig, includeSystemPrompt: false });

    await run();

    expect(fsReadFileSyncSpy).not.toHaveBeenCalled();
    expect(promptMode()).toBe("replace");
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

  it("creates the settings manager trusted by default (projectTrusted not set)", async () => {
    setupRun();

    await run();

    expect(mockModules.mockSettingsManagerCreate).toHaveBeenCalledWith(
      "/home/test/project", // effectiveCwd
      "/home/test/.pi/agent",
      { projectTrusted: true },
    );
  });

  it("creates the settings manager untrusted for an untrusted cross-repo target", async () => {
    setupRun();

    await run(fakeCtx(), { cwd: "/repo-b", projectTrusted: false });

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

    await run(fakeCtx(), { projectTrusted: false });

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
    await run();

    expect(sessionOpts).not.toHaveProperty("tools");
    expect(sessionOpts).not.toHaveProperty("noTools");
  });

  it("silent frontmatter + implicit OFF passes noTools: all", async () => {
    mockModules.mockLoadToolsImplicitly = false;

    await run();

    expect(sessionOpts!.noTools).toBe("all");
    expect(sessionOpts).not.toHaveProperty("tools");
  });

  it("explicit frontmatter registeredTools gates the session registry", async () => {
    mockModules.mockGetAgentConfig.mockReturnValue({ ...defaultAgentConfig, registeredTools: ["read", "bash"] });

    await run();

    expect(sessionOpts!.tools).toEqual(["read", "bash"]);
    expect(sessionOpts).not.toHaveProperty("noTools");
  });

  it("explicit frontmatter tools: false yields an empty registry", async () => {
    mockModules.mockGetConfig.mockReturnValue({ ...defaultConfig, tools: false });
    mockModules.mockGetAgentConfig.mockReturnValue({ ...defaultAgentConfig, tools: false });

    await run();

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
    setupRun();
  });

  it("passes the built-in factories to every child loader", async () => {
    await run();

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

  it("uses replace mode by default", async () => {
    mockModules.mockSystemPromptMode = "replace";
    setupRun();

    await run();

    expect(promptMode()).toBe("replace");
  });

  it("calls ctx.getSystemPrompt() when mode is inherit", async () => {
    mockModules.mockSystemPromptMode = "inherit";
    setupRun();
    const ctx = fakeCtx({ getSystemPrompt: vi.fn().mockReturnValue("parent prompt content") });

    await run(ctx);

    expect(ctx.getSystemPrompt).toHaveBeenCalled();
    expect(promptContext().parentSystemPrompt).toBe("parent prompt content");
    expect(promptMode()).toBe("inherit");
  });

  it("falls back gracefully when getSystemPrompt throws in inherit mode", async () => {
    mockModules.mockSystemPromptMode = "inherit";
    setupRun();
    const ctx = fakeCtx({
      getSystemPrompt: vi.fn().mockImplementation(() => {
        throw new Error("no prompt");
      }),
      ui: { notify: vi.fn() },
    });

    await run(ctx);

    expect(ctx.ui.notify).toHaveBeenCalledWith(
      expect.stringContaining("Failed to get parent system prompt"),
      "warning",
    );
    expect(promptContext().parentSystemPrompt).toBeUndefined();
    expect(promptMode()).toBe("inherit");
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
    setupRun();

    await run();

    expect(fsReadFileSyncSpy).toHaveBeenCalledWith(expect.stringContaining("subagents-lite-prompt.md"), "utf-8");
    expect(promptContext().customSystemPrompt).toBe("My custom system prompt");
    expect(promptMode()).toBe("custom");
  });

  it("falls back when custom file is missing (ENOENT)", async () => {
    const err = new Error("ENOENT") as NodeJS.ErrnoException;
    err.code = "ENOENT";
    fsReadFileSyncSpy.mockImplementation(() => {
      throw err;
    });
    setupRun();
    const ctx = fakeCtx({ ui: { notify: vi.fn() } });

    await run(ctx);

    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Custom prompt file not found"), "warning");
    expect(promptContext().customSystemPrompt).toBeUndefined();
    expect(promptMode()).toBe("custom");
  });

  it("falls back when custom file is empty", async () => {
    fsReadFileSyncSpy.mockReturnValue("   "); // whitespace only
    setupRun();
    const ctx = fakeCtx({ ui: { notify: vi.fn() } });

    await run(ctx);

    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Custom prompt file is empty"), "warning");
    expect(promptContext().customSystemPrompt).toBeUndefined();
  });

  it("falls back when custom file is unreadable (other error)", async () => {
    fsReadFileSyncSpy.mockImplementation(() => {
      throw new Error("permission denied");
    });
    setupRun();
    const ctx = fakeCtx({ ui: { notify: vi.fn() } });

    await run(ctx);

    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Failed to read custom prompt file"), "warning");
  });
});

/* ------------------------------------------------------------------ */
/*  runAgent — skill pool resolution                                  */
/* ------------------------------------------------------------------ */

describe("runAgent — skill pool", () => {
  // The skill loader is mocked here, so the pool only has to be the same array in both lookups' hands.
  const pool = [makeSkill("preloaded-skill", "From the resolved pool", "/skills/preloaded-skill/SKILL.md")];

  beforeEach(() => {
    resetMocks();
    fakePi.exec.mockResolvedValue({ code: 0, stdout: "true" });
    setupRun();
  });

  // One resolution serves both lists, so the content the prompt injects and the listing it narrows
  // cannot disagree about which skills exist.
  it("resolves the pool once for a preload list and a skills whitelist", async () => {
    mockModules.mockLoadAllSkills.mockResolvedValue(pool);
    mockModules.mockGetConfig.mockReturnValue({ ...defaultConfig, skills: ["listed-skill"] });
    mockModules.mockGetAgentConfig.mockReturnValue({ ...defaultAgentConfig, preloadSkills: ["preloaded-skill"] });

    await run();

    expect(mockModules.mockLoadAllSkills).toHaveBeenCalledTimes(1);
    expect(mockModules.mockPreloadSkills).toHaveBeenCalledWith(pool, ["preloaded-skill"]);
    expect(mockModules.mockLoadSkillMeta).toHaveBeenCalledWith(pool, ["listed-skill"]);
  });

  // `skills: true` is Pi's own listing and no agent preloads, so nothing names a skill by name.
  it("resolves no pool when nothing names a skill by name", async () => {
    await run();

    expect(mockModules.mockLoadAllSkills).not.toHaveBeenCalled();
  });
});
