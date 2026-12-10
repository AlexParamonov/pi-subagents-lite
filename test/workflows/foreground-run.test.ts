/**
 * foreground-run.test.ts — the Workflow tool, end to end, through the seam the main agent uses.
 *
 * Every test enters at a caller-visible seam - a registered tool (`Workflow`, `AgentStatus`,
 * `StopAgent`, `MessageAgent`), the `/agents` command's real menu components, or a session
 * listener - and the Workflow endpoint is the real HTTP protocol on a loopback socket (or
 * `fakeWorkflowFetch` where a test pushes frames itself or fake timers must own the clock).
 * Nothing from `src/` is imported or mocked, so a passing test means the definition on disk
 * reached the endpoint and the endpoint's answer reached the transcript. The protocol bodies and
 * SSE frames this suite replays are recorded from the workflow API (`recorded/`), apart from the
 * contract-derived declared-output payload `recorded/PROVENANCE.md` names; the in-runtime fetch/SSE
 * proof belongs to the wave's live tmux gate.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentToolResult, AgentToolUpdateCallback, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  createMockExtensionAPI,
  fakeCtx,
  loadExtension,
  poll,
  type MockExtensionAPI,
  type RegisteredTool,
} from "../fixtures.js";
import { asCommandContext, asUiCustom } from "../pi-boundaries.js";
import { defaultTheme, defaultUi } from "../mock-utils.js";
import {
  beforeEnd,
  clocked,
  clockedLoopback,
  configure,
  CHUNK_MULTILINE,
  CONTROL_FRAMES,
  createRequests,
  declaredOutputRead,
  deferred,
  DEFAULT_RESULT,
  endpoint,
  errorBody,
  fakeWorkflowFetch,
  FAILED_RUN,
  jsonResponse,
  readRequests,
  readState,
  RECORDED,
  recordedResponse,
  recordedRead,
  REMOTE_ID,
  REPLAY_DECLARED_STREAM,
  REPLAY_FAILED_STREAM,
  stateReply,
  stopAck,
  stopRequests,
  streamRequests,
  wire,
  runPath,
  RECONNECT,
  FAKED_URL,
  DEFAULT_STREAM,
  DISPATCH,
  crlf,
  lifecycle,
  progressFrame,
  TERMINAL,
  textFrame,
  THINKING_MULTILINE,
  workspace,
  write,
  workflow,
  type EndpointOptions,
  type TestEndpoint,
  type Workspace,
} from "./fixtures.js";
import { journalText, rendered, renderedRows, setWorkflowsEnabled, text } from "./session.js";
import { SCRATCH_CHECK_YAML, wireRefusals, wireRequest, wireResponse } from "./repository-workflow.js";

let ws: Workspace;
let api: MockExtensionAPI | undefined;
let ctx: ExtensionContext | undefined;
let endpoints: TestEndpoint[];

type WorkflowResult = AgentToolResult<Record<string, unknown>>;
type WorkflowUpdate = AgentToolUpdateCallback<Record<string, unknown>>;

interface ExecutableTool extends RegisteredTool {
  execute(
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: WorkflowUpdate | undefined,
    context: ExtensionContext,
  ): Promise<WorkflowResult>;
}

beforeEach(() => {
  ws = workspace();
  endpoints = [];
  vi.resetModules();
  vi.doMock("@earendil-works/pi-coding-agent", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@earendil-works/pi-coding-agent")>()),
    getAgentDir: () => ws.agentDir,
  }));
});

afterEach(async () => {
  const shutdown = api?.listeners.find((listener) => listener.event === "session_shutdown");
  if (shutdown && ctx) await shutdown.handler({ type: "session_shutdown", reason: "quit" }, ctx);
  for (const server of endpoints) await server.close();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  api = undefined;
  ctx = undefined;
  vi.restoreAllMocks();
  vi.doUnmock("@earendil-works/pi-coding-agent");
  rmSync(ws.root, { recursive: true, force: true });
});

async function start(trusted = true, warnings?: string[]): Promise<MockExtensionAPI> {
  setWorkflowsEnabled(ws.agentDir);
  api = createMockExtensionAPI();
  if (warnings) {
    vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => warnings.push(args.map(String).join(" ")));
  }
  ctx = fakeCtx({
    cwd: ws.project,
    isProjectTrusted: () => trusted,
    ...(warnings && {
      ui: {
        ...defaultUi,
        notify: (message, type) => {
          if (type === "warning") warnings.push(message);
        },
      },
    }),
  });
  await loadExtension(api.api);
  const startListener = api.listeners.find((listener) => listener.event === "session_start");
  expect(startListener, "the extension must handle session start").toBeDefined();
  await startListener!.handler({ type: "session_start", reason: "startup" }, ctx);
  return api;
}

function workflowTool(api: MockExtensionAPI) {
  return api.tools.filter((tool) => tool.name === "Workflow").at(-1);
}

function executable(api: MockExtensionAPI, name = "Workflow"): ExecutableTool {
  const tool = api.tools.filter((candidate) => candidate.name === name).at(-1) as ExecutableTool | undefined;
  expect(tool, `the ${name} tool must be registered`).toBeDefined();
  expect(tool?.execute, `the ${name} tool must be executable`).toBeTypeOf("function");
  return tool!;
}

async function server(options?: EndpointOptions): Promise<TestEndpoint> {
  const instance = await endpoint(options);
  endpoints.push(instance);
  return instance;
}

/** The recorded capture's scratch workspace, now derived from the repo and branch the caller supplies. */
const SCRATCH_BRANCH = "scratch";
const SCRATCH_WORKSPACE_PATH = "/srv/local-ci/workspace/scratch-checkout/scratch-5a9cb6b5";

const WORKSPACE_YAML = "requires_workspace: true\n";

function scratchRepoParams(): Record<string, unknown> {
  const repo = join(ws.root, "code", "scratch-checkout");
  mkdirSync(repo, { recursive: true });
  return { repo_path: repo, branch: SCRATCH_BRANCH };
}

function scratchCreateRequest(): Record<string, unknown> {
  const captured = wireRequest("create");
  return {
    ...captured,
    workspace: { mode: "path", path: SCRATCH_WORKSPACE_PATH, branch: SCRATCH_BRANCH },
    workflow_config: { ...captured.workflow_config, requires_workspace: true },
  };
}

/** Turn on the shared schema setting that makes workflow descriptions visible to the agent. */
function exposeWorkflowDescriptions(): void {
  const path = join(ws.agentDir, "subagents-lite.json");
  const stored = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>) : {};
  const agent =
    stored.agent && typeof stored.agent === "object" && !Array.isArray(stored.agent)
      ? (stored.agent as Record<string, unknown>)
      : {};
  writeFileSync(path, JSON.stringify({ ...stored, agent: { ...agent, exposeDescriptions: true } }));
}
/** The default workflow file on disk plus the config that sends a run to this endpoint. */
function install(remote: TestEndpoint, apiKey?: string): void {
  write(join(ws.agentDir, "workflows", "audit.yaml"), workflow());
  configure(ws, remote.url, apiKey);
}

function run(
  tool: ExecutableTool,
  params: Record<string, unknown> = { workflow: "audit", prompt: "Review changes" },
  signal?: AbortSignal,
  onUpdate?: WorkflowUpdate,
): Promise<WorkflowResult> {
  return tool.execute("workflow-call", params, signal, onUpdate, ctx!);
}

/** Advance the fake clock in steps: each step yields, so the loop's own stream and read promises settle between timers. */
async function pump(steps: number, msEach: number): Promise<void> {
  for (let index = 0; index < steps; index += 1) await vi.advanceTimersByTimeAsync(msEach);
}

async function outcome(tool: ExecutableTool, params?: Record<string, unknown>, signal?: AbortSignal) {
  try {
    const result = await run(tool, params, signal);
    return { text: text(result), isError: result.isError ?? false };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { text: error.message, isError: true };
  }
}

function createRequest(remote: TestEndpoint) {
  const [request] = createRequests(remote);
  expect(request, "the endpoint must receive the selected workflow").toBeDefined();
  return request!;
}

/** The run id AgentStatus prints — the handle the main agent passes to StopAgent. */
function listedRunId(status: WorkflowResult): string {
  const id = text(status).match(/\b[0-9a-f]{8}\b/)?.[0];
  expect(id, "AgentStatus must list the workflow run by id").toBeDefined();
  return id!;
}

/** Run the extension's session shutdown against the current context. */
async function shutdownSession(capture: MockExtensionAPI): Promise<void> {
  const shutdown = capture.listeners.find((listener) => listener.event === "session_shutdown");
  expect(shutdown, "the extension must handle session shutdown").toBeDefined();
  await shutdown!.handler({ type: "session_shutdown", reason: "quit" }, ctx);
  ctx = undefined;
}

/** Every line the extension writes to the console while the test runs. */
function captureConsole(): string[] {
  const lines: string[] = [];
  const record = (...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  };
  for (const level of ["log", "info", "debug", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation(record);
  }
  return lines;
}

/** A menu component as the tests drive it: real pi-tui components, rendered to text. */
interface MenuComponent {
  render(width: number): unknown;
  handleInput?(data: string): void;
}

/**
 * Open the `/agents` command's running-agents list through the real menu components.
 * `ui.custom` is captured, so navigation is real key input on real components:
 * Enter on the main menu opens Running agents (its first entry).
 */
async function openRunningAgents(capture: MockExtensionAPI): Promise<MenuComponent> {
  const command = capture.commands.find((entry) => entry.name === "agents");
  expect(command, "the extension must register the agents menu command").toBeDefined();
  const menus: MenuComponent[] = [];
  const menuCtx = fakeCtx({
    cwd: ws.project,
    ui: {
      ...defaultUi,
      custom: asUiCustom(
        async (factory: unknown) =>
          new Promise<undefined>((resolve) => {
            const build = factory as (
              tui: unknown,
              theme: unknown,
              kb: unknown,
              done: (value: undefined) => void,
            ) => unknown;
            menus.push(build({ terminal: { rows: 24 } }, defaultTheme, {}, resolve) as MenuComponent);
          }),
      ),
    },
  });
  const open = command!.handler("", asCommandContext(menuCtx));
  void open.catch(() => {});

  await poll(() => expect(menus, "the agents command must open its main menu").toHaveLength(1));
  menus[0].handleInput?.("\r");
  await poll(() => expect(menus, "the main menu's first entry must open the running-agents list").toHaveLength(2));
  // The shared menu's own title: proof the navigation landed on the run list, not on a
  // re-rendered main menu.
  expect(rendered(menus[1])).toContain("Running Agents");
  return menus[1];
}

function selectionDescription(api: MockExtensionAPI): string {
  const property = workflowTool(api)?.parameters.properties.workflow as { description?: string } | undefined;
  return property?.description ?? "";
}

/**
 * One run's two display trails: the card it shows (status, then final result) and the journal
 * snapshot the same updates publish for the details view. Parsing tests read the snapshot; the card
 * is checked separately for the absence of that live text.
 */
function liveViews(tool: ExecutableTool, args: Record<string, unknown>) {
  const views: string[] = [];
  const snapshots: string[] = [];
  const state: Record<string, unknown> = {};
  return {
    views,
    snapshots,
    paint(update: WorkflowResult): string {
      const view = resultView(tool, update, args, { state });
      views.push(view);
      snapshots.push(journalText(update));
      return view;
    },
  };
}

/** Any terminal control character: C0 except the layout's own newline and tab, plus DEL and C1. */
function hasTerminalControl(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if ((code < 0x20 && code !== 0x0a && code !== 0x09) || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

/** Wait for a rendered snapshot satisfying `seen`, and return it; fails by name if the run ends first. */
async function viewMatching(
  views: string[],
  seen: (view: string) => boolean,
  what: string,
  ended: Promise<unknown>,
): Promise<string> {
  if (!views.some(seen)) {
    try {
      await beforeEnd(
        poll(() => expect(views.some(seen), `no view matched: ${what}`).toBe(true)),
        ended,
        `a view where ${what}`,
      );
    } catch (error) {
      // The run can end in the same tick the view was recorded, and the recorded views are
      // history: only a view that never rendered is a failure.
      if (!views.some(seen)) throw error;
    }
  }
  return views.find(seen)!;
}

function resultView(
  tool: ExecutableTool,
  result: WorkflowResult,
  args: Record<string, unknown>,
  { invalidate = () => {}, state = {} }: { invalidate?: () => void; state?: Record<string, unknown> } = {},
): string {
  const options = { expanded: true, isPartial: true };
  const context = {
    args,
    toolCallId: "workflow-call",
    state,
    invalidate,
    cwd: ws.project,
    executionStarted: true,
    argsComplete: true,
    isPartial: true,
    expanded: true,
    showImages: false,
    isError: false,
  };
  return rendered(tool.renderResult?.(result, options, defaultTheme, context));
}

describe("foreground workflow execution", () => {
  it("returns the server's terminal answer for the selected definition", async () => {
    const remote = await server();
    install(remote, "example-key");
    const tool = executable(await start());

    const result = await run(tool, { workflow: "audit", prompt: "Review the repository" });

    expect(text(result)).toContain("The declared output");
    expect(text(result)).not.toContain("input_tokens");
    expect(text(result)).not.toContain("final_answer");
    const request = createRequest(remote);
    expect(request.authorization).toBe("Bearer example-key");
    expect(request.contentType).toMatch(/^application\/json(?:\s*;|$)/i);
    expect(JSON.parse(request.body)).toEqual({
      prompt: "Review the repository",
      workflow_config: {
        name: "audit",
        description: "Inspect a repository",
        nodes: [{ id: "analysis", params: { task_description: "{{task_description}}" } }],
        edges: [],
        entry_node: "analysis",
      },
    });
    expect(
      request.body,
      "nothing else supplies a directory: the session's own cwd never reaches the wire",
    ).not.toContain(ws.project);
  });

  it("targets the selected endpoint with the workspace the call named", async () => {
    const fallback = await server();
    const selected = await server();
    write(
      join(ws.agentDir, "workflows", "audit.yaml"),
      `${workflow()}${WORKSPACE_YAML}endpoint: release\nprompt_vars:\n  branch: stable\n`,
    );
    write(
      join(ws.agentDir, "subagents-lite.json"),
      JSON.stringify({
        workflows: {
          endpoints: { local: { url: fallback.url }, release: { url: selected.url, apiKey: "release-key" } },
          defaultEndpoint: "local",
        },
      }),
    );
    const tool = executable(await start());

    const repo = join(ws.root, "code", "checkout");
    mkdirSync(repo, { recursive: true });
    const result = await run(tool, {
      workflow: "audit",
      prompt: "Review release",
      repo_path: repo,
      branch: "review",
    });

    expect(text(result)).toContain("The declared output");
    const request = createRequest(selected);
    expect(request.authorization).toBe("Bearer release-key");
    expect(fallback.requests).toEqual([]);
    expect(JSON.parse(request.body)).toEqual({
      prompt: "Review release",
      workspace: {
        mode: "path",
        path: "/srv/local-ci/workspace/checkout/review-c97ace4c",
        branch: "review",
      },
      workflow_config: {
        name: "audit",
        description: "Inspect a repository",
        nodes: [{ id: "analysis", params: { task_description: "{{task_description}}" } }],
        edges: [],
        entry_node: "analysis",
        prompt_vars: { branch: "stable" },
        requires_workspace: true,
      },
    });
  });

  it("runs against the built-in local endpoint when no endpoint is configured", async () => {
    // The fetch fake stands in for the socket: asserting the built-in default must never
    // reach a real workflow API listening on localhost:4001.
    const remote = fakeWorkflowFetch({
      stream: (push, close) => {
        push(DEFAULT_STREAM);
        close();
      },
      read: () => jsonResponse(200, readState({ result: DEFAULT_RESULT })),
    });
    write(join(ws.agentDir, "workflows", "audit.yaml"), workflow());
    vi.stubGlobal("fetch", remote.fetch);
    const tool = executable(await start());

    const result = await run(tool);

    expect(text(result)).toContain("The declared output");
    const create = remote.requests().find((request) => request.method === "POST");
    expect(create?.url).toBe("http://localhost:4001/api/workflows");
    expect(create?.authorization).toBeUndefined();
  });

  it("returns a no-output note for an empty completed result slot", async () => {
    // A completed node's own result is on the wire; it is not the run's output, and GET's
    // result slot is empty.
    const remote = await server({ result: null, streams: [DEFAULT_STREAM + lifecycle("node_complete", "other")] });
    install(remote);
    const tool = executable(await start());

    const result = await run(tool);

    expect(text(result)).toMatch(/no.*output/i);
    expect(text(result)).not.toContain(RECORDED.chunkText);
    expect(text(result)).not.toContain(RECORDED.nodeResult);
  });

  // The shape the server's own acceptance test pins for a `local` output node: the handler's inner
  // value, stored as the run's output, with no declared answer in it.
  it("publishes an undeclared output as that fact, and none of its data", async () => {
    const remote = await server({ result: { headline: "a long build narrative", chars: 22 } });
    install(remote);
    const tool = executable(await start());

    const result = await run(tool);

    expect(text(result)).toBe("The workflow run stored its output on the endpoint without declaring an answer.");
  });

  for (const reason of ["max_iterations"] as const) {
    it(`keeps ${String(reason)} termination provenance without leaking reasoning or usage`, async () => {
      const remote = await server({
        result: {
          text: "Visible answer",
          termination_reason: reason,
          thinking: "private reasoning",
          usage: { input_tokens: 341 },
        },
      });
      install(remote);
      const tool = executable(await start());

      const result = await run(tool);

      expect(text(result)).toContain("Visible answer");
      expect(text(result)).toContain(String(reason));
      expect(text(result)).not.toContain("private reasoning");
      expect(text(result)).not.toContain("input_tokens");
    });
  }

  // The endpoint reported no reason - either by omitting the key or by the `nil` a strategy with no
  // reason field answers - so the answer is everything the reader gets: the line this used to print
  // described a field the run never reported. Whatever else the value holds stays on the endpoint.
  it.for([{ reason: undefined }, { reason: null }])(
    "adds no provenance the endpoint did not report ($reason)",
    async ({ reason }) => {
      const value = { text: "Partial answer", termination_reason: reason, usage: { input_tokens: 2 } };
      const remote = await server({ result: value });
      install(remote);
      const tool = executable(await start());

      const result = await run(tool);

      expect(text(result)).toBe("Partial answer");
    },
  );

  // Whatever shape the producer's stored output has, an output with no declared `text` publishes that
  // fact and none of its data.
  for (const [label, value] of [
    ["map", { nested: null, values: [1, false] }],
    ["array", [{ text: "first" }, null] as unknown[]],
    ["number", 0],
    ["boolean", false],
  ] as const) {
    it(`publishes an undeclared ${label} output as that fact and quotes none of it`, async () => {
      const remote = await server({ result: value });
      install(remote);
      const tool = executable(await start());

      const result = await run(tool);

      expect(text(result)).toBe("The workflow run stored its output on the endpoint without declaring an answer.");
    });
  }

  it("rejects the retired completion marker and identifies the endpoint", async () => {
    const remote = await server({ result: { status: "completed" } });
    install(remote);
    const tool = executable(await start());

    const result = await outcome(tool);

    expect(result.isError).toBe(true);
    expect(result.text).toContain(remote.url);
    expect(result.text).toMatch(/result|output/i);
  });

  for (const status of ["failed", "interrupted"] as const) {
    it(`reports a remote ${status} with its reason and keeps it on the settled record`, async () => {
      const remote = await server({ states: [readState({ status, error: "Runner lost its lease" })] });
      install(remote);
      const capture = await start();
      const tool = executable(capture);
      const args = { workflow: "audit", prompt: "Review changes" };

      const result = await run(tool, args);
      const settled = resultView(tool, result, args);
      const listed = await run(executable(capture, "AgentStatus"), {});

      expect(result.isError).toBe(true);
      expect(text(result)).toContain("Runner lost its lease");
      // Once the record has settled it is the row's outcome source, and only record.error carries
      // this line: the repaint of a failed or interrupted run reads the record, not the call.
      expect(settled).toContain("Runner lost its lease");
      // US-18: a run the endpoint interrupted is an error record, never a stopped or completed one.
      expect(text(listed)).toContain("audit");
      expect(text(listed)).toMatch(/\berror\b/i);
      expect(text(listed)).not.toMatch(/stopped|completed|running/i);
      if (status === "interrupted") expect(text(result)).toMatch(/interrupt/i);
    });
  }

  it("renders one status line per node lifecycle event", async () => {
    const frames =
      lifecycle("node_dispatched", "analysis") +
      lifecycle("node_complete", "analysis") +
      lifecycle("node_dispatched", "report") +
      lifecycle("node_failed", "report") +
      lifecycle("node_dispatched", "review");
    const remote = await server({ streams: [frames], holdStream: true });
    install(remote);
    const tool = executable(await start());
    const args = { workflow: "audit", prompt: "Review changes" };
    const { snapshots, paint } = liveViews(tool, args);

    const pending = run(tool, args, undefined, paint);

    // No text or activity frame is in this stream: every node name in the snapshot came from a
    // lifecycle event, and each node carries its own state.
    const live = await viewMatching(
      snapshots,
      (view) => ["analysis", "report", "review"].every((node) => view.includes(node)),
      "each of the three nodes has a status line",
      pending,
    );
    const lineFor = (node: string): string => {
      const line = live.split("\n").find((entry) => entry.includes(node));
      expect(line, `the journal snapshot must show a status line for the ${node} node`).toBeDefined();
      return line!;
    };
    expect(lineFor("analysis")).toMatch(/complete|finish|done|✓/i);
    expect(lineFor("report")).toMatch(/fail|error|✗/i);
    // Still in flight: the state belongs to the node, so it is not drawn as settled.
    expect(lineFor("review")).toMatch(/dispatch|start|running|pending|active|in progress|…/i);
    expect(lineFor("review")).not.toMatch(/complete|finish|done|fail|error|✓|✗/i);

    remote.releaseStream();
    expect(text(await pending)).toContain("The declared output");
  });

  it("accumulates streamed chunks and replaces them with the node's full turn", async () => {
    const tail = "and reporting three findings.";
    const fullTurn = `Reading the changed files ${tail}`;
    let push: (frame: string) => void = () => {
      throw new Error("workflow stream did not open");
    };
    const remote = fakeWorkflowFetch({
      stream: (send) => {
        push = send;
        send(DISPATCH + textFrame("Reading the "));
      },
      read: () => jsonResponse(200, readState({ result: DEFAULT_RESULT })),
    });
    write(join(ws.agentDir, "workflows", "audit.yaml"), workflow());
    configure(ws, FAKED_URL);
    vi.stubGlobal("fetch", remote.fetch);
    const tool = executable(await start());
    const args = { workflow: "audit", prompt: "Review changes" };
    const { snapshots, paint } = liveViews(tool, args);

    const pending = run(tool, args, undefined, paint);
    try {
      await viewMatching(
        snapshots,
        (view) => view.includes("Reading the"),
        "the first chunk is in the snapshot",
        pending,
      );
      push(textFrame("changed files "));
      // A later chunk is not lost: the view grows instead of restarting.
      const accumulated = await viewMatching(
        snapshots,
        (view) => /Reading\s+the\s+changed\s+files/.test(view),
        "both chunks are in the snapshot in order",
        pending,
      );
      expect(accumulated).not.toContain(tail);

      push(progressFrame("full-turn", fullTurn));
      // The full turn arrives whole, and replaces the streamed text rather than doubling it.
      await viewMatching(snapshots, (view) => view.includes(tail), "the full turn's text is in the snapshot", pending);
      for (const snapshot of snapshots) {
        expect(snapshot.split("changed").length - 1).toBeLessThanOrEqual(1);
      }

      push(TERMINAL);
      expect(text(await pending)).toContain("The declared output");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("shows every turn a node streams before it answers", async () => {
    const streamedChunk = "Reading the diff first";
    const closedTurn = "Reading the changed files, then three findings.";
    const nextTurn = "Writing the report.";
    let push: (frame: string) => void = () => {
      throw new Error("workflow stream did not open");
    };
    const remote = fakeWorkflowFetch({
      stream: (send) => {
        push = send;
        send(DISPATCH + textFrame(streamedChunk));
      },
      read: () => jsonResponse(200, readState({ result: DEFAULT_RESULT })),
    });
    write(join(ws.agentDir, "workflows", "audit.yaml"), workflow());
    configure(ws, FAKED_URL);
    vi.stubGlobal("fetch", remote.fetch);
    const tool = executable(await start());
    const args = { workflow: "audit", prompt: "Review changes" };
    const { snapshots, paint } = liveViews(tool, args);

    const pending = run(tool, args, undefined, paint);
    try {
      const streamed = await viewMatching(
        snapshots,
        (view) => view.includes(streamedChunk),
        "the streamed chunk is in the snapshot",
        pending,
      );
      expect(streamed).not.toContain(closedTurn);

      // The producer closes a tool-invoking turn with its full text, then the run goes on: the text
      // it replaces is that turn's chunks, not the whole node's.
      push(progressFrame("assistant-turn", closedTurn) + progressFrame("tool-call"));
      const closed = await viewMatching(
        snapshots,
        (view) => view.includes(closedTurn) && view.includes(RECORDED.toolName),
        "the closed turn and its tool call are in the snapshot",
        pending,
      );
      expect(closed).not.toContain(streamedChunk);
      expect(closed).not.toContain(nextTurn);

      push(progressFrame("text-delta", nextTurn));
      const later = await viewMatching(
        snapshots,
        (view) => view.includes(nextTurn),
        "the turn after the tool is in the snapshot",
        pending,
      );
      // Neither turn is replaced by the next one, and none of them shows twice in one view.
      expect(later).toContain(closedTurn);
      for (const snapshot of snapshots) {
        expect(snapshot.split(nextTurn).length - 1).toBeLessThanOrEqual(1);
        expect(snapshot.split(closedTurn).length - 1).toBeLessThanOrEqual(1);
      }

      push(TERMINAL);
      expect(text(await pending)).toContain("The declared output");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("shows both turns when a buffered run delivers the same text twice", async () => {
    // The same producer sequence with no chunks at all, rendered by the real call renderer: the two
    // delivered turns are two rows, whatever their wording.
    const turn = "Checking the parser";
    let push: (frame: string) => void = () => {
      throw new Error("workflow stream did not open");
    };
    const remote = fakeWorkflowFetch({
      stream: (send) => {
        push = send;
        send(
          DISPATCH +
            progressFrame("spend") +
            progressFrame("assistant-turn", turn) +
            progressFrame("tool-call") +
            progressFrame("tool-result") +
            progressFrame("spend") +
            progressFrame("assistant-turn", turn),
        );
      },
      read: () => jsonResponse(200, readState({ result: DEFAULT_RESULT })),
    });
    write(join(ws.agentDir, "workflows", "audit.yaml"), workflow());
    configure(ws, FAKED_URL);
    vi.stubGlobal("fetch", remote.fetch);
    const tool = executable(await start());
    const args = { workflow: "audit", prompt: "Review changes" };
    const { snapshots, paint } = liveViews(tool, args);
    const rows = (view: string): number => view.split(turn).length - 1;

    const pending = run(tool, args, undefined, paint);
    try {
      const both = await viewMatching(
        snapshots,
        (view) => rows(view) === 2,
        "both delivered turns are in the snapshot",
        pending,
      );
      expect(both).toContain(RECORDED.toolName);
      for (const snapshot of snapshots) {
        expect(rows(snapshot), "a delivered turn never doubles into extra rows on its own").toBeLessThanOrEqual(2);
      }

      push(TERMINAL);
      expect(text(await pending)).toContain("The declared output");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reconstructs events whose data spans multiple lines", async () => {
    // The endpoint frames raw text one `data:` line per payload line, so a payload carrying a
    // newline arrives split. Rejoining it wrongly loses the tail, fuses the lines, or drops the
    // event whose JSON no longer parses.
    const frames =
      DISPATCH +
      CHUNK_MULTILINE +
      THINKING_MULTILINE +
      // An intermediary may split a JSON payload across `data:` lines: joined with a newline the
      // payload is still valid JSON, so the event must survive and keep its tool line.
      'event: node_progress\ndata: {"node_id":"analysis","step":"tool_call",\ndata:  "detail":{"tool":"read","args":{"path":"src/index.ts"}}}\n\n' +
      TERMINAL;
    const remote = await server({ streams: [frames] });
    install(remote);
    const tool = executable(await start());
    const args = { workflow: "audit", prompt: "Review changes" };
    const { snapshots, paint } = liveViews(tool, args);

    const result = await run(tool, args, undefined, paint);

    expect(text(result)).toContain(RECORDED.answer);
    const all = snapshots.join("\n");
    // Named event split across lines: the rejoined payload parsed, so its tool line is in the snapshot.
    expect(all).toContain("read");
    // Unnamed chunk: both captured lines, in order, with no framing text or empty field leaking in.
    expect(all).toContain(RECORDED.chunkText);
    expect(all).toContain(RECORDED.chunkTail);
    expect(all).not.toContain("data:");
    expect(all).not.toContain(RECORDED.thinkingText);
    expect(all).not.toContain("undefined");
  });

  it("reads CRLF-framed events split across chunk boundaries", async () => {
    // CRLF is an intermediary's framing, not this server's: the producer normalizes CR and CRLF
    // to LF before writing a chunk.
    const chunk = crlf(textFrame("Progress on the run"));
    // The CR ends one chunk and the LF starts the next: a parser that treats a lone CR as a line
    // boundary sees a phantom blank line and loses the frame's terminator.
    const cut = chunk.lastIndexOf("\r");
    let push: (frame: string) => void = () => {
      throw new Error("workflow stream did not open");
    };
    const remote = fakeWorkflowFetch({
      stream: (send) => {
        push = send;
        send(crlf(DISPATCH));
      },
      read: () => jsonResponse(200, readState({ result: DEFAULT_RESULT })),
    });
    write(join(ws.agentDir, "workflows", "audit.yaml"), workflow());
    configure(ws, FAKED_URL);
    vi.stubGlobal("fetch", remote.fetch);
    const tool = executable(await start());
    const args = { workflow: "audit", prompt: "Review changes" };
    const { snapshots, paint } = liveViews(tool, args);

    const pending = run(tool, args, undefined, paint);
    try {
      // A CRLF-framed named event parsed: the node's status line is in the snapshot.
      await viewMatching(snapshots, (view) => view.includes("analysis"), "the CRLF-framed dispatch rendered", pending);
      push(chunk.slice(0, cut));
      push(chunk.slice(cut) + crlf(TERMINAL));

      const live = await viewMatching(
        snapshots,
        (view) => view.includes("Progress on the run"),
        "the CRLF-framed text chunk rendered",
        pending,
      );
      expect(live).not.toContain("\r");
      expect(text(await pending)).toContain("The declared output");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps the journal snapshot across a nonterminal disconnect", async () => {
    const remote = await server({
      streams: [
        DISPATCH + textFrame("old-only text") + progressFrame("tool-call"),
        DISPATCH + textFrame("new-only text") + TERMINAL,
      ],
      states: [
        readState({ status: "running" }),
        readState({
          result: { text: "Final answer", termination_reason: "final_answer", usage: {} },
          // A journal entry this connection never delivered: GET's events array is not a second source.
          events: [{ event: "node_retry", data: { node_id: "never-seen" } }],
        }),
      ],
    });
    install(remote);
    const tool = executable(await start());
    // The pause the client owes before reopening a stream a read says is live is its own clock's
    // business; the endpoint answers on a real socket, so the test steps that clock.
    clockedLoopback();
    expect(tool.renderResult, "Workflow must render its live result").toBeTypeOf("function");
    const args = { workflow: "audit", prompt: "Review changes" };
    const { snapshots, paint } = liveViews(tool, args);

    const result = await clocked(run(tool, args, undefined, paint), "the run whose stream reconnected");

    expect(text(result)).toContain("Final answer");
    expect(snapshots.some((view) => view.includes("old-only text"))).toBe(true);
    expect(snapshots.at(-1), "the view carried the first connection's progress into the second").toContain(
      "new-only text",
    );
    expect(snapshots.at(-1)).toContain("old-only text");
    expect(snapshots.join("\n")).not.toContain("never-seen");
    const streams = streamRequests(remote);
    expect(streams).toHaveLength(2);
    expect(streams.map((request) => request.lastEventId)).toEqual([undefined, undefined]);
  });

  it("reports the workflow lifecycle through AgentStatus", async () => {
    const remote = await server({ holdStream: true });
    install(remote);
    const capture = await start();
    const tool = executable(capture);
    const pending = run(tool);
    await beforeEnd(remote.streamOpened, pending, "the stream opened");

    const running = await run(executable(capture, "AgentStatus"), {});
    remote.releaseStream();
    await pending;
    const completed = await run(executable(capture, "AgentStatus"), {});

    expect(text(running)).toMatch(/workflow/i);
    expect(text(running)).toContain("audit");
    expect(text(running)).toMatch(/running/i);
    expect(text(completed)).toContain("audit");
    expect(text(completed)).toMatch(/completed/i);
  });

  it("keeps the provenance beside an answer the producer left empty", async () => {
    const remote = await server({
      states: [readState({ result: { text: "", usage: { input_tokens: 5 }, termination_reason: "terminal_tool" } })],
    });
    install(remote);

    const result = await run(executable(await start()));

    expect(text(result)).toContain("empty answer");
    expect(text(result)).toContain("Termination reason: terminal_tool");
  });

  it("uses GET rather than a repeated terminal frame as the result", async () => {
    const remote = await server({
      streams: [TERMINAL, TERMINAL],
      states: [
        readState({ status: "running" }),
        readState({ result: { text: "Authoritative answer", termination_reason: "final_answer", usage: {} } }),
      ],
    });
    install(remote);
    const capture = await start();
    const tool = executable(capture);
    clockedLoopback();

    const result = await clocked(run(tool), "the answer the second connection's read carried");
    const status = await run(executable(capture, "AgentStatus"), {});

    expect(text(result).split("Authoritative answer")).toHaveLength(2);
    expect(text(status).split("audit")).toHaveLength(2);
    expect(streamRequests(remote)).toHaveLength(2);
    expect(readRequests(remote)).toHaveLength(2);
  });

  it("shows one status line per node however often the journal is replayed", async () => {
    // The next connection replays the durable frames and carries what the run did after the first
    // one ended. The raw chunk is ephemeral, so it belongs only to the first connection.
    const dispatch = lifecycle("node_dispatched", "analysis");
    // The captured terminal frame also carries id 3; give this new completion its own journal id so
    // the replay rule can tell it apart from the terminal the first connection already showed.
    const completion = lifecycle("node_complete", "analysis").replace("id: 3\n", "id: 6\n");
    const remote = await server({
      streams: [`${dispatch}${textFrame("Visible progress")}${TERMINAL}`, `${dispatch}${completion}${TERMINAL}`],
      states: [readState({ status: "running" }), readState({ result: DEFAULT_RESULT })],
    });
    install(remote);
    const tool = executable(await start());
    clockedLoopback();
    const args = { workflow: "audit", prompt: "Review changes" };
    const { snapshots, paint } = liveViews(tool, args);

    const result = await clocked(run(tool, args, undefined, paint), "the run that replayed its journal");
    paint(result);

    expect(streamRequests(remote)).toHaveLength(2);
    expect(readRequests(remote)).toHaveLength(2);
    // Every row names the node it came from, so what the replay cannot duplicate is the node's one
    // status line.
    const statusRows = (view: string): string[] =>
      view.split("\n").filter((row) => /analysis (dispatched|retrying|completed|failed)$/.test(row));
    for (const view of snapshots) {
      expect(statusRows(view), "the view shows one status line for the node").toHaveLength(1);
      expect(view.split("Visible progress").length - 1, "the view shows the node's text once").toBe(1);
    }
    expect(statusRows(snapshots[0]!)).toEqual(["analysis dispatched"]);
    expect(snapshots.at(-1)!.split("\n")).toEqual(["\u2713 analysis completed", "  Visible progress"]);
    // The node already streamed its text on the first connection, so its completion result adds no
    // second row; what it carried still never reaches the text this call returns.
    expect(text(result)).not.toContain(RECORDED.nodeResult);
    expect(text(result)).toContain("The declared output");
  });
});

describe("workflow run answered by recorded endpoint bytes", () => {
  // The answers these runs get come out of `recorded/` verbatim - no `result:` or `createAnswer:`
  // construction - so a pass means the client read the bytes as the workflow API answers them. A
  // member that builds its own state, or serves the fetch fake instead of the socket, says so in its
  // own comment. `recorded/PROVENANCE.md` names which of the files are contract-derived rather than
  // captured. A recorded body keeps the run id it was taken under, which need not be the id the
  // endpoint handed this run: the client keys on its own create response and reads a body for
  // `status`/`result`/`error` only (ADR-0013), so the mismatch must never be noticed.

  it("returns the declared output the ratified contract puts in GET's result slot", async () => {
    // `declaredOutputRead()` is contract-derived, not captured: no server delivers this body yet, so
    // this pins what the client makes of the shape, never that a server produced it.
    const remote = await server({
      streams: [REPLAY_DECLARED_STREAM],
      reads: [declaredOutputRead()],
    });
    install(remote);
    const tool = executable(await start());

    const result = await run(tool);

    expect(text(result)).toContain(RECORDED.answer);
    // The declared output carries usage and private reasoning: neither belongs in the answer.
    expect(text(result)).not.toContain("input_tokens");
    expect(text(result)).not.toContain("output_tokens");
    expect(text(result)).not.toContain("private chain of thought");
  });

  it("reports a captured failed run across every line of its reason", async () => {
    // The captured terminal frame names the reason `reason`, not `error`, and the GET reason
    // spans two lines.
    const remote = await server({
      streams: [REPLAY_FAILED_STREAM],
      reads: [recordedResponse("read-failed")],
      run: FAILED_RUN,
    });
    install(remote);
    const tool = executable(await start());

    const result = await outcome(tool);

    expect(result.isError).toBe(true);
    expect(result.text).toContain(RECORDED.failureLine);
    expect(result.text).toContain(RECORDED.failureTail);
  });

  it("keeps the configured key out of the reason a failed run answers with", async () => {
    // US-35: the failure reason is GET's own text, so it reaches the call, the record and the log
    // with the endpoint's credential removed.
    const key = "example-private-key";
    const logs = captureConsole();
    const remote = await server({
      streams: [CONTROL_FRAMES],
      states: [readState({ status: "failed", error: `analysis died holding ${key}` })],
    });
    install(remote, key);
    const tool = executable(await start());

    const result = await outcome(tool);

    expect(result.isError).toBe(true);
    expect(result.text).toContain("analysis died holding [redacted]");
    expect(result.text).not.toContain(key);
    expect(logs.join("\n")).not.toContain(key);
    expect(createRequest(remote).authorization).toBe(`Bearer ${key}`);
  });

  it("reports the captured journal-less known run as interrupted, never as missing", async () => {
    // The no-404 startup window: a known task whose journal has not been written answers 200 with
    // `interrupted` and an empty `events` array.
    const remote = await server({
      streams: [CONTROL_FRAMES],
      reads: [recordedResponse("read-known-no-log")],
    });
    install(remote);
    const tool = executable(await start());

    const result = await outcome(tool);

    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/interrupt/i);
    expect(result.text).not.toMatch(/not found|unknown workflow/i);
  });

  it("keeps a captured running answer from settling the run", async () => {
    // `running` is not a terminal state, so the captured close plus the captured running answer
    // must reopen the stream and keep watching rather than returning a result or a label.
    write(join(ws.agentDir, "workflows", "audit.yaml"), workflow());
    configure(ws, FAKED_URL);
    const capture = await start();
    const tool = executable(capture);
    const firstRead = deferred<void>();
    const remote = fakeWorkflowFetch({
      stream: (push, close) => {
        push(RECONNECT);
        close();
      },
      read: () => {
        firstRead.resolve();
        return recordedRead("read-running");
      },
    });
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    vi.stubGlobal("fetch", remote.fetch);
    try {
      let settled = false;
      const pending = outcome(tool).then((finished) => {
        settled = true;
        return finished;
      });
      await beforeEnd(firstRead.promise, pending, "the first state read");
      await vi.advanceTimersByTimeAsync(0);
      const opened = remote.requests().filter((request) => request.url.endsWith("/stream")).length;
      await pump(9, 10_000);
      const status = await run(executable(capture, "AgentStatus"), {});

      expect(settled, "a captured running answer must not settle the run").toBe(false);
      expect(remote.reads()).toBeGreaterThanOrEqual(1);
      expect(remote.requests().filter((request) => request.url.endsWith("/stream")).length).toBeGreaterThan(opened);
      expect(text(status)).toContain("audit");
      expect(text(status)).toMatch(/running/i);
      expect(text(status)).not.toMatch(/completed|failed|stopped/i);

      await shutdownSession(capture);
      expect((await pending).text).toMatch(/shutdown|session/i);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  for (const name of ["create-missing-prompt", "create-prompt-too-long", "create-config-not-object"]) {
    it(`surfaces the captured ${name.replace("create-", "")} rejection as the server states it`, async () => {
      const remote = await server({ createAnswer: recordedResponse(name) });
      install(remote);
      const tool = executable(await start());

      const result = await outcome(tool);

      const stated = JSON.parse(recordedResponse(name).body) as { error: string };
      expect(result.isError).toBe(true);
      expect(result.text).toContain(stated.error);
      expect(result.text).toContain(remote.url);
    });
  }

  it("keeps a run whose state read is refused running, and gives the caller no endpoint reason", async () => {
    // A refused read carries no run status, so it hands the call back as unknown (US-19) instead of
    // settling the run: StopAgent still reaches the endpoint afterwards.
    const key = "example-private-key";
    const logs = captureConsole();
    const firstRead = deferred<void>();
    const remote = fakeWorkflowFetch({
      stream: (_push, close) => close(),
      read: () => {
        firstRead.resolve();
        return recordedRead("read-unauthorized");
      },
    });
    write(join(ws.agentDir, "workflows", "audit.yaml"), workflow());
    configure(ws, FAKED_URL, key);
    const capture = await start();
    const tool = executable(capture);
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    vi.stubGlobal("fetch", remote.fetch);
    try {
      const pending = outcome(tool);
      await beforeEnd(firstRead.promise, pending, "the first state read");
      await pump(16, 20_000);
      const result = await pending;

      expect(result.isError).toBe(false);
      expect(result.text).toMatch(/state is unknown after 5 observations/i);
      expect(result.text, "what failed is a read, not the run: its reason is not the caller's to see").not.toContain(
        "Unauthorized",
      );
      expect(result.text).not.toContain(key);
      expect(logs.join("\n")).not.toContain(key);
      expect(remote.requests()[0]!.authorization).toBe(`Bearer ${key}`);

      const status = await run(executable(capture, "AgentStatus"), {});
      expect(text(status)).toContain("audit");
      expect(text(status)).toMatch(/running/i);
      // The live note says out loud that nothing was stopped; only the row's status slot may not claim one.
      expect(text(status)).not.toMatch(/\)\s+(stopped|error|completed|failed)\b/);

      const stopped = await outcome(executable(capture, "StopAgent"), { agent_id: listedRunId(status) });
      expect(stopped.isError).toBe(false);
      expect(remote.requests().filter((request) => request.url.endsWith("/stop"))).toHaveLength(1);
    } finally {
      await shutdownSession(capture);
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});

describe("workflow selection", () => {
  it("registers the Workflow tool with its public parameters", async () => {
    write(join(ws.agentDir, "workflows", "audit.yaml"), workflow());
    const api = await start();

    expect(workflowTool(api)).toMatchObject({
      name: "Workflow",
      parameters: {
        properties: {
          workflow: expect.objectContaining({ type: "string" }),
          prompt: expect.objectContaining({ type: "string" }),
          repo_path: expect.objectContaining({ type: "string" }),
          branch: expect.objectContaining({ type: "string" }),
          run_in_background: expect.objectContaining({ type: "boolean" }),
        },
      },
    });
    expect(workflowTool(api)?.description).toMatch(/workflow/i);
    expect(workflowTool(api)?.parameters.required?.slice().sort()).toEqual(["prompt", "workflow"]);
    expect(Object.keys(workflowTool(api)!.parameters.properties).sort()).toEqual([
      "branch",
      "prompt",
      "repo_path",
      "run_in_background",
      "workflow",
    ]);
  });

  it("lists each discovered workflow for selection", async () => {
    write(join(ws.agentDir, "workflows", "audit.yaml"), workflow("audit", "Inspect repository changes"));
    write(join(ws.project, ".agents", "workflows", "release.yml"), workflow("release-review", "Review a release"));
    write(join(ws.project, ".agents", "workflows", "security.yaml"), workflow("security-review", "Examine security"));
    exposeWorkflowDescriptions();
    const description = selectionDescription(await start());

    for (const needle of [
      "audit",
      "Inspect repository changes",
      "release-review",
      "Review a release",
      "security-review",
      "Examine security",
    ]) {
      expect(description).toContain(needle);
    }
  });

  it("uses the project description when definitions share a name in the global and project folders", async () => {
    write(join(ws.agentDir, "workflows", "audit.yaml"), workflow("audit", "Global audit"));
    write(join(ws.project, ".agents", "workflows", "audit.yaml"), workflow("audit", "Project audit"));
    exposeWorkflowDescriptions();
    const description = selectionDescription(await start());

    expect(description).toContain("Project audit");
    expect(description).not.toContain("Global audit");
  });

  it("prefers the shared definition over the global one", async () => {
    write(join(ws.agentDir, "workflows", "audit.yaml"), workflow("audit", "Global audit"));
    write(join(ws.project, ".agents", "workflows", "audit.yml"), workflow("audit", "Shared audit"));
    exposeWorkflowDescriptions();
    const description = selectionDescription(await start());

    expect(description).toContain("Shared audit");
    expect(description).not.toContain("Global audit");
  });

  it("sends only the winning file when definitions collide by name", async () => {
    const remote = await server();
    configure(ws, remote.url);
    write(
      join(ws.agentDir, "workflows", "audit.yaml"),
      `${workflow("audit", "Global audit", "global-node")}owner: global\n`,
    );
    write(
      join(ws.project, ".agents", "workflows", "audit.yml"),
      `${workflow("audit", "Shared audit", "shared-node")}owner: shared\n`,
    );
    const tool = executable(await start());

    await run(tool, { workflow: "audit", prompt: "Review changes" });

    // US-2 replaces the whole file: the losing definition contributes no node, no entry point,
    // and not even a key the winner omits.
    expect(JSON.parse(createRequest(remote).body).workflow_config).toEqual({
      name: "audit",
      description: "Shared audit",
      nodes: [{ id: "shared-node", params: { task_description: "{{task_description}}" } }],
      edges: [],
      entry_node: "shared-node",
      owner: "shared",
    });
  });

  it("omits project and shared workflows from an untrusted project's selection", async () => {
    write(join(ws.agentDir, "workflows", "global.yaml"), workflow("global-review", "Safe global workflow"));
    write(join(ws.project, ".agents", "workflows", "shared.yml"), workflow("shared-review", "Shared workflow"));
    write(join(ws.project, ".pi", "workflows", "project.yaml"), workflow("project-review", "Project workflow"));
    const description = selectionDescription(await start(false));

    expect(description).toContain("global-review");
    expect(description).not.toContain("shared-review");
    expect(description).not.toContain("project-review");
  });

  it("selects the later alphabetical file when names collide in one folder", async () => {
    const dir = join(ws.agentDir, "workflows");
    write(join(dir, "a-audit.yaml"), workflow("audit", "Earlier definition"));
    write(join(dir, "z-audit.yml"), workflow("audit", "Later definition"));
    exposeWorkflowDescriptions();
    const description = selectionDescription(await start());

    expect(description).toContain("Later definition");
    expect(description).not.toContain("Earlier definition");
  });

  it("discovers a workflow added after the session started", async () => {
    const remote = await server();
    install(remote);
    exposeWorkflowDescriptions();
    const capture = await start();
    const tool = executable(capture);
    write(
      join(ws.agentDir, "workflows", "release.yml"),
      workflow("release-review", "Review a release", "release-node"),
    );

    const result = await run(tool, { workflow: "release-review", prompt: "Review release" });

    expect(text(result)).toContain("The declared output");
    expect(JSON.parse(createRequest(remote).body).workflow_config.name).toBe("release-review");
    expect(selectionDescription(capture)).toContain("Review a release");
  });

  it("re-reads a known workflow from disk for the next run", async () => {
    const first = await server();
    const second = await server();
    write(
      join(ws.agentDir, "subagents-lite.json"),
      JSON.stringify({
        workflows: { endpoints: { first: { url: first.url }, second: { url: second.url } }, defaultEndpoint: "first" },
      }),
    );
    const file = join(ws.agentDir, "workflows", "audit.yaml");
    write(file, `${workflow("audit", "First definition", "first-node")}endpoint: first\n`);
    const tool = executable(await start());

    await run(tool, { workflow: "audit", prompt: "First run" });
    write(file, `${workflow("audit", "Second definition", "second-node")}endpoint: second\n`);
    await run(tool, { workflow: "audit", prompt: "Second run" });

    expect(JSON.parse(createRequest(first).body).workflow_config.entry_node).toBe("first-node");
    expect(JSON.parse(createRequest(second).body).workflow_config.entry_node).toBe("second-node");
  });

  it("drops a workflow name once its file stops declaring it", async () => {
    const remote = await server();
    configure(ws, remote.url);
    const file = join(ws.agentDir, "workflows", "audit.yaml");
    write(file, workflow());
    const tool = executable(await start());
    write(file, workflow("renamed-audit", "Inspect a repository"));

    const result = await outcome(tool, { workflow: "audit", prompt: "Review changes" });

    expect(result.isError).toBe(true);
    // The rescan, not the stale session-start listing, answers: only it knows the new name.
    expect(result.text).toContain("renamed-audit");
    expect(remote.requests).toEqual([]);
  });

  it("warns when same-folder workflow names collide", async () => {
    const dir = join(ws.agentDir, "workflows");
    write(join(dir, "a-audit.yaml"), workflow("audit", "Earlier definition"));
    write(join(dir, "z-audit.yml"), workflow("audit", "Later definition"));
    const warnings: string[] = [];

    await start(true, warnings);
    const messages = warnings.join("\n");

    expect(messages).toMatch(/duplicate|collision|conflict/i);
    expect(messages).toContain("audit");
  });

  it("warns when a workflow file cannot be parsed", async () => {
    const dir = join(ws.agentDir, "workflows");
    write(join(dir, "bad-workflow.yaml"), "name: [unterminated\n");
    write(join(dir, "valid.yml"), workflow("valid-review", "Valid workflow"));
    const warnings: string[] = [];

    await start(true, warnings);

    expect(warnings.join("\n")).toContain("bad-workflow.yaml");
  });

  it("warns about every workflow file it skips for an invalid name", async () => {
    const dir = join(ws.agentDir, "workflows");
    write(join(dir, "missing.yaml"), "description: Missing a name\nnodes: []\nedges: []\n");
    write(join(dir, "empty.yaml"), 'name: ""\ndescription: Empty name\n');
    write(join(dir, "number.yaml"), "name: 42\ndescription: Numeric name\n");
    const warnings: string[] = [];

    await start(true, warnings);

    // US-33: a skipped file is announced by name, never dropped in silence.
    const messages = warnings.join("\n");
    expect(messages).toContain("missing.yaml");
    expect(messages).toContain("empty.yaml");
    expect(messages).toContain("number.yaml");
  });

  it("keeps valid workflows selectable when other files are invalid", async () => {
    const dir = join(ws.agentDir, "workflows");
    write(join(dir, "valid.yml"), workflow("valid-review", "Valid workflow"));
    write(join(dir, "malformed.yaml"), "name: [unterminated\n");
    write(join(dir, "missing.yaml"), "description: Missing a name\nnodes: []\nedges: []\n");
    write(join(dir, "empty.yaml"), 'name: ""\ndescription: Empty name\n');
    write(join(dir, "number.yaml"), "name: 42\ndescription: Numeric name\n");
    exposeWorkflowDescriptions();
    const description = selectionDescription(await start());

    expect(description).toContain("valid-review");
    expect(description).not.toContain("Missing a name");
    expect(description).not.toContain("Empty name");
    expect(description).not.toContain("Numeric name");
  });
});

describe("workflow endpoint and input errors", () => {
  for (const trusted of [true, false]) {
    it(`applies a project URL override only when trusted (${trusted})`, async () => {
      const globalEndpoint = await server();
      const projectEndpoint = await server();
      install(globalEndpoint, "global-key");
      write(
        join(ws.project, ".pi", "subagents-lite.json"),
        JSON.stringify({ workflows: { endpoints: { local: { url: projectEndpoint.url, apiKey: "project-key" } } } }),
      );
      const tool = executable(await start(trusted));

      const result = await run(tool);

      expect(text(result)).toContain("The declared output");
      const chosen = trusted ? projectEndpoint : globalEndpoint;
      const other = trusted ? globalEndpoint : projectEndpoint;
      expect(createRequest(chosen).authorization).toBe("Bearer global-key");
      expect(other.requests).toEqual([]);
    });
  }

  it("lists available workflow names after a miss", async () => {
    const remote = await server();
    install(remote);
    write(join(ws.agentDir, "workflows", "release.yml"), workflow("release-review", "Review a release"));
    const tool = executable(await start());

    const result = await outcome(tool, { workflow: "audti", prompt: "Review changes" });

    expect(result.isError).toBe(true);
    expect(result.text).toContain("audit");
    expect(result.text).toContain("release-review");
    expect(remote.requests).toEqual([]);
  });

  for (const [label, prompt, error] of [
    ["empty", "", /prompt/i],
    ["over the byte cap", "é".repeat(5001), /10.?000|10000/],
  ] as const) {
    it(`rejects an ${label} prompt before contacting the endpoint`, async () => {
      const remote = await server();
      install(remote);
      const tool = executable(await start());

      const result = await outcome(tool, { workflow: "audit", prompt });

      expect(result.isError).toBe(true);
      expect(result.text).toMatch(error);
      expect(remote.requests).toEqual([]);
    });
  }

  it("accepts a prompt at the UTF-8 byte limit", async () => {
    const remote = await server();
    install(remote);
    const tool = executable(await start());
    const prompt = "é".repeat(5000);

    const result = await run(tool, { workflow: "audit", prompt });

    expect(text(result)).toContain("The declared output");
    expect(JSON.parse(createRequest(remote).body).prompt).toBe(prompt);
  });

  it("identifies unreachable endpoints for troubleshooting", async () => {
    const dead = await server();
    const live = await server();
    await dead.close();
    write(join(ws.agentDir, "workflows", "audit.yaml"), workflow());
    write(
      join(ws.agentDir, "subagents-lite.json"),
      JSON.stringify({
        workflows: { endpoints: { local: { url: dead.url }, release: { url: live.url } }, defaultEndpoint: "local" },
      }),
    );
    const tool = executable(await start());

    const result = await outcome(tool);

    expect(result.isError).toBe(true);
    expect(result.text).toContain(dead.url);
    // US-21: the fix is a key choice, so the keys the configuration offers are named - and none of
    // them is contacted on its own.
    expect(result.text).toMatch(/configured endpoints/i);
    expect(result.text).toContain("release");
    expect(live.requests).toEqual([]);
  });

  for (const status of [422, 404, 503]) {
    it(`surfaces a ${status} server rejection without leaking its key`, async () => {
      const key = "example-private-key";
      const logs = captureConsole();
      const remote = await server({
        createAnswer: { status, body: errorBody(`Remote validation failed; credential ${key}`) },
      });
      install(remote, key);
      const tool = executable(await start());

      const result = await outcome(tool);

      expect(result.isError).toBe(true);
      expect(result.text).toContain("Remote validation failed");
      // US-8/US-35: the key stays out of the transcript and out of the logs alike.
      expect(result.text).not.toContain(key);
      expect(logs.join("\n")).not.toContain(key);
      expect(createRequest(remote).authorization).toBe(`Bearer ${key}`);
    });
  }

  it("rejects a workflow's unknown endpoint without falling back", async () => {
    const remote = await server();
    write(join(ws.agentDir, "workflows", "audit.yaml"), `${workflow()}endpoint: missing-target\n`);
    configure(ws, remote.url);
    const tool = executable(await start());

    const result = await outcome(tool);

    expect(result.isError).toBe(true);
    expect(result.text).toContain("missing-target");
    expect(remote.requests).toEqual([]);
  });

  for (const scenario of ["unknown-default", "invalid-url"] as const) {
    it(`rejects an ${scenario} endpoint without contacting another server`, async () => {
      const remote = await server();
      write(join(ws.agentDir, "workflows", "audit.yaml"), workflow());
      const offender = scenario === "unknown-default" ? "missing-default" : "invalid";
      write(
        join(ws.agentDir, "subagents-lite.json"),
        JSON.stringify({
          workflows: {
            endpoints:
              scenario === "unknown-default"
                ? { local: { url: remote.url } }
                : { local: { url: remote.url }, invalid: { url: "not a valid URL" } },
            defaultEndpoint: scenario === "unknown-default" ? "missing-default" : "invalid",
          },
        }),
      );
      const tool = executable(await start());

      const result = await outcome(tool);

      expect(result.isError).toBe(true);
      expect(result.text).toContain(offender);
      if (scenario === "invalid-url") {
        expect(result.text).toContain("workflows.endpoints[invalid].url");
        expect(result.text).not.toContain("not a valid URL");
      }
      expect(remote.requests).toEqual([]);
    });
  }

  it("does not send credentials across an endpoint redirect", async () => {
    const logs = captureConsole();
    const other = await server();
    const remote = await server({ redirect: `${other.url}/api/workflows` });
    install(remote, "redirect-key");
    const tool = executable(await start());

    const result = await outcome(tool);

    expect(result.isError).toBe(true);
    expect(result.text).not.toContain("redirect-key");
    expect(logs.join("\n")).not.toContain("redirect-key");
    expect(other.requests).toEqual([]);
  });

  it("reports a lost create response as an unknown outcome without retrying", async () => {
    const remote = await server({ loseCreateResponse: true });
    install(remote);
    const capture = await start();
    const tool = executable(capture);

    const result = await run(tool);
    const report = { text: text(result), isError: result.isError ?? false };

    expect(report.isError).toBe(true);
    expect(report.text).toMatch(/unknown|possibly|may still/i);
    expect(report.text, "the only honest claim is that a run may be live behind the lost answer").toMatch(
      /may still be running remotely/i,
    );
    expect(report.text, "a lost answer claims no run outcome; the transport's own words may still appear").not.toMatch(
      /completed|terminated/,
    );
    expect(result.details, "a create that never answered leaves no record to settle").toEqual({});
    expect(createRequests(remote)).toHaveLength(1);
    expect(wire(remote), "nothing is retried and nothing is followed").toEqual(["POST /api/workflows"]);
    expect(text(await run(executable(capture, "AgentStatus"), {}))).toMatch(/no agents running or completed/i);
  });
});

describe("workflow preview", () => {
  // The captured 200 preview is answered on the same route a create uses, so what a pass proves is
  // the whole preview contract: the captured request went out, the captured plan came back, and no
  // run, stream, read or notification was created behind it.

  // Two selected definitions, two authored graphs: the graph-level strategy the fixture inherits and
  // the per-node strategy the second file names (authored here, not captured) both reach the endpoint
  // as the file says them, beside the same workspace and no `dry_run`.
  it("sends each selected definition its own authored graph", async () => {
    const remote = await server();
    write(join(ws.agentDir, "workflows", "scratch-check.yaml"), WORKSPACE_YAML + SCRATCH_CHECK_YAML);
    write(
      join(ws.agentDir, "workflows", "check-then-report.yml"),
      [
        "name: check-then-report",
        "description: Check, then report with a model",
        WORKSPACE_YAML.trimEnd(),
        "strategy: docker_command",
        "entry_node: check",
        "nodes:",
        "  - id: check",
        "    params:",
        '      cmd: ["git", "status", "--porcelain"]',
        "  - id: report",
        "    params:",
        "      strategy: react_docker",
        "      tools: []",
        "edges:",
        "  - from: check",
        "    to: report",
        "",
      ].join("\n"),
    );
    configure(ws, remote.url);
    const tool = executable(await start());

    await run(tool, { workflow: "scratch-check", prompt: "Check the scratch checkout", ...scratchRepoParams() });
    await run(tool, { workflow: "check-then-report", prompt: "Check and report", ...scratchRepoParams() });

    const bodies = createRequests(remote).map((entry) => JSON.parse(entry.body) as Record<string, unknown>);
    expect(bodies[0]).toEqual(scratchCreateRequest());
    expect(bodies[1]).toEqual({
      prompt: "Check and report",
      workspace: { mode: "path", path: SCRATCH_WORKSPACE_PATH, branch: SCRATCH_BRANCH },
      workflow_config: {
        name: "check-then-report",
        description: "Check, then report with a model",
        strategy: "docker_command",
        entry_node: "check",
        requires_workspace: true,
        nodes: [
          { id: "check", params: { cmd: ["git", "status", "--porcelain"] } },
          { id: "report", params: { strategy: "react_docker", tools: [] } },
        ],
        edges: [{ from: "check", to: "report" }],
      },
    });
  });
  // Criterion: a refusal is visible to the caller in the endpoint's own structured words, no successful
  // run is shown behind it, and nothing the run was asked to do is written to the log.
  it("shows the server's structured refusal and no successful run", async () => {
    const remote = await server({ createAnswer: wireResponse("malformed") });
    write(join(ws.agentDir, "workflows", "scratch-check.yaml"), WORKSPACE_YAML + SCRATCH_CHECK_YAML);
    configure(ws, remote.url);
    const capture = await start();
    const logged = captureConsole();

    const result = await run(executable(capture), {
      workflow: "scratch-check",
      prompt: "Check the scratch checkout",
      ...scratchRepoParams(),
    });

    const refusal = text(result);
    expect(result.isError ?? false).toBe(true);
    for (const entry of wireRefusals("malformed")) {
      expect(refusal).toContain(entry.field);
      expect(refusal).toContain(entry.message);
      expect(refusal).toContain(entry.code);
    }
    expect(refusal).not.toMatch(/completed|no run was created/i);
    expect(wire(remote)).toEqual(["POST /api/workflows"]);
    expect(text(await run(executable(capture, "AgentStatus"), {}))).toMatch(/no agents running or completed/i);
    expect(logged.join("\n"), "no diagnostic repeats the task the run was handed").not.toContain(
      "Check the scratch checkout",
    );
  });
});

describe("composed workflow submission", () => {
  /** A root whose nodes only call other definitions, as the composition contract authors them. */
  function caller(name: string, calls: readonly string[]): string {
    const nodes = calls.map((called, index) => `  - id: call-${index}\n    workflow: ${called}\n`).join("");
    return `name: ${name}\ndescription: Composed root\nnodes:\n${nodes}edges: []\nentry_node: call-0\n`;
  }

  const ROOT_CONFIG = {
    name: "build_issue",
    description: "Composed root",
    nodes: [
      { id: "call-0", workflow: "simple_builder" },
      { id: "call-1", workflow: "simple_builder" },
    ],
    edges: [],
    entry_node: "call-0",
  };
  const CALLED_CONFIG = {
    name: "simple_builder",
    description: "Build with TDD",
    nodes: [{ id: "implement", params: { task_description: "{{task_description}}" } }],
    edges: [],
    entry_node: "implement",
  };

  /**
   * The root calls `simple_builder` from two nodes: repeated use of one definition is legal. Each
   * file selects its own endpoint so it stays independently runnable, and the exact bodies asserted
   * below pin that this client-only key never reaches the wire at any depth.
   */
  function compose(): void {
    write(
      join(ws.agentDir, "workflows", "build-issue.yaml"),
      `${caller("build_issue", ["simple_builder", "simple_builder"])}endpoint: local\n`,
    );
    write(
      join(ws.agentDir, "workflows", "simple-builder.yaml"),
      `${workflow("simple_builder", "Build with TDD", "implement")}endpoint: local\n`,
    );
  }

  it("submits the reached definitions beside the root, keyed by reference name", async () => {
    const remote = await server();
    compose();
    configure(ws, remote.url);
    const tool = executable(await start());

    const result = await run(tool, { workflow: "build_issue", prompt: "Build the issue" });

    expect(text(result)).toContain("The declared output");
    const request = createRequest(remote);
    expect(JSON.parse(request.body)).toEqual({
      prompt: "Build the issue",
      workflow_config: ROOT_CONFIG,
      workflow_definitions: { simple_builder: CALLED_CONFIG },
    });
    expect(request.body, "definitions travel by reference name; no file location follows the wire").not.toContain(
      ws.root,
    );
  });

  it("sends no endpoint selector and stays on the endpoint the root chose", async () => {
    const chosen = await server();
    const namedByDependency = await server();
    write(
      join(ws.agentDir, "workflows", "build-issue.yaml"),
      `${caller("build_issue", ["simple_builder"])}endpoint: local\n`,
    );
    write(
      join(ws.agentDir, "workflows", "simple-builder.yaml"),
      `${workflow("simple_builder", "Build with TDD", "implement")}endpoint: elsewhere\n`,
    );
    write(
      join(ws.agentDir, "subagents-lite.json"),
      JSON.stringify({
        workflows: {
          endpoints: { local: { url: chosen.url }, elsewhere: { url: namedByDependency.url } },
          defaultEndpoint: "local",
        },
      }),
    );
    const tool = executable(await start());

    const result = await run(tool, { workflow: "build_issue", prompt: "Build the issue" });

    expect(text(result)).toContain("The declared output");
    const request = createRequest(chosen);
    expect(request.body, "a called definition's endpoint selector travels at no depth").not.toContain('"endpoint"');
    expect(namedByDependency.requests, "only the root's endpoint selector routes the run").toEqual([]);
  });

  it("submits a root with a dependency it cannot find and reports the endpoint's refusal", async () => {
    // The endpoint reads a name the request does not carry from its own folders, so a name this
    // client cannot find is omitted rather than refused here: the endpoint's answer is the refusal.
    const remote = await server({
      createAnswer: {
        status: 422,
        body: JSON.stringify({
          error: "refused",
          errors: [
            {
              code: "missing_workflow_reference",
              field: "workflow_config.nodes[0].workflow",
              message: 'node "call-0" calls workflow "simple_builder", which this graph does not carry',
            },
          ],
        }),
      },
    });
    write(join(ws.agentDir, "workflows", "build-issue.yaml"), caller("build_issue", ["simple_builder"]));
    configure(ws, remote.url);
    const tool = executable(await start());

    const report = await outcome(tool, { workflow: "build_issue", prompt: "Build the issue" });

    const request = createRequest(remote);
    expect(
      JSON.parse(request.body).workflow_definitions,
      "the client sends only the definitions it resolved",
    ).toBeUndefined();
    expect(report.isError).toBe(true);
    expect(report.text).toContain("simple_builder");
    expect(report.text).toContain("missing_workflow_reference");
  });

  it("refuses a dependency cycle before anything is sent", async () => {
    const remote = await server();
    write(join(ws.agentDir, "workflows", "build-issue.yaml"), caller("build_issue", ["helper"]));
    write(join(ws.agentDir, "workflows", "helper.yaml"), caller("helper", ["build_issue"]));
    configure(ws, remote.url);
    const tool = executable(await start());

    const report = await outcome(tool, { workflow: "build_issue", prompt: "Build the issue" });

    expect(report.isError).toBe(true);
    expect(report.text).toMatch(/cycle/i);
    expect(report.text).toContain("helper");
    expect(remote.requests, "a cyclic graph is refused, not run until it recurses").toEqual([]);
  });
});

describe("workflow cancellation and shutdown", () => {
  it("sends no request for an already interrupted call", async () => {
    const remote = await server();
    install(remote);
    const tool = executable(await start());
    const abort = new AbortController();
    abort.abort();

    const result = await outcome(tool, { workflow: "audit", prompt: "Review changes" }, abort.signal);

    expect(result.text).toMatch(/cancel|abort|interrupt/i);
    expect(remote.requests).toEqual([]);
  });

  it("stops a foreground run when interrupted", async () => {
    const remote = await server({ holdStream: true });
    install(remote);
    const tool = executable(await start());
    const abort = new AbortController();
    const pending = outcome(tool, { workflow: "audit", prompt: "Review changes" }, abort.signal);
    await beforeEnd(remote.streamOpened, pending, "the stream opened");

    abort.abort();
    await remote.stopReceived;
    const result = await pending;

    expect(result.text).toMatch(/stopp|abort|interrupt|cancel/i);
    expect(stopRequests(remote)).toHaveLength(1);
  });

  it("stops a run whose create response arrives after interruption", async () => {
    const remote = await server({ holdCreate: true, holdStream: true });
    install(remote);
    const tool = executable(await start());
    const abort = new AbortController();
    const pending = outcome(tool, { workflow: "audit", prompt: "Review changes" }, abort.signal);
    await beforeEnd(remote.createReceived, pending, "create was sent");

    abort.abort();
    remote.releaseCreate();
    await remote.stopReceived;
    await pending;

    expect(createRequests(remote)).toHaveLength(1);
    expect(stopRequests(remote)).toHaveLength(1);
  });

  it("settles a create interrupted by the parent from the stop acknowledgement alone", async () => {
    // The create window is the one place a stop is asked for before any observation exists: the
    // admitted id must be stopped, and the `stopped` acknowledgement is the whole settlement - GET
    // is never read, so the `terminated` footprint the endpoint keeps cannot overrule it (US-18).
    const remote = await server({ holdCreate: true });
    install(remote);
    const capture = await start();
    const tool = executable(capture);
    const abort = new AbortController();
    const pending = outcome(tool, { workflow: "audit", prompt: "Review changes" }, abort.signal);
    await beforeEnd(remote.createReceived, pending, "create was sent");

    abort.abort();
    remote.releaseCreate();
    await remote.stopReceived;
    const stopped = await pending;

    expect(stopped.text).toMatch(/acknowledged the stop/i);
    const status = await run(executable(capture, "AgentStatus"), {});
    expect(text(status)).toMatch(/audit workflow\) stopped/);
    expect(text(status), "the terminated footprint never reaches the record").not.toMatch(/terminated|failed/i);
    expect(stopRequests(remote), "the admitted id is stopped once").toHaveLength(1);
    expect(readRequests(remote), "the acknowledgement settles it; no read is asked for").toHaveLength(0);
    expect(streamRequests(remote), "a create never answered has no connection to follow").toHaveLength(0);
  });

  it("settles a create interrupted by the parent from the read a non-stopped acknowledgement triggers", async () => {
    // `already_finished` says the log already holds the run's end: GET carries the state, and it
    // outranks any label the stop could have given (US-18).
    const remote = await server({ holdCreate: true, stopOutcome: "already_finished", reads: [declaredOutputRead()] });
    install(remote);
    const capture = await start();
    const tool = executable(capture);
    const abort = new AbortController();
    const pending = outcome(tool, { workflow: "audit", prompt: "Review changes" }, abort.signal);
    await beforeEnd(remote.createReceived, pending, "create was sent");

    abort.abort();
    remote.releaseCreate();
    const answered = await pending;

    expect(answered.isError ?? false).toBe(false);
    expect(answered.text).toBe(RECORDED.answer);
    const status = await run(executable(capture, "AgentStatus"), {});
    expect(text(status)).toMatch(/audit workflow\) completed/);
    expect(wire(remote)).toEqual(["POST /api/workflows", `POST ${runPath(remote)}/stop`, `GET ${runPath(remote)}`]);
    expect(stopRequests(remote)).toHaveLength(1);
  });

  it("hands back a create the parent interrupted when the read after the stop still says running", async () => {
    // The third create-window arm: the endpoint did not confirm the stop and its read still reports
    // the run live. The waiting call cannot be kept (the parent is gone), so it is handed back with
    // the interrupted note and the record keeps running under its own watch.
    const remote = await server({
      holdCreate: true,
      holdStream: true,
      stopOutcome: "interrupted",
      reads: [stateReply({ status: "running" })],
    });
    install(remote);
    const capture = await start();
    const tool = executable(capture);
    const abort = new AbortController();
    const pending = outcome(tool, { workflow: "audit", prompt: "Review changes" }, abort.signal);
    await beforeEnd(remote.createReceived, pending, "create was sent");

    abort.abort();
    remote.releaseCreate();
    const handed = await pending;
    const sent = wire(remote);

    expect(handed.isError ?? false).toBe(false);
    expect(handed.text).toMatch(/not confirmed/i);
    expect(handed.text, "the note may deny a stop, never claim one").toMatch(/nothing was stopped/i);
    const status = await run(executable(capture, "AgentStatus"), {});
    expect(text(status)).toMatch(/audit workflow\) running/);
    expect(sent).toEqual(["POST /api/workflows", `POST ${runPath(remote)}/stop`, `GET ${runPath(remote)}`]);
  });

  it("leaves a run whose create answer arrived after shutdown unwatched and unstopped", async () => {
    const remote = await server({ holdCreate: true, holdStream: true });
    install(remote);
    const capture = await start();
    const tool = executable(capture);

    const pending = run(tool);
    await beforeEnd(remote.createReceived, pending, "create was sent");

    await shutdownSession(capture);
    remote.releaseCreate();
    const result = await pending;

    // US-30: the late answer registers no record, opens no follow, and stops nothing remotely.
    expect(text(result)).toMatch(/shut ?down|session/i);
    expect(result.details.agentId, "the run left no record behind").toBeUndefined();
    expect(stopRequests(remote)).toHaveLength(0);
    expect(streamRequests(remote), "a run nobody owns is never followed").toHaveLength(0);
  });

  it("keeps an acknowledged stop despite the remote terminated footprint", async () => {
    const remote = await server({ holdStream: true });
    install(remote);
    const capture = await start();
    const tool = executable(capture);
    expect(tool.renderResult, "Workflow must render its live result").toBeTypeOf("function");
    const args = { workflow: "audit", prompt: "Review changes" };
    const live = deferred<string>();
    const invalidated = deferred<string>();
    const abort = new AbortController();
    const state: Record<string, unknown> = {};
    let interruptRequested = false;
    let lastUpdate: WorkflowResult | undefined;
    function paint(update: WorkflowResult): string {
      lastUpdate = update;
      const view = resultView(tool, update, args, {
        state,
        invalidate: () => {
          if (lastUpdate) paint(lastUpdate);
        },
      });
      if (interruptRequested && /stopped/i.test(view)) invalidated.resolve(view);
      return view;
    }
    const pending = run(tool, args, abort.signal, (update) => {
      paint(update);
      const snapshot = journalText(update);
      if (snapshot.includes("Inspecting the repository")) live.resolve(snapshot);
    }).then(
      (result) => text(result),
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    await beforeEnd(live.promise, pending, "its live update rendered");
    const partial = await live.promise;

    interruptRequested = true;
    abort.abort();
    await remote.stopReceived;
    const stoppedView = await invalidated.promise;
    await pending;

    const remoteState = await (await fetch(`${remote.url}/api/workflows/${REMOTE_ID}`)).json();
    expect(remoteState.status).toBe("failed");
    expect(remoteState.error).toBe("terminated");
    const status = await run(executable(capture, "AgentStatus"), {});
    expect(text(status)).toContain("audit");
    expect(text(status)).toMatch(/stopped/i);
    expect(text(status)).not.toMatch(/\berror\b/i);
    expect(partial).toContain("Inspecting the repository");
    expect(stoppedView).toMatch(/stopped/i);
    expect(stoppedView).not.toContain("Inspecting the repository");
  });

  it("settles an already-finished stop from GET rather than a stopped label", async () => {
    // The stop reaches the endpoint after the run's terminal event was journaled, so the ack is
    // `already_finished` and only GET carries the terminal state. The original held stream
    // never delivered a terminal frame, and only an acknowledged `stopped` outranks GET (US-18).
    const remote = await server({
      holdStream: true,
      stopOutcome: "already_finished",
      streams: [DISPATCH, TERMINAL],
      reads: [stateReply({ status: "failed", error: "Runner lost its lease" })],
    });
    install(remote);
    const capture = await start();
    const abort = new AbortController();
    const pending = outcome(executable(capture), { workflow: "audit", prompt: "Review changes" }, abort.signal);
    await beforeEnd(remote.streamOpened, pending, "the stream opened");

    abort.abort();
    await remote.stopReceived;
    await pending;

    // Count the client's GET; reading the fixture's scripted reply would prove only the fixture.
    expect(readRequests(remote)).toHaveLength(1);
    expect(stopRequests(remote)).toHaveLength(1);

    const status = await run(executable(capture, "AgentStatus"), {});
    expect(text(status)).toContain("audit");
    // failed maps to error (US-18): neither the killed-run label nor an invented completion.
    expect(text(status)).toMatch(/error/i);
    expect(text(status)).not.toMatch(/stopped|running/i);
  });

  it("reports the endpoint's own refusal when the stop is refused, and keeps the record running", async () => {
    // The captured refusal is the endpoint's own 404 body: a stop the endpoint did not
    // acknowledge says nothing about the run.
    const remote = await server({ holdStream: true, stopRejection: recordedResponse("stop-unknown") });
    install(remote);
    const capture = await start();
    const tool = executable(capture);
    const abort = new AbortController();
    const pending = outcome(tool, { workflow: "audit", prompt: "Review changes" }, abort.signal);
    await beforeEnd(remote.streamOpened, pending, "the stream opened");

    abort.abort();
    await remote.stopReceived;
    const stopped = await pending;
    const status = await run(executable(capture, "AgentStatus"), {});

    // US-27: a stop that failed is reported as failed, with the state the endpoint confirmed,
    // and the run keeps its running record for a manual retry.
    const report = `${stopped.text}\n${text(status)}`;
    expect(report).toMatch(/stop failed/i);
    expect(report, "a refused stop names the endpoint's refusal, not an unknown state").not.toMatch(/unknown/i);
    expect(report, "an endpoint that has no such run supplied no state, so nothing may claim it lives").not.toMatch(
      /running remotely/i,
    );
    expect(text(status)).toContain("audit");
    expect(text(status)).toMatch(/running/i);
    // The note quotes the endpoint's refusal out loud; only the row's status slot may not claim an outcome.
    expect(text(status)).not.toMatch(/\)\s+(stopped|error|completed|failed)\b/);
    expect(stopRequests(remote)).toHaveLength(1);
  });

  it("ends local observation on shutdown alone, with no stop request of its own", async () => {
    let push: (frame: string) => void = () => {
      throw new Error("workflow stream did not open");
    };
    const remote = fakeWorkflowFetch({
      stream: (send) => {
        push = send;
        send(DISPATCH);
      },
      read: () => jsonResponse(200, readState({ status: "running" })),
    });
    write(join(ws.agentDir, "workflows", "audit.yaml"), workflow());
    configure(ws, FAKED_URL);
    const notices: string[] = [];
    const capture = await start(true, notices);
    const tool = executable(capture);
    const args = { workflow: "audit", prompt: "Review changes" };
    const { views, paint } = liveViews(tool, args);
    const shown = deferred<void>();
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    vi.stubGlobal("fetch", remote.fetch);
    try {
      const pending = run(tool, args, undefined, (update) => {
        paint(update);
        if (views.length === 1) shown.resolve();
      }).then(
        (result) => text(result),
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      );
      await beforeEnd(shown.promise, pending, "the first live view rendered");

      await shutdownSession(capture);
      const report = await pending;
      const atShutdown = remote.requests();
      const viewsAtShutdown = views.length;

      // US-30: a shutdown that carried no abort ends observation. A pushed frame and minutes of
      // retry time change nothing, and this path sends no stop: a teardown that aborts the active
      // turn first stops the run through that abort, which `shared-boundaries.test.ts` pins.
      try {
        push("data: text after shutdown\n\n");
      } catch {
        /* the connection was already closed locally - nothing can arrive either */
      }
      await vi.advanceTimersByTimeAsync(300_000);

      expect(report).toMatch(/shutdown|session/i);
      // A reload ends observation. It says nothing about the remote outcome.
      expect(notices.join("\n")).toMatch(/no longer watched.*unknown/i);
      expect(notices.join("\n")).not.toMatch(/killed|nothing was stopped|left running remotely/i);
      expect(remote.requests()).toEqual(atShutdown);
      expect(views).toHaveLength(viewsAtShutdown);
      expect(views.join("\n")).not.toContain("text after shutdown");
      expect(atShutdown.filter((request) => request.url.endsWith("/stop"))).toEqual([]);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});

describe("workflow runs on the shared management surfaces", () => {
  it("stops a workflow run through StopAgent", async () => {
    const remote = await server({ holdStream: true });
    install(remote);
    const capture = await start();
    const pending = outcome(executable(capture));
    await beforeEnd(remote.streamOpened, pending, "the stream opened");
    const id = listedRunId(await run(executable(capture, "AgentStatus"), {}));

    const stop = await outcome(executable(capture, "StopAgent"), { agent_id: id });
    await remote.stopReceived;
    const result = await pending;
    const status = await run(executable(capture, "AgentStatus"), {});

    expect(stop.isError).toBe(false);
    expect(stopRequests(remote)).toHaveLength(1);
    // US-18 precedence: the acknowledged stop outranks the endpoint's terminated footprint.
    expect(text(status)).toContain("audit");
    expect(text(status)).toMatch(/stopped/i);
    expect(text(status)).not.toMatch(/\berror\b/i);
    expect(result.text).toMatch(/stopp|abort|interrupt|cancel/i);

    // Settled, and still not an agent: the run is named as what it is.
    const again = await outcome(executable(capture, "StopAgent"), { agent_id: id });
    expect(again.text).toMatch(/workflow run \w+ is already stopped/i);
  });

  it("refuses to message a workflow run", async () => {
    const remote = await server({ holdStream: true });
    install(remote);
    const capture = await start();
    const pending = outcome(executable(capture));
    await beforeEnd(remote.streamOpened, pending, "the stream opened");
    const id = listedRunId(await run(executable(capture, "AgentStatus"), {}));

    const result = await outcome(executable(capture, "MessageAgent"), { agent_id: id, message: "Focus on tests" });
    remote.releaseStream();
    await pending;

    // US-29: no steering API exists, so the call is refused, never buffered or confirmed.
    expect(result.isError).toBe(true);
    expect(result.text).not.toMatch(/\bsent\b/i);
    expect(result.text).toMatch(/workflow|steer|unsupported|not support/i);
  });

  it("offers a workflow run no menu action it cannot perform", async () => {
    const remote = await server({ holdStream: true });
    install(remote);
    const capture = await start();
    clockedLoopback();
    const pending = outcome(executable(capture));
    await beforeEnd(remote.streamOpened, pending, "the stream opened");
    const list = await openRunningAgents(capture);

    list.handleInput?.("\r");
    const actions = rendered(list);
    const rows = actions
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    remote.releaseStream();
    await clocked(pending, "the run the menu let go of");

    // The run row (id and all) is gone: what is rendered is the action set, not the run list.
    expect(rows.some((row) => /[0-9a-f]{8}/.test(row))).toBe(false);
    // US-29: nothing can be steered and no Pi transcript exists, so neither is offered.
    expect(rows.some((row) => /(?:^|\s)Stop$/.test(row))).toBe(true);
    expect(actions).not.toMatch(/steer/i);
    expect(actions).not.toMatch(/view (snapshot|conversation|result|error)/i);
  });

  it("shows the workflow run as a workflow in the running-agents menu", async () => {
    const remote = await server({ holdStream: true });
    install(remote);
    const capture = await start();
    clockedLoopback();
    const pending = outcome(executable(capture));
    await beforeEnd(remote.streamOpened, pending, "the stream opened");

    const rows = rendered(await openRunningAgents(capture));
    remote.releaseStream();
    await clocked(pending, "the run the menu let go of");

    expect(rows).toContain("audit");
    expect(rows).toMatch(/workflow/i);
  });

  it("states the delivery rule for a workflow run without promising it a notification", async () => {
    const remote = await server({ holdStream: true });
    install(remote);
    const capture = await start();
    const pending = outcome(executable(capture));
    await beforeEnd(remote.streamOpened, pending, "the stream opened");

    const status = await run(executable(capture, "AgentStatus"), {});
    remote.releaseStream();
    await pending;

    // Wave 2 delivers a Nudge for a workflow run too, so the line states one rule for every kind and
    // promises this run nothing.
    expect(text(status)).toContain("audit");
    expect(text(status)).toMatch(/Don't poll/);
    expect(text(status)).not.toMatch(/you.ll (receive|get|be told)/i);
  });
});

describe("workflow monitoring degradation", () => {
  it("leaves a handed-back run alone when the parent interrupt arrives later", async () => {
    // US-19/US-30: the call handed the run back; an interrupt of that call afterwards is not a stop
    // request, and the record keeps watching.
    write(join(ws.agentDir, "workflows", "audit.yaml"), workflow());
    configure(ws, FAKED_URL);
    const capture = await start();
    const tool = executable(capture);
    const abort = new AbortController();
    const firstRead = deferred<void>();
    const remote = fakeWorkflowFetch({
      stream: (_push, close) => close(),
      read: () => {
        firstRead.resolve();
        return jsonResponse(503, { error: "Temporarily unavailable" });
      },
    });
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    vi.stubGlobal("fetch", remote.fetch);
    const stops = () => remote.requests().filter((request) => request.url.endsWith("/stop"));
    try {
      const pending = run(tool, undefined, abort.signal);
      await beforeEnd(firstRead.promise, pending, "the first state read");
      await pump(16, 20_000);

      const result = await pending;
      abort.abort();
      await pump(4, 20_000);

      expect(result.isError ?? false).toBe(false);
      expect(stops(), "a run the call handed back is no longer the caller's to stop").toEqual([]);
      const status = await run(executable(capture, "AgentStatus"), {});
      expect(text(status)).toContain("audit");
      expect(text(status)).toMatch(/running/i);
      expect(text(status)).not.toMatch(/\)\s+(stopped|error|completed|failed)\b/);
    } finally {
      await shutdownSession(capture);
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("leaves a run handed back on a refused stop alone when the parent interrupt arrives later", async () => {
    // US-27 then US-19/US-30: the stop the endpoint refused hands the call back with the run still
    // remote, and the interrupt of that same call afterwards is not a second stop request.
    write(join(ws.agentDir, "workflows", "audit.yaml"), workflow());
    configure(ws, FAKED_URL);
    const capture = await start();
    const tool = executable(capture);
    const abort = new AbortController();
    const streamOpened = deferred<void>();
    let acknowledged = false;
    const remote = fakeWorkflowFetch({
      stream: () => streamOpened.resolve(),
      read: () => jsonResponse(200, readState({ status: "running" })),
      stop: () =>
        acknowledged
          ? jsonResponse(200, stopAck("stopped", REMOTE_ID))
          : jsonResponse(503, errorBody("Service Unavailable")),
    });
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    vi.stubGlobal("fetch", remote.fetch);
    const stops = () => remote.requests().filter((request) => request.url.endsWith("/stop"));
    try {
      const pending = run(tool, undefined, abort.signal);
      await beforeEnd(streamOpened.promise, pending, "the run's stream connection");
      const id = listedRunId(await run(executable(capture, "AgentStatus"), {}));

      const requested = await outcome(executable(capture, "StopAgent"), { agent_id: id });
      await pump(4, 5_000);
      const returned = await pending;

      expect(requested.isError ?? false).toBe(false);
      expect(text(returned)).toMatch(/stop failed/i);
      expect(text(returned), "a refused stop claims no unknown state").not.toMatch(/unknown/i);
      expect(stops(), "the refused stop was asked for once").toHaveLength(1);

      abort.abort();
      await pump(4, 20_000);

      expect(stops(), "a run the call handed back is no longer the caller's to stop").toHaveLength(1);
      expect(text(await run(executable(capture, "AgentStatus"), {}))).toMatch(/running/i);

      acknowledged = true;
      await outcome(executable(capture, "StopAgent"), { agent_id: id });
      await pump(4, 20_000);

      expect(stops(), "the explicit stop retry still reaches the endpoint").toHaveLength(2);
      expect(text(await run(executable(capture, "AgentStatus"), {}))).toMatch(/stopped/i);
    } finally {
      await shutdownSession(capture);
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("returns an unknown-state note while the running monitor continues retrying", async () => {
    write(join(ws.agentDir, "workflows", "audit.yaml"), workflow());
    configure(ws, FAKED_URL);
    const capture = await start();
    const tool = executable(capture);
    const firstRead = deferred<void>();
    const remote = fakeWorkflowFetch({
      stream: (push, close) => {
        push(RECONNECT);
        close();
      },
      read: () => {
        firstRead.resolve();
        return jsonResponse(503, { error: "Temporarily unavailable" });
      },
    });
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    vi.stubGlobal("fetch", remote.fetch);
    try {
      const pending = outcome(tool);
      await beforeEnd(firstRead.promise, pending, "the first state read");
      await vi.advanceTimersByTimeAsync(0);

      // File discovery and fetch/body parsing are async work outside the fake clock. Wait for the
      // first GET, drain its continuations, then step the retry timers; five failed reads plus the
      // capped backoff is what the total must clear.
      await pump(16, 20_000);
      const result = await pending;
      const readsAtReturn = remote.reads();
      const status = await run(executable(capture, "AgentStatus"), {});
      await vi.advanceTimersByTimeAsync(30_000);

      expect(result.isError).toBe(false);
      expect(result.text).toMatch(/stalled|unknown|degraded/i);
      expect(text(status)).toContain("audit");
      expect(text(status)).toMatch(/running/i);
      // Exhaustion hands the call back after repeated failed observations, never after one,
      // and the detached monitor keeps reconciling.
      expect(readsAtReturn).toBeGreaterThanOrEqual(2);
      expect(remote.reads()).toBeGreaterThan(readsAtReturn);
      await shutdownSession(capture);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });
});

describe("workflow call display", () => {
  it("renders the whole call as the supplied parameters, in schema order, with nothing added", async () => {
    write(join(ws.agentDir, "workflows", "audit.yaml"), workflow());
    const tool = workflowTool(await start());
    const prompt = "Investigate all relevant changes. ".repeat(5);
    const call = tool?.renderCall?.(
      {
        workflow: "audit",
        prompt,
        repo_path: "/srv/project",
        branch: "main",
        run_in_background: false,
      },
      defaultTheme,
    );

    const rows = renderedRows(call);
    expect(rows.slice(1)).toEqual([
      // pi-tui pads each row to the full width, so the prompt's own trailing space is padding here.
      `  prompt=${prompt.trimEnd()}`,
      "  repo_path=/srv/project",
      "  branch=main",
      "  run_in_background=false",
    ]);
    expect(rows[0]).toContain("audit");
  });

  it("renders server text without terminal control sequences", async () => {
    const escape = "\u001b[?25l";
    const frames = DISPATCH + textFrame(`Visible progress ${escape} safe suffix`) + TERMINAL;
    const remote = await server({
      streams: [frames],
      result: { text: `Visible answer ${escape} safe suffix`, usage: {}, termination_reason: "final_answer" },
    });
    install(remote);
    const tool = executable(await start());
    expect(tool.renderResult, "Workflow must render its result").toBeTypeOf("function");
    const args = { workflow: "audit", prompt: "Review changes" };
    const { views, snapshots, paint } = liveViews(tool, args);

    const result = await run(tool, args, undefined, paint);
    paint(result);

    expect(snapshots.some((row) => row.includes("Visible progress"))).toBe(true);
    expect(views.at(-1)).toContain("Visible answer");
    expect(snapshots.join("\n")).not.toContain(escape);
    expect(views.join("\n")).not.toContain(escape);
  });

  it("renders a server error without terminal control sequences", async () => {
    // An OSC sequence, not the DEC private mode the result-path test uses: each carrier has to
    // reach the sanitizer on the error path too.
    const sequence = "\u001b]0;injected title\u0007";
    const remote = await server({
      createAnswer: { status: 422, body: errorBody(`Remote validation failed ${sequence} keep this part`) },
    });
    install(remote);
    const tool = executable(await start());
    expect(tool.renderResult, "Workflow must render its result").toBeTypeOf("function");
    const args = { workflow: "audit", prompt: "Review changes" };

    const result = await run(tool, args);
    const view = resultView(tool, result, args);

    expect(result.isError).toBe(true);
    expect(text(result)).toContain("keep this part");
    expect(view).toContain("keep this part");
    // C0 controls other than the layout's own whitespace, and the C1 forms, must not survive.
    for (const surface of [text(result), view]) {
      expect(surface).not.toContain(sequence);
      for (const line of surface.split("\n")) {
        expect(hasTerminalControl(line), `no terminal control character may reach the error view: ${line}`).toBe(false);
      }
    }
  });

  it("does not invent optional call arguments", async () => {
    write(join(ws.agentDir, "workflows", "audit.yaml"), workflow());
    const tool = workflowTool(await start());
    const prompt = "PROMPT_TOKEN";
    const call = tool?.renderCall?.({ workflow: "audit", prompt }, defaultTheme);

    const rows = renderedRows(call);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain("audit");
    expect(rows[1]).toContain(prompt);
  });
});
