/**
 * menu-debug.test.ts — Tests for showDebugMenu using SelectList.
 *
 * Uses ctx.ui.custom (not ctx.ui.select).
 * The debug menu is a SelectList with 2 items that execute actions on select.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vite-plus/test";
import { mockModules, resetConfig } from "../../menu-mock-setup.js";
import { createMockCtx } from "../../menu-test-helpers.js";
import { getAllTypes, getAvailableTypes, getAgentConfig } from "../../../src/agents/agent-types.js";
import type { Component, SelectItem, SelectListTheme } from "@earendil-works/pi-tui";
import type { SettingsListWrapperOptions } from "../../../src/ui/menu/wrappers/settings-list.js";

// Capture SettingsManager creation so the menu's defaultTools read is
// test-controllable without touching real pi settings files.
const codingAgentMock = vi.hoisted(() => ({
  SettingsManager: {
    create: vi.fn<() => { getDefaultTools: () => string[] | undefined }>(() => ({
      getDefaultTools: () => ["read", "bash", "edit", "write"],
    })),
  },
  getAgentDir: vi.fn(() => "/home/test/.pi/agent"),
}));

vi.mock("@earendil-works/pi-coding-agent", () => codingAgentMock);

// Capture SelectList constructor calls
let selectListCalls: Array<{
  items: SelectItem[];
  onSelect?: (item: SelectItem) => void;
  onCancel?: () => void;
}> = [];

let settingsListWrapperCalls: Array<{
  component: Component;
  options: SettingsListWrapperOptions;
}> = [];

vi.mock("@earendil-works/pi-tui", () => {
  return {
    SettingsList: class MockSettingsList {
      constructor() {}
    },
    SelectList: class MockSelectList {
      items: SelectItem[];
      maxVisible: number;
      onSelect?: (item: SelectItem) => void;
      onCancel?: () => void;
      constructor(items: SelectItem[], maxVisible: number, _theme: SelectListTheme) {
        this.items = items;
        this.maxVisible = maxVisible;
        selectListCalls.push(this);
      }
      render() {
        return [];
      }
      handleInput() {}
    },
    Input: class MockInput {
      value = "";
      onSubmit?: (v: string) => void;
      onEscape?: () => void;
      setValue(v: string) {
        this.value = v;
      }
      getValue() {
        return this.value;
      }
    },
  };
});

// Capture SettingsListWrapper usage
vi.mock("../../../src/ui/menu/wrappers/settings-list.js", () => ({
  SettingsListWrapper: class MockSettingsListWrapper {
    constructor(component: Component, options: SettingsListWrapperOptions) {
      settingsListWrapperCalls.push({ component, options });
    }
    render() {
      return [];
    }
    handleInput() {}
    invalidate() {}
  },
}));

// Import AFTER mock setup
import { showDebugMenu } from "../../../src/ui/menu/menu-debug.js";

afterEach(() => resetConfig());

describe("showDebugMenu — agent types action (SelectList)", () => {
  beforeEach(() => {
    selectListCalls = [];
    settingsListWrapperCalls = [];
    vi.clearAllMocks();
    codingAgentMock.SettingsManager.create.mockReturnValue({
      getDefaultTools: () => ["read", "bash", "edit", "write"],
    });
  });

  it("shows 'No agent types available' when getAllTypes returns empty", async () => {
    vi.mocked(getAllTypes).mockReturnValue([]);
    const ctx = createMockCtx();
    await showDebugMenu(ctx);
    // Simulate selecting "agent-types"
    selectListCalls[0].onSelect!({ value: "agent-types", label: "Agent types" });
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("No agent types available"), "info");
    // Empty branch opens no further UI: only the debug menu's custom call
    expect(ctx.ui.custom).toHaveBeenCalledTimes(1);
  });

  it("marks hidden types with [HIDDEN]", async () => {
    vi.mocked(getAllTypes).mockReturnValue(["secret-agent"]);
    vi.mocked(getAgentConfig).mockImplementation((name: string) => {
      if (name === "secret-agent") return { name, description: "Hidden agent", hidden: true, systemPrompt: "" };
      return undefined;
    });
    const ctx = createMockCtx();
    await showDebugMenu(ctx);
    selectListCalls[0].onSelect!({ value: "agent-types", label: "Agent types" });
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("[HIDDEN]"), "info");
  });

  it("shows explicit registeredTools when present", async () => {
    vi.mocked(getAllTypes).mockReturnValue(["tool-agent"]);
    vi.mocked(getAgentConfig).mockImplementation(() => ({
      name: "tool-agent",
      description: "Agent with tools",
      registeredTools: ["file_read", "file_write"],
      systemPrompt: "",
    }));
    const ctx = createMockCtx();
    await showDebugMenu(ctx);
    selectListCalls[0].onSelect!({ value: "agent-types", label: "Agent types" });
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Tools: file_read, file_write"), "info");
  });

  it("shows pi's resolved defaultTools when registeredTools is absent", async () => {
    vi.mocked(getAllTypes).mockReturnValue(["default-agent"]);
    vi.mocked(getAgentConfig).mockImplementation(() => ({
      name: "default-agent",
      description: "Default agent",
      systemPrompt: "",
    }));
    const ctx = createMockCtx();
    await showDebugMenu(ctx);
    selectListCalls[0].onSelect!({ value: "agent-types", label: "Agent types" });
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Tools: read, bash, edit, write"), "info");
    // The generic "all built-in tools" placeholder is gone.
    expect(ctx.ui.notify).not.toHaveBeenCalledWith(expect.stringContaining("all built-in tools"), "info");
  });

  it("reads defaultTools from a SettingsManager over the menu cwd and agent dir", async () => {
    codingAgentMock.SettingsManager.create.mockReturnValue({ getDefaultTools: () => ["read", "bash", "grep"] });
    vi.mocked(getAllTypes).mockReturnValue(["general-purpose"]);
    vi.mocked(getAgentConfig).mockImplementation(() => ({
      name: "general-purpose",
      description: "General-purpose agent",
      systemPrompt: "",
    }));
    const ctx = { ...createMockCtx(), cwd: "/repo" };
    await showDebugMenu(ctx);
    selectListCalls[0].onSelect!({ value: "agent-types", label: "Agent types" });
    // Same manager acquisition as the spawn path: SettingsManager over cwd + agent dir.
    expect(codingAgentMock.SettingsManager.create).toHaveBeenCalledWith("/repo", "/home/test/.pi/agent");
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Tools: read, bash, grep"), "info");
  });

  it("shows '(none)' when the effective tool set is empty", async () => {
    vi.mocked(getAllTypes).mockReturnValue(["tool-agent"]);
    vi.mocked(getAgentConfig).mockImplementation(() => ({
      name: "tool-agent",
      description: "Agent with no tools",
      systemPrompt: "",
    }));
    codingAgentMock.SettingsManager.create.mockReturnValue({ getDefaultTools: () => [] });
    const ctx = createMockCtx();
    await showDebugMenu(ctx);
    selectListCalls[0].onSelect!({ value: "agent-types", label: "Agent types" });
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("Tools: (none)"), "info");
  });

  it("shows pi's fallback set when defaultTools is unconfigured and tool loading is implicit", async () => {
    vi.mocked(getAllTypes).mockReturnValue(["silent-agent"]);
    vi.mocked(getAgentConfig).mockImplementation(() => ({
      name: "silent-agent",
      description: "Agent with silent frontmatter",
      systemPrompt: "",
    }));
    codingAgentMock.SettingsManager.create.mockReturnValue({ getDefaultTools: () => undefined });
    const ctx = createMockCtx();
    await showDebugMenu(ctx);
    selectListCalls[0].onSelect!({ value: "agent-types", label: "Agent types" });
    // The delegated child starts with pi's DEFAULT_TOOL_NAMES here, not "(none)".
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("read, bash, edit, write"), "info");
  });

  it("shows '(none)' for a silent agent when defaultTools is unconfigured and implicit loading is off", async () => {
    mockModules.mockConfig.agent.loadToolsImplicitly = false;
    vi.mocked(getAllTypes).mockReturnValue(["silent-agent"]);
    vi.mocked(getAgentConfig).mockImplementation(() => ({
      name: "silent-agent",
      description: "Agent with silent frontmatter",
      systemPrompt: "",
    }));
    codingAgentMock.SettingsManager.create.mockReturnValue({ getDefaultTools: () => undefined });
    const ctx = createMockCtx();
    await showDebugMenu(ctx);
    selectListCalls[0].onSelect!({ value: "agent-types", label: "Agent types" });
    // Implicit OFF passes noTools: "all" — the child genuinely starts tool-less.
    // "(none)" is the display's empty-set marker: the only discriminator.
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("(none)"), "info");
  });

  it("skips types where getAgentConfig returns undefined", async () => {
    vi.mocked(getAllTypes).mockReturnValue(["known", "unknown"]);
    vi.mocked(getAgentConfig).mockImplementation((name: string) => {
      if (name === "known") return { name, description: "Known agent", systemPrompt: "" };
      return undefined;
    });
    const ctx = createMockCtx();
    await showDebugMenu(ctx);
    selectListCalls[0].onSelect!({ value: "agent-types", label: "Agent types" });
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("known"), "info");
    expect(ctx.ui.notify).not.toHaveBeenCalledWith(expect.stringContaining("unknown"), "info");
  });
});

describe("showDebugMenu — agent briefing action (SelectList)", () => {
  let mockSendUserMessage: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    selectListCalls = [];
    settingsListWrapperCalls = [];
    vi.clearAllMocks();
    mockSendUserMessage = vi.fn();
    mockModules.mockPiInstance.sendUserMessage = mockSendUserMessage;
    codingAgentMock.SettingsManager.create.mockReturnValue({
      getDefaultTools: () => ["read", "bash", "edit", "write"],
    });
    vi.mocked(getAvailableTypes).mockReturnValue(["general-purpose", "Explore"]);
    vi.mocked(getAgentConfig).mockImplementation((name: string) => {
      if (name === "general-purpose")
        return {
          name,
          displayName: "General Purpose",
          description: "General-purpose agent",
          registeredTools: ["file_read", "file_write"],
          model: "claude-sonnet-4-20250514",
          maxTurns: 50,
          systemPrompt: "",
        };
      if (name === "Explore")
        return {
          name,
          description: "Explore agent",
          systemPrompt: "",
        };
      return undefined;
    });
  });

  it("sends briefing to LLM via sendUserMessage", async () => {
    const ctx = createMockCtx();
    await showDebugMenu(ctx);
    selectListCalls[0].onSelect!({ value: "agent-briefing", label: "Agent briefing" });
    expect(mockSendUserMessage).toHaveBeenCalledTimes(1);
  });

  it("includes agent type headings in the briefing", async () => {
    const ctx = createMockCtx();
    await showDebugMenu(ctx);
    selectListCalls[0].onSelect!({ value: "agent-briefing", label: "Agent briefing" });
    // The briefing message sent to the LLM is the observable outcome.
    expect(mockSendUserMessage).toHaveBeenCalledWith(expect.stringContaining("General Purpose"));
    expect(mockSendUserMessage).toHaveBeenCalledWith(expect.stringContaining("Explore"));
  });

  it("includes tool and model info when present", async () => {
    const ctx = createMockCtx();
    await showDebugMenu(ctx);
    selectListCalls[0].onSelect!({ value: "agent-briefing", label: "Agent briefing" });
    expect(mockSendUserMessage).toHaveBeenCalledWith(expect.stringContaining("**Tools:** file_read, file_write"));
    expect(mockSendUserMessage).toHaveBeenCalledWith(
      expect.stringContaining("**Default model:** claude-sonnet-4-20250514"),
    );
    expect(mockSendUserMessage).toHaveBeenCalledWith(expect.stringContaining("**Max turns:** 50"));
  });

  it("always includes a Tools line, with pi's default set when registeredTools is absent", async () => {
    const ctx = createMockCtx();
    await showDebugMenu(ctx);
    selectListCalls[0].onSelect!({ value: "agent-briefing", label: "Agent briefing" });
    expect(mockSendUserMessage).toHaveBeenCalledWith(expect.stringContaining("**Tools:** file_read, file_write"));
    // Explore has no explicit registeredTools: pi's defaultTools still renders.
    expect(mockSendUserMessage).toHaveBeenCalledWith(expect.stringContaining("**Tools:** read, bash, edit, write"));
  });

  it("shows '(none)' for an empty effective tool set in the briefing", async () => {
    codingAgentMock.SettingsManager.create.mockReturnValue({ getDefaultTools: () => [] });
    const ctx = createMockCtx();
    await showDebugMenu(ctx);
    selectListCalls[0].onSelect!({ value: "agent-briefing", label: "Agent briefing" });
    expect(mockSendUserMessage).toHaveBeenCalledWith(expect.stringContaining("**Tools:** (none)"));
  });

  it("notifies the user after sending the briefing", async () => {
    const ctx = createMockCtx();
    await showDebugMenu(ctx);
    selectListCalls[0].onSelect!({ value: "agent-briefing", label: "Agent briefing" });
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.any(String), "info");
  });
});

describe("showDebugMenu — restart last agents action (SelectList)", () => {
  beforeEach(() => {
    selectListCalls = [];
    settingsListWrapperCalls = [];
    vi.clearAllMocks();
  });

  it("notifies when no Agent tool calls exist in session history", async () => {
    const ctx = createMockCtx();
    // Mock sessionManager.getEntries to return empty
    ctx.sessionManager = { ...ctx.sessionManager, getEntries: vi.fn(() => []) };
    await showDebugMenu(ctx);
    await selectListCalls[0].onSelect!({ value: "restart-last-agents", label: "Restart last agents" });
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining("No recent Agent tool calls found"), "info");
  });
});
