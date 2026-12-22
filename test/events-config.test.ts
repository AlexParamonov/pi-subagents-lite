/**
 * events-config.test.ts — session_start config loading in events.ts:
 * the user agent dir comes from getAgentDir() (not $HOME), and the
 * project/shared agent dirs plus the project config dir are gated
 * behind ctx.isProjectTrusted().
 */

import { describe, it, expect, vi, beforeEach } from "vite-plus/test";
import { join } from "node:path";
import { asExtensionContext } from "./pi-boundaries.js";
import { installEventsMocks } from "./events-mocks.js";

const mockSetAgentScanDirs = vi.fn();
const mockSetProjectDir = vi.fn();

// Windows-style fixtures: the home-dir fix targets Windows, where HOME may
// be unset and paths contain backslashes and spaces.
const MOCK_AGENT_DIR = "C:\\Users\\Pi User\\.pi\\agent";
const MOCK_CWD = "C:\\project";

const shellState = {
  manager: null as unknown,
  widget: null as unknown,
  store: {
    agent: { disableDefaultAgents: false },
    setDeps: vi.fn(),
    setProjectDir: mockSetProjectDir,
    reload: vi.fn(),
    notifyToolsExpanded: vi.fn(),
    dispose: vi.fn(),
  },
};

installEventsMocks({
  agentDir: MOCK_AGENT_DIR,
  agentTypes: { setAgentScanDirs: mockSetAgentScanDirs },
  shell: shellState,
});

// Import after mocks
const { scanAndRegisterAgents, loadConfigAndRegisterAgents } = await import("../src/events.js");

describe("events.ts session config loading", () => {
  beforeEach(() => {
    mockSetAgentScanDirs.mockClear();
    mockSetProjectDir.mockClear();
    shellState.manager = null;
    shellState.widget = null;
  });

  it("uses getAgentDir() (not $HOME) for the user dir and loads project dirs when trusted", async () => {
    const ctx = asExtensionContext({ cwd: MOCK_CWD, isProjectTrusted: () => true });
    await scanAndRegisterAgents(ctx);

    // Scan dirs: user (from getAgentDir()), project, shared
    expect(mockSetAgentScanDirs).toHaveBeenCalledWith(
      join(MOCK_AGENT_DIR, "agents"),
      join(MOCK_CWD, ".pi", "agents"),
      join(MOCK_CWD, ".agents", "agents"),
    );
  });

  it("skips project dirs when the project is untrusted", async () => {
    const ctx = asExtensionContext({ cwd: MOCK_CWD, isProjectTrusted: () => false });
    await scanAndRegisterAgents(ctx);

    expect(mockSetAgentScanDirs).toHaveBeenCalledWith(
      join(MOCK_AGENT_DIR, "agents"), // user dir always loaded
      "", // projectAgentDir blocked
      "", // sharedAgentDir blocked
    );
  });

  it("points the store at the project .pi dir when trusted", async () => {
    const ctx = asExtensionContext({ cwd: MOCK_CWD, isProjectTrusted: () => true });
    await loadConfigAndRegisterAgents(ctx);

    expect(mockSetProjectDir).toHaveBeenCalledWith(join(MOCK_CWD, ".pi"));
  });

  it("skips the project config when untrusted", async () => {
    const ctx = asExtensionContext({ cwd: MOCK_CWD, isProjectTrusted: () => false });
    await loadConfigAndRegisterAgents(ctx);

    expect(mockSetProjectDir).toHaveBeenCalledWith(undefined);
  });
});
