/**
 * events-mocks.ts — shared module mocks for the events.ts test suites.
 *
 * installEventsMocks() registers the common mocks; each suite imports events.js after
 * calling it and passes only the behavior its tests control.
 */

import { vi } from "vite-plus/test";
import type { KeyId } from "@earendil-works/pi-tui";
import type { ConversationViewerOptions } from "../src/ui/conversation-viewer.js";
import type { AgentRecord } from "../src/types.js";

function piCodingAgentMock(agentDir = "/home/test/.pi/agent") {
  return { getAgentDir: () => agentDir };
}

interface PiTuiMockHooks {
  matchesKey?: (data: string, keyId: KeyId) => boolean;
  isKeyRelease?: (data: string) => boolean;
  keybindingMatches?: (data: string, id: string) => boolean;
}

function piTuiMock(hooks: PiTuiMockHooks = {}) {
  return {
    matchesKey: (data: string, keyId: KeyId) => hooks.matchesKey?.(data, keyId) ?? false,
    isKeyRelease: (data: string) => hooks.isKeyRelease?.(data) ?? false,
    truncateToWidth: (text: string, _width: number) => text,
    Editor: class Editor {},
    Container: class Container {},
    Markdown: class Markdown {},
    Spacer: class Spacer {},
    Text: class Text {},
    getKeybindings: () => ({ matches: (data: string, id: string) => hooks.keybindingMatches?.(data, id) ?? false }),
    visibleWidth: (text: string) => text.length,
  };
}

interface AgentTypesOverrides {
  getConfig?: (type: string) => unknown;
  setAgentScanDirs?: (...dirs: string[]) => void;
}

function agentTypesMock(overrides: AgentTypesOverrides = {}) {
  return {
    getConfig: overrides.getConfig ?? vi.fn(),
    registerAgents: vi.fn(),
    getAvailableTypes: vi.fn(() => []),
    setAgentScanDirs: overrides.setAgentScanDirs ?? vi.fn(),
    scanAndMerge: vi.fn().mockResolvedValue(new Map()),
  };
}

interface AgentManagerMockHooks {
  onStart?: (onStart: (record: AgentRecord) => void) => void;
  onSetOnComplete?: (cb: (record: AgentRecord) => void) => void;
  onSetOnRecordTouched?: (cb: (record: AgentRecord) => void) => void;
}

function agentManagerMock(hooks: AgentManagerMockHooks = {}) {
  return {
    AgentManager: class AgentManager {
      constructor(_onComplete?: unknown, _concurrency?: unknown, onStart?: (record: AgentRecord) => void) {
        if (onStart) hooks.onStart?.(onStart);
      }
      setOnComplete(cb: (record: AgentRecord) => void): void {
        hooks.onSetOnComplete?.(cb);
      }
      setOnRecordTouched(cb: (record: AgentRecord) => void): void {
        hooks.onSetOnRecordTouched?.(cb);
      }
      listAgents(): AgentRecord[] {
        return [];
      }
      getAgent(): undefined {
        return undefined;
      }
      setConcurrency(): void {}
      getTotalAgentCost(): number {
        return 0;
      }
      dispose(): Promise<void> {
        return Promise.resolve();
      }
    },
  };
}

function agentWidgetMock() {
  return {
    AgentWidget: class AgentWidget {
      dispose(): void {}
    },
  };
}

interface SpawnCoordinatorMockHooks {
  onAgentComplete?: (record: AgentRecord) => void;
}

function spawnCoordinatorMock(hooks: SpawnCoordinatorMockHooks = {}) {
  return {
    SpawnCoordinator: class SpawnCoordinator {
      constructor(..._args: unknown[]) {}
      onAgentComplete(record: AgentRecord): void {
        hooks.onAgentComplete?.(record);
      }
    },
  };
}

function toolExecutionMock() {
  return { toolCallListener: vi.fn() };
}

function registrationMock() {
  return { registerAgentTool: vi.fn() };
}

interface EventsShellState {
  manager: unknown;
  widget: unknown;
  store: unknown;
  coordinator?: unknown;
  pi?: unknown;
  sessionCtx?: unknown;
}

function eventsShellMock(state: EventsShellState) {
  return {
    getManager: () => state.manager,
    getWidget: () => state.widget,
    getStore: () => state.store,
    getCoordinator: () => state.coordinator ?? null,
    getPiInstance: () => state.pi ?? null,
    getSessionCtx: () => state.sessionCtx ?? {},
    setSessionCtx: (ctx: unknown) => {
      state.sessionCtx = ctx;
    },
    setManager: (manager: unknown) => {
      state.manager = manager;
    },
    setWidget: (widget: unknown) => {
      state.widget = widget;
    },
    setCoordinator: (coordinator: unknown) => {
      state.coordinator = coordinator;
    },
  };
}

interface EventsMockOptions {
  agentDir?: string;
  piTui?: PiTuiMockHooks;
  agentTypes?: AgentTypesOverrides;
  agentManager?: AgentManagerMockHooks;
  spawnCoordinator?: SpawnCoordinatorMockHooks;
  shell: EventsShellState;
  invalidateAgentRow?: (agentId: string) => void;
  onViewerOptions?: (options: ConversationViewerOptions) => void;
}

/** Register the module mocks every events.ts suite shares; import events.js after calling this. */
export function installEventsMocks(options: EventsMockOptions): void {
  vi.doMock("@earendil-works/pi-coding-agent", () => piCodingAgentMock(options.agentDir));
  vi.doMock("@earendil-works/pi-tui", () => piTuiMock(options.piTui));
  vi.doMock("../src/agents/agent-types.js", () => agentTypesMock(options.agentTypes));
  vi.doMock("../src/agents/agent-manager.js", () => agentManagerMock(options.agentManager));
  vi.doMock("../src/ui/agent-widget.js", () => agentWidgetMock());
  vi.doMock("../src/ui/renderer.js", () => ({
    invalidateAgentRow: (agentId: string) => options.invalidateAgentRow?.(agentId),
    cleanupInvalidations: vi.fn(),
  }));
  vi.doMock("../src/ui/conversation-viewer.js", () => ({
    ConversationViewer: class MockConversationViewer {
      constructor(...args: unknown[]) {
        if (options.onViewerOptions) options.onViewerOptions(args[5] as ConversationViewerOptions);
      }
      setModelDisplayStyle(): void {}
    },
  }));
  vi.doMock("../src/spawn/spawn-coordinator.js", () => spawnCoordinatorMock(options.spawnCoordinator));
  vi.doMock("../src/agents/tool-execution.js", () => toolExecutionMock());
  vi.doMock("../src/registration.js", () => registrationMock());
  vi.doMock("../src/shell.js", () => eventsShellMock(options.shell));
}
