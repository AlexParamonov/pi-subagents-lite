/**
 * agent-runner-tool-filtering.test.ts — The runAgent wiring of the tool policy.
 *
 * The policy itself (allowlist/denylist, ext/* expansion, warnings) is owned and
 * tested by agent-types-resolver.test.ts; extension-name matching by
 * package-name-matching.test.ts. This file pins only that a run applies the
 * resolved policy to the child session and the loader.
 */
import { describe, it, expect, vi, beforeEach } from "vite-plus/test";
import { fakeCtx, fakePi as makeFakePi } from "../fixtures.js";
import {
  mockModules,
  defaultConfig,
  defaultAgentConfig,
  resetMocks,
  createMockSession,
  asLoadExtensionsResult,
  type MockSession,
  type TestExtension,
} from "./agent-runner-mocks.js";
import type { CreateAgentSessionOptions } from "@earendil-works/pi-coding-agent";

const fakePi = makeFakePi();

import { runAgent } from "../../src/agents/agent-runner.js";

const TAVILY: TestExtension = {
  path: "/home/test/.pi/agent/extensions/tavily/index.ts",
  tools: new Map([
    ["web_search", {}],
    ["web_extract", {}],
  ]),
};

describe("runAgent — tool filtering", () => {
  beforeEach(() => {
    resetMocks();
    fakePi.exec.mockResolvedValue({ code: 0, stdout: "true" });
  });

  /** One run's mocks: the session's active tools, the agent frontmatter, and the loaded extensions. */
  function setup(active: string[], agent: Record<string, unknown> = {}, loaded: TestExtension[] = []): MockSession {
    const session = createMockSession();
    session.getActiveToolNames.mockReturnValue(active);
    mockModules.mockCreateAgentSession.mockResolvedValue({ session, extensionsResult: {} });
    mockModules.mockGetAgentConfig.mockReturnValue({ ...defaultAgentConfig, ...agent });
    mockModules.setLoaderExtensions(loaded);
    return session;
  }

  it("filters the Agent tool out of the active tools", async () => {
    const session = setup(["read", "bash", "edit", "Agent", "grep"]);

    await runAgent(fakeCtx(), "test-agent", "do something", { pi: fakePi });

    expect(session.getActiveTools()).toEqual(["read", "bash", "edit", "grep"]);
  });

  it("applies a tools whitelist to the active tools", async () => {
    const session = setup(["read", "bash", "edit", "write", "grep", "Agent"], { tools: ["read", "bash", "edit"] });

    await runAgent(fakeCtx(), "test-agent", "do something", { pi: fakePi });

    expect(session.getActiveTools()).toEqual(["read", "bash", "edit"]);
  });

  it("applies an excludeTools blacklist to the active tools", async () => {
    const session = setup(["read", "bash", "edit", "write", "grep", "Agent"], { excludeTools: ["write"] });

    await runAgent(fakeCtx(), "test-agent", "do something", { pi: fakePi });

    expect(session.getActiveTools()).toEqual(["read", "bash", "edit", "grep"]);
  });

  it("leaves the session's tools untouched when nothing is filtered", async () => {
    const session = setup(["read", "bash", "edit"], { excludeTools: ["write"] });

    await runAgent(fakeCtx(), "test-agent", "do something", { pi: fakePi });

    expect(session.getActiveTools()).toBeUndefined();
  });

  it("allows an extension tool by name in a whitelist", async () => {
    const session = setup(["read", "bash", "web_search", "web_extract"], { tools: ["read", "web_search"] }, [TAVILY]);

    await runAgent(fakeCtx(), "test-agent", "do something", { pi: fakePi });

    expect(session.getActiveTools()).toEqual(["read", "web_search"]);
  });

  it("seeds the session allowlist with expanded extension tools", async () => {
    // pi treats createAgentSession({ tools }) as a registry gate: a builtins-only
    // allowlist silently drops every extension tool.
    const session = setup(["read", "bash", "web_search", "web_extract"], { tools: ["read", "tavily/*"] }, [TAVILY]);
    let sessionOpts: CreateAgentSessionOptions | undefined;
    mockModules.mockCreateAgentSession.mockImplementation((opts: CreateAgentSessionOptions) => {
      sessionOpts = opts;
      return Promise.resolve({ session, extensionsResult: {} });
    });

    await runAgent(fakeCtx(), "test-agent", "do something", { pi: fakePi });

    expect(sessionOpts!.tools).toEqual(["read", "web_search", "web_extract"]);
    expect(session.getActiveTools()).toEqual(["read", "web_search", "web_extract"]);
  });

  it("warns about an unknown tool name and does not activate it", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const session = setup(["read", "bash", "web_search"], { tools: ["read", "foobar"] }, [TAVILY]);

      await runAgent(fakeCtx({ ui: undefined }), "test-agent", "do something", { pi: fakePi });

      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('tool "foobar" not found in any loaded extension'));
      expect(session.getActiveTools()).toEqual(["read"]);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("runAgent — extension filtering at the loader", () => {
  beforeEach(() => {
    resetMocks();
    fakePi.exec.mockResolvedValue({ code: 0, stdout: "true" });
  });

  function setup(): MockSession {
    const session = createMockSession();
    session.getActiveToolNames.mockReturnValue(["read", "bash", "web_search"]);
    mockModules.mockCreateAgentSession.mockResolvedValue({ session, extensionsResult: {} });
    return session;
  }

  function loadedExtensions() {
    return asLoadExtensionsResult({
      extensions: [TAVILY, { path: "/home/test/.pi/agent/extensions/quality-monitor/index.ts", tools: new Map() }],
      errors: [],
      runtime: {},
    });
  }

  it("filters loaded extensions to the configured whitelist", async () => {
    setup();
    mockModules.mockGetConfig.mockReturnValue({ ...defaultConfig, extensions: ["tavily"] });

    await runAgent(fakeCtx(), "test-agent", "do something", { pi: fakePi });

    const loaderOpts = mockModules.getLoaderOpts();
    expect(loaderOpts.noExtensions).toBe(false);
    expect(loaderOpts.extensionsOverride!(loadedExtensions()).extensions.map((e) => e.path)).toEqual([TAVILY.path]);
  });

  it("filters loaded extensions by the frontmatter's excludeExtensions", async () => {
    setup();
    mockModules.mockGetConfig.mockReturnValue({ ...defaultConfig, extensions: true });
    mockModules.mockGetAgentConfig.mockReturnValue({ ...defaultAgentConfig, excludeExtensions: ["quality-monitor"] });

    await runAgent(fakeCtx(), "test-agent", "do something", { pi: fakePi });

    const override = mockModules.getLoaderOpts().extensionsOverride!;
    expect(override(loadedExtensions()).extensions.map((e) => e.path)).toEqual([TAVILY.path]);
  });

  it("passes no override when extensions are all loaded", async () => {
    setup();
    mockModules.mockGetConfig.mockReturnValue({ ...defaultConfig, extensions: true });

    await runAgent(fakeCtx(), "test-agent", "do something", { pi: fakePi });

    expect(mockModules.getLoaderOpts().noExtensions).toBe(false);
    expect(mockModules.getLoaderOpts().extensionsOverride).toBeUndefined();
  });

  it("disables extension loading when extensions is false", async () => {
    setup();
    mockModules.mockGetConfig.mockReturnValue({ ...defaultConfig, extensions: false });

    await runAgent(fakeCtx(), "test-agent", "do something", { pi: fakePi });

    expect(mockModules.getLoaderOpts().noExtensions).toBe(true);
    expect(mockModules.getLoaderOpts().extensionsOverride).toBeUndefined();
  });
});
