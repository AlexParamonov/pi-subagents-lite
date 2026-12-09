/**
 * workflow-run.test.ts — The foreground run: the record, the observation loop, settlement.
 *
 * The seam is the execution entry the `Workflow` tool calls, with a fake `WorkflowClient` injected
 * at its port and the real AgentManager owning the record, so the races an endpoint cannot be timed
 * for (a stop ack against a settling observation, a hand-back that keeps watching) are driven
 * directly. The wire itself is the acceptance suite's job.
 */
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vite-plus/test";
import { AgentManager } from "../../src/agents/agent-manager.js";
import {
  runWorkflow,
  type NudgeEnrollment,
  type WorkflowRunArgs,
  type WorkflowRunPorts,
} from "../../src/workflows/workflow-run.js";
import { SHORT_ID_LENGTH, type AgentRecord } from "../../src/types.js";
import type {
  WorkflowClient,
  WorkflowOutcome,
  WorkflowPreview,
  WorkflowStop,
  WorkflowView,
} from "../../src/workflows/workflow-client.js";
import type { WorkflowPlan } from "../../src/workflows/workflow-plan.js";
import { poll } from "../fixtures.js";
import { mintEndpoint } from "./fixtures.js";
import { expectGatePending } from "./gate-assertions.js";
import { claimsAStop } from "./note-words.js";

const ENDPOINT = mintEndpoint("http://127.0.0.1:4100");
const KEY = "sekrit-endpoint-value";
const WITH_KEY = mintEndpoint("http://127.0.0.1:4100", KEY);
const REMOTE_ID = "wf-remote-1";
const DECLARED = { text: "The declared output", termination_reason: "final_answer", usage: {} };

/** The plan a preview answers with: the resolved wiring of the selected graph, and no run. */
const PLAN: WorkflowPlan = {
  name: "scratch-check",
  entryNode: "check",
  outputNode: "check",
  workspacePath: "/srv/scratch-checkout",
  nodes: [{ id: "check", strategy: "docker_command", tools: [] }],
};

type Result = AgentToolResult<Record<string, unknown>>;

/** The create answer the endpoint gives: the run's remote id, or the reason it refused. */
type WorkflowCreate = Awaited<ReturnType<WorkflowClient["create"]>>;

/** A client whose every answer the test hands over by hand. */
interface FakeClient extends WorkflowClient {
  creates: { prompt: string; definition: Record<string, unknown>; workspace?: unknown }[];
  /** What each `preview` call was asked for, in order. */
  previews: { prompt: string; definition: Record<string, unknown>; workspace?: unknown }[];
  /** One entry per `monitor` call, in order: the view each call was given. */
  views: WorkflowView[];
  stops: number;
  /** The signal each stop request was given, in order. */
  stopSignals: (AbortSignal | undefined)[];
  /** Settle the oldest waiting monitor with its outcome; a monitor waits until this or a cancel. */
  settleMonitor(outcome: WorkflowOutcome): void;
  /** Hand over the held create answer. */
  releaseCreate(create?: WorkflowCreate): void;
  /** Hand over the held stop answer. */
  releaseStop(stop: WorkflowStop): void;
  /** Change what the endpoint answers a stop request with. */
  answerStop(stop: WorkflowStop): void;
}

interface FakeOptions {
  create?: WorkflowCreate;
  /** What the endpoint answers a preview request with; a plan unless the test says otherwise. */
  preview?: WorkflowPreview;
  /** Hold the create answer until `releaseCreate`, so a shutdown can overtake it. */
  holdCreate?: boolean;
  /** Hold the stop answer until `releaseStop`, so a shutdown can overtake that too. */
  holdStop?: boolean;
  stop?: WorkflowStop;
  /** Called as each `monitor` wait begins, for a test that pins what was already true then. */
  monitorBegun?: () => void;
}

function fakeClient(options: FakeOptions = {}): FakeClient {
  const creates: FakeClient["creates"] = [];
  const previews: FakeClient["previews"] = [];
  const views: WorkflowView[] = [];
  const stopSignals: (AbortSignal | undefined)[] = [];
  const waiters = new Set<(outcome: WorkflowOutcome) => void>();
  let heldCreate: ((create: WorkflowCreate) => void) | undefined;
  let heldStop: ((stop: WorkflowStop) => void) | undefined;
  let stopAnswer = options.stop ?? { ok: true, status: "stopped" };
  const client: FakeClient = {
    creates,
    previews,
    views,
    stops: 0,
    stopSignals,
    async create(request) {
      creates.push({ prompt: request.prompt, definition: request.definition, workspace: request.workspace });
      if (!options.holdCreate) return options.create ?? { ok: true, workflowId: REMOTE_ID };
      return new Promise<WorkflowCreate>((resolve) => {
        heldCreate = resolve;
      });
    },
    releaseCreate(create: WorkflowCreate = { ok: true, workflowId: REMOTE_ID }) {
      const answer = heldCreate;
      heldCreate = undefined;
      answer?.(create);
    },
    async preview(request) {
      previews.push({ prompt: request.prompt, definition: request.definition, workspace: request.workspace });
      return options.preview ?? { ok: true, plan: PLAN };
    },
    monitor(_id, view) {
      views.push(view);
      options.monitorBegun?.();
      return new Promise<WorkflowOutcome>((resolve) => {
        let answered = false;
        const answer = (outcome: WorkflowOutcome) => {
          if (answered) return;
          answered = true;
          waiters.delete(answer);
          resolve(outcome);
        };
        if (view.signal?.aborted) {
          answer({ status: "aborted" });
          return;
        }
        waiters.add(answer);
        view.signal?.addEventListener("abort", () => answer({ status: "aborted" }), { once: true });
      });
    },
    answerStop(stop) {
      stopAnswer = stop;
    },
    releaseStop(stop) {
      const answer = heldStop;
      heldStop = undefined;
      answer?.(stop);
    },
    async stop(_id, signal) {
      client.stops += 1;
      stopSignals.push(signal);
      if (!options.holdStop) return stopAnswer;
      // The transport ends a cancelled wait as a failed stop; the endpoint's late answer cannot.
      return new Promise<WorkflowStop>((resolve) => {
        heldStop = resolve;
        signal?.addEventListener(
          "abort",
          () =>
            resolve({
              ok: false,
              error: "the stop request was cancelled",
              refusal: "the endpoint did not answer the request",
            }),
          { once: true },
        );
      });
    },
    settleMonitor(outcome) {
      waiters.values().next().value?.(outcome);
    },
  };
  return client;
}

function run(
  client: WorkflowClient,
  manager = new AgentManager(),
  overrides: Partial<WorkflowRunArgs> = {},
  ports: Partial<WorkflowRunPorts> = {},
): Promise<Result> {
  return runWorkflow(
    {
      name: "audit",
      endpoint: ENDPOINT,
      definition: { name: "audit", nodes: [] },
      definitions: {},
      prompt: "Review changes",
      workspace: "/srv/checkout",
      toolCallId: "call-1",
      ...overrides,
    },
    { manager, client, nudges: neverEnrolled, ...ports },
  );
}

const neverEnrolled: NudgeEnrollment = { enrollForNudge: () => {} };

/**
 * The delivery owner as a run sees it: the one-shot gate set, recording what entered it. Like the
 * real coordinator, re-enrolling an enrolled run changes nothing.
 */
function recordingEnrollment(): { enrolled: Set<string>; nudges: NudgeEnrollment } {
  const enrolled = new Set<string>();
  return { enrolled, nudges: { enrollForNudge: (agentId) => void enrolled.add(agentId) } };
}

/** How a run addresses itself to the session: the id the surfaces and the notes carry. */
function shortId(record: AgentRecord): string {
  return record.id.slice(0, SHORT_ID_LENGTH);
}

const checkLater = (id: string): string => `Check it later with AgentStatus using id ${id}.`;

function text(result: Result): string {
  return result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");
}

/** What an update paints: the progress snapshot the details carry, then the outcome text. */
function painted(update: Result): string {
  const progress = (update.details?.progress as string[] | undefined) ?? [];
  return [...progress, ...text(update).split("\n")].filter((line) => line !== "").join("\n");
}

/** The view lines a run published, in order. */
function showPublished(): { views: string[]; publish: (update: Result) => void } {
  const views: string[] = [];
  return { views, publish: (update) => views.push(painted(update)) };
}

async function started(client: FakeClient): Promise<WorkflowView> {
  await poll(() => expect(client.views.length).toBeGreaterThan(0));
  return client.views.at(-1)!;
}

describe("a preview request", () => {
  it("reports the resolved plan and claims no run", async () => {
    const manager = new AgentManager();
    const client = fakeClient();
    const { enrolled, nudges } = recordingEnrollment();

    const result = await run(client, manager, { preview: true }, { nudges });

    expect(result.isError ?? false).toBe(false);
    // The report is the whole answer this call leaves the caller: every line it says, in the order a
    // reader meets them, and no line besides.
    expect(text(result).split("\n")).toEqual([
      'Workflow "audit" preview: no run was created.',
      "Graph: scratch-check, entry check, output check.",
      "Workspace: /srv/scratch-checkout.",
      "Node check: strategy docker_command, tools: none.",
    ]);
    // The run lifecycle is untouched: no create, no monitor, no record, no settlement notification.
    expect(client.creates).toEqual([]);
    expect(client.views).toEqual([]);
    expect(client.stops).toBe(0);
    expect(manager.listAgents()).toEqual([]);
    expect(enrolled).toEqual(new Set());
  });

  // US-38 makes only the nodes and the workspace required of a plan, so a plan naming no graph is
  // still reportable - and each name it left out is reported as absent: a blank name or a bare
  // `entry ` would claim wiring the endpoint never stated.
  it("omits the graph line when the plan names no graph", async () => {
    const client = fakeClient({
      preview: { ok: true, plan: { ...PLAN, name: null, entryNode: null, outputNode: null } },
    });

    const result = await run(client, new AgentManager(), { preview: true });

    // The report's other shape: the graph line is gone entirely, not left as `Graph: .`.
    expect(text(result).split("\n")).toEqual([
      'Workflow "audit" preview: no run was created.',
      "Workspace: /srv/scratch-checkout.",
      "Node check: strategy docker_command, tools: none.",
    ]);
  });

  it("sends the preview for the workspace the call named", async () => {
    const client = fakeClient();

    await run(client, new AgentManager(), { preview: true });

    expect(client.previews).toEqual([
      { prompt: "Review changes", definition: { name: "audit", nodes: [] }, workspace: "/srv/checkout" },
    ]);
    expect(client.creates).toEqual([]);
  });

  it("reports a refused preview as the call's error and records nothing", async () => {
    const manager = new AgentManager();
    const client = fakeClient({
      preview: { ok: false, error: "Workflow endpoint " + ENDPOINT.name + " refused the preview: no such graph" },
    });

    const result = await run(client, manager, { preview: true });

    expect(result.isError).toBe(true);
    expect(text(result)).toContain("refused the preview");
    expect(manager.listAgents()).toEqual([]);
  });

  it("previews instead of launching when the caller also asked for the background", async () => {
    const manager = new AgentManager();
    const client = fakeClient();
    const { enrolled, nudges } = recordingEnrollment();

    const result = await run(client, manager, { preview: true, runInBackground: true }, { nudges });

    expect(text(result)).toContain("docker_command");
    expect(client.creates).toEqual([]);
    expect(manager.listAgents()).toEqual([]);
    expect(enrolled).toEqual(new Set());
  });

  it("sends nothing for a preview the caller had already cancelled", async () => {
    const client = fakeClient();
    const abort = new AbortController();
    abort.abort();

    const result = await run(client, new AgentManager(), { preview: true, signal: abort.signal });

    expect(result.isError).toBe(true);
    expect(client.previews).toEqual([]);
  });
});

describe("a foreground run's record and result", () => {
  it("asks the endpoint for the run with the frozen definition and the chosen workspace", async () => {
    const client = fakeClient();

    void run(client);

    expect(client.creates).toEqual([
      { prompt: "Review changes", definition: { name: "audit", nodes: [] }, workspace: "/srv/checkout" },
    ]);
  });

  it("asks for a run with no workspace when the caller named no path", async () => {
    const client = fakeClient();

    void run(client, new AgentManager(), { workspace: undefined });

    expect(client.creates).toEqual([{ prompt: "Review changes", definition: { name: "audit", nodes: [] } }]);
  });

  it("freezes the original prompt on the run record", async () => {
    const manager = new AgentManager();
    const client = fakeClient();
    const prompt = "Review the diff, then summarise";

    const pending = run(client, manager, { prompt });
    await started(client);
    client.settleMonitor({ status: "completed", result: DECLARED });
    await pending;

    expect(manager.listAgents()[0]!.workflow?.prompt).toBe(prompt);
  });

  it("settles with the server's terminal result, beside the progress the stream carried", async () => {
    const manager = new AgentManager();
    const client = fakeClient();
    const shown = showPublished();

    const pending = run(client, manager, { onUpdate: shown.publish });
    const view = await started(client);
    view.onUpdate([{ type: "node-status", node: "analysis", status: "completed" }]);
    client.settleMonitor({ status: "completed", result: DECLARED });

    const result = await pending;

    expect(text(result)).toBe("The declared output");
    expect(result.isError ?? false).toBe(false);
    expect(result.details?.agentId).toBeTypeOf("string");
    const record = manager.listAgents()[0];
    expect(record.lifecycle.status).toBe("completed");
    expect(record.result).toBe("The declared output");
    expect(record.error).toBeUndefined();
    expect(record.workflow).toEqual({
      name: "audit",
      prompt: "Review changes",
      remoteId: REMOTE_ID,
      progress: ["\u2713 analysis completed"],
      items: [{ type: "node-status", node: "analysis", status: "completed" }],
    });
    expect(shown.views.at(-1)).toBe("✓ analysis completed\nThe declared output");
  });

  // The record's URL copy is what the widget, the running-agents menu, the conversation viewer and
  // the details export show, and none of them holds this run's publisher: it is written already
  // safe, as one display value shared with the fault text (US-35). A prefix that carries the run's
  // credential never reaches here - resolution refuses that configuration outright.
  it("records a prefix that carries no credential whole in its display copy", async () => {
    const prefixed = "http://127.0.0.1:4100/gateway/v1";
    const manager = new AgentManager();
    const client = fakeClient();
    const pending = run(client, manager, { endpoint: mintEndpoint(prefixed, KEY) });
    await started(client);
    client.settleMonitor({ status: "completed", result: DECLARED });
    await pending;

    const record = manager.listAgents()[0];
    expect(record.display.description).toBe(prefixed);
    expect(JSON.stringify(record)).not.toContain(KEY);
  });

  it("settles a failed run as an error record carrying the endpoint's reason", async () => {
    const manager = new AgentManager();
    const client = fakeClient();

    const pending = run(client, manager);
    await started(client);
    client.settleMonitor({ status: "failed", error: "validator rejected the diff" });

    const result = await pending;

    expect(result.isError).toBe(true);
    expect(text(result)).toContain("validator rejected the diff");
    const record = manager.listAgents()[0];
    expect(record.lifecycle.status).toBe("error");
    expect(record.error).toBe(`Workflow run failed: validator rejected the diff (workflow_id ${REMOTE_ID})`);
    expect(record.result).toBeUndefined();
  });

  it("keeps the endpoint's key out of the reason a failed run answers and records", async () => {
    const manager = new AgentManager();
    const client = fakeClient();

    const pending = run(client, manager, { endpoint: WITH_KEY });
    await started(client);
    client.settleMonitor({ status: "failed", error: `Node died holding ${KEY}` });

    const result = await pending;

    expect(text(result)).toContain("Node died holding [redacted]");
    expect(text(result)).not.toContain(KEY);
    expect(manager.listAgents()[0].error).not.toContain(KEY);
  });

  // The keys the marker itself spells are the ones a run can carry whose bytes a published marker
  // contains, so the reason a failed run answers has to keep the marker's own spelling rather than
  // garble it, whichever copy the scan met first. A key that re-spells the marker never gets here - the
  // endpoint resolver refuses it - and public-text.test.ts keeps what the scan would publish for one.
  for (const [key, reason, published] of [
    ["red", "value=[redacted]red&done", "value=[redacted][redacted]&done"],
    ["ted", "credential value [redacted] refused", "credential value [redacted] refused"],
  ] as const) {
    it(`keeps the marker whole in the reason a failed run answers for the key ${JSON.stringify(key)}`, async () => {
      const manager = new AgentManager();
      const client = fakeClient();

      const pending = run(client, manager, { endpoint: mintEndpoint("http://127.0.0.1:4100", key) });
      await started(client);
      client.settleMonitor({ status: "failed", error: reason });

      const result = await pending;

      expect(text(result)).toBe(`Workflow run failed: ${published} (workflow_id ${REMOTE_ID})`);
      expect(manager.listAgents()[0].error).toBe(`Workflow run failed: ${published} (workflow_id ${REMOTE_ID})`);
    });
  }

  it("keeps the endpoint's key out of the terminal result it answers and records", async () => {
    const manager = new AgentManager();
    const client = fakeClient();

    const pending = run(client, manager, { endpoint: WITH_KEY });
    await started(client);
    client.settleMonitor({
      status: "completed",
      result: { text: `echo of ${KEY}`, termination_reason: "final_answer" },
    });

    const result = await pending;

    expect(text(result)).toBe("echo of [redacted]");
    expect(manager.listAgents()[0].result).toBe("echo of [redacted]");
  });

  it("keeps the endpoint's key out of the progress lines it publishes", async () => {
    const client = fakeClient();
    const shown = showPublished();

    const pending = run(client, new AgentManager(), { endpoint: WITH_KEY, onUpdate: shown.publish });
    const view = await started(client);
    view.onUpdate([{ type: "text", node: "analysis", text: `echo of ${KEY}` }]);
    client.settleMonitor({ status: "completed", result: null });

    await pending;

    expect(shown.views.join("\n")).toContain("echo of [redacted]");
    expect(shown.views.join("\n")).not.toContain(KEY);
  });

  it("keeps the endpoint's key out of the refusal a failed stop hands back", async () => {
    const client = fakeClient({ stop: { ok: false, error: `Refused: ${KEY}`, refusal: `Refused: ${KEY}` } });
    const abort = new AbortController();

    const pending = run(client, new AgentManager(), { endpoint: WITH_KEY, signal: abort.signal });
    await started(client);
    abort.abort();

    const result = await pending;

    expect(text(result)).toContain("stop failed - Refused: [redacted]");
    expect(text(result)).not.toContain(KEY);
  });

  it("keeps the endpoint's key out of the refusal a rejected create answers with", async () => {
    const client = fakeClient({ create: { ok: false, error: `Rejected: ${KEY} is not allowed` } });

    const result = await run(client, new AgentManager(), { endpoint: WITH_KEY });

    expect(result.isError).toBe(true);
    expect(text(result)).toBe("Rejected: [redacted] is not allowed");
  });

  it("settles an interrupted run as an error record keeping the endpoint's reason", async () => {
    const manager = new AgentManager();
    const client = fakeClient();

    const pending = run(client, manager);
    await started(client);
    client.settleMonitor({ status: "interrupted", error: "the journal was never written" });

    const result = await pending;

    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/interrupt/i);
    expect(text(result)).toContain("the journal was never written");
    const record = manager.listAgents()[0];
    expect(record.lifecycle.status).toBe("error");
    expect(record.error).toBe(`Workflow run was interrupted: the journal was never written (workflow_id ${REMOTE_ID})`);
    expect(record.result).toBeUndefined();
  });

  it("hands back an unknown-state note and keeps watching, leaving the record running", async () => {
    const manager = new AgentManager();
    const client = fakeClient();

    const pending = run(client, manager);
    await started(client);
    client.settleMonitor({ status: "degraded", observations: 5 });

    const result = await pending;

    expect(result.isError ?? false).toBe(false);
    expect(text(result)).toContain(
      "its state is unknown after 5 observations; nothing was stopped, and observation was handed back.",
    );
    expect(manager.listAgents()[0].lifecycle.status).toBe("running");
    // Observation carried on: the next wait belongs to the same run.
    await poll(() => expect(client.views).toHaveLength(2));
  });

  it("never creates anything for a call that was already interrupted", async () => {
    const client = fakeClient();
    const abort = new AbortController();
    abort.abort();

    const result = await run(client, new AgentManager(), { signal: abort.signal });

    expect(client.creates).toEqual([]);
    expect(result.isError).toBe(true);
    expect(text(result)).toMatch(/cancel|abort|interrupt/i);
  });

  it("sends nothing and records nothing when the endpoint refuses the run", async () => {
    const manager = new AgentManager();
    const client = fakeClient({ create: { ok: false, error: "endpoint rejected the run: HTTP 422: no prompt" } });

    const result = await run(client, manager);

    expect(result.isError).toBe(true);
    expect(text(result)).toContain("HTTP 422");
    expect(manager.listAgents()).toEqual([]);
  });

  it("stops the run whose create answer arrived after the interrupt", async () => {
    const client = fakeClient();
    const abort = new AbortController();

    const pending = run(client, new AgentManager(), { signal: abort.signal });
    abort.abort();

    const result = await pending;

    expect(client.stops).toBe(1);
    expect(text(result)).toMatch(/stopp/i);
  });

  it("registers, watches and stops nothing when the session ends while create is in flight", async () => {
    const manager = new AgentManager();
    const client = fakeClient({ holdCreate: true });
    const shown = showPublished();

    const pending = run(client, manager, { onUpdate: shown.publish });
    await poll(() => expect(client.creates).toHaveLength(1));

    await manager.dispose();
    client.releaseCreate();

    const result = await pending;

    expect(text(result)).toMatch(/shut ?down|session/i);
    expect(result.details.agentId, "a run the session never owned left no record behind").toBeUndefined();
    expect(manager.listAgents()).toEqual([]);
    expect(client.views, "a run the session never owned is never observed").toEqual([]);
    expect(client.stops, "US-30: shutdown never stops the remote run").toBe(0);
    expect(shown.views, "nothing is published into a session that is gone").toEqual([]);
  });
});

describe("stopping a foreground run", () => {
  it("settles stopped on the acknowledged stop, keeping the partial view", async () => {
    const manager = new AgentManager();
    const client = fakeClient();
    const shown = showPublished();
    const abort = new AbortController();

    const pending = run(client, manager, { onUpdate: shown.publish, signal: abort.signal });
    const view = await started(client);
    view.onUpdate([{ type: "text", node: "analysis", text: "Inspecting the repository" }]);

    abort.abort();

    const result = await pending;

    expect(client.stops).toBe(1);
    expect(text(result)).toMatch(/stopp/i);
    expect(manager.listAgents()[0].lifecycle.status).toBe("stopped");
    expect(shown.views.at(-1)).toBe(
      "  Inspecting the repository\n" +
        "Workflow run stopped: the endpoint acknowledged the stop and sent no terminal result.",
    );
  });

  it("reconciles an already-finished run through the endpoint's answer, not a stopped label", async () => {
    const manager = new AgentManager();
    const client = fakeClient({ stop: { ok: true, status: "already_finished" } });
    const abort = new AbortController();

    const pending = run(client, manager, { signal: abort.signal });
    await started(client);

    abort.abort();
    await poll(() => expect(client.stops).toBe(1));
    await poll(() => expect(client.views).toHaveLength(2));
    client.settleMonitor({ status: "failed", error: "Runner lost its lease" });

    const result = await pending;

    expect(result.isError).toBe(true);
    expect(text(result)).toContain("Runner lost its lease");
    expect(manager.listAgents()[0].lifecycle.status).toBe("error");
    expect(client.stops).toBe(1);
  });

  it("reports a refused stop as failed and leaves the record running", async () => {
    const manager = new AgentManager();
    const client = fakeClient({
      stop: {
        ok: false,
        error: "The endpoint refused the stop request.",
        refusal: "HTTP 409: workflow is not running",
      },
    });
    const abort = new AbortController();

    const pending = run(client, manager, { signal: abort.signal });
    await started(client);

    abort.abort();

    const result = await pending;

    expect(text(result)).toMatch(/stop failed/i);
    expect(text(result), "a refused stop quotes the endpoint's own refusal").toContain(
      "HTTP 409: workflow is not running",
    );
    expect(text(result), "a refusal the endpoint answered with 409 supplies no run state to publish").not.toMatch(
      /running remotely/i,
    );
    expect(text(result)).not.toMatch(/unknown/i);
    expect(manager.listAgents()[0].lifecycle.status).toBe("running");
    await poll(() => expect(client.views).toHaveLength(2));
  });

  it("ends with the session, leaving the remote run alone", async () => {
    const manager = new AgentManager();
    const client = fakeClient();

    const pending = run(client, manager);
    await started(client);

    await manager.dispose();

    expect(text(await pending)).toMatch(/shutdown|session/i);
    expect(client.stops).toBe(0);
  });

  it("ignores an interrupt that arrives after the run settled", async () => {
    const client = fakeClient();
    const abort = new AbortController();

    const pending = run(client, new AgentManager(), { signal: abort.signal });
    await started(client);
    client.settleMonitor({ status: "completed", result: DECLARED });
    await pending;

    abort.abort();
    await Promise.resolve();

    expect(client.stops).toBe(0);
  });

  it("ignores an interrupt that arrives after a failed stop handed the call back", async () => {
    const manager = new AgentManager();
    const client = fakeClient({
      stop: {
        ok: false,
        error: "The endpoint refused the stop request.",
        refusal: "HTTP 409: workflow is not running",
      },
    });
    const abort = new AbortController();

    const pending = run(client, manager, { signal: abort.signal });
    await started(client);
    const record = manager.listAgents()[0]!;

    expect(manager.abort(record.id, "user"), "the stop request reaches the endpoint").toBe(true);
    const result = await pending;

    expect(text(result)).toMatch(/stop failed/i);
    expect(client.stops).toBe(1);

    abort.abort();
    await poll(() => expect(client.views).toHaveLength(2));

    expect(client.stops, "a run the call handed back is no longer the caller's to stop").toBe(1);
    expect(record.lifecycle.status).toBe("running");

    client.answerStop({ ok: true, status: "stopped" });
    expect(manager.abort(record.id, "user"), "an explicit retry still reaches the endpoint").toBe(true);
    await poll(() => expect(record.lifecycle.status).toBe("stopped"));

    expect(client.stops).toBe(2);
  });

  it("ignores an interrupt that arrives after the run was handed back", async () => {
    const manager = new AgentManager();
    const client = fakeClient();
    const abort = new AbortController();

    const pending = run(client, manager, { signal: abort.signal });
    await started(client);
    client.settleMonitor({ status: "degraded", observations: 5 });
    await pending;

    abort.abort();
    await poll(() => expect(client.views).toHaveLength(2));

    expect(client.stops, "a run the call handed back is no longer the caller's to stop").toBe(0);
    expect(manager.listAgents()[0]!.lifecycle.status).toBe("running");
  });
});

describe("the live view", () => {
  it("paints each connection's whole view rather than the lines it has seen so far", async () => {
    const manager = new AgentManager();
    const client = fakeClient();
    const shown = showPublished();

    const pending = run(client, manager, { onUpdate: shown.publish });
    const first = await started(client);
    first.onUpdate([
      { type: "node-status", node: "analysis", status: "dispatched" },
      { type: "text", node: "analysis", text: "Inspecting the repository" },
    ]);
    // The wait ends without an outcome, so the next one belongs to the same run and receives the
    // journal replayed from the start, with the status this node reached since.
    client.settleMonitor({ status: "degraded", observations: 5 });
    await pending;
    await poll(() => expect(client.views).toHaveLength(2));
    client.views[1]!.onUpdate([
      { type: "node-status", node: "analysis", status: "completed" },
      { type: "text", node: "analysis", text: "Inspecting the repository" },
    ]);
    client.settleMonitor({ status: "completed", result: DECLARED });
    await poll(() => expect(manager.listAgents()[0]!.lifecycle.status).toBe("completed"));

    for (const view of shown.views) {
      expect(
        view.split("\n").filter((line) => line.includes("analysis")),
        "the published view shows one status line for the node",
      ).toHaveLength(1);
    }
    // The later view belongs to the record, not to the call that already returned: Pi accepts no
    // update once execute is over, and the row repaints by reading the record.
    expect(shown.views.at(-1)).toBe("analysis dispatched\n  Inspecting the repository");
    expect(manager.listAgents()[0]!.workflow?.progress).toEqual([
      "\u2713 analysis completed",
      "  Inspecting the repository",
    ]);
  });

  it("keeps the items the stream produced on the record, so the details view gets each entry's node and state", async () => {
    const manager = new AgentManager();
    const client = fakeClient();

    const pending = run(client, manager);
    const view = await started(client);
    view.onUpdate([
      { type: "node-status", node: "analysis", status: "dispatched" },
      { type: "activity", node: "analysis", activity: "read_file" },
      { type: "text", node: null, text: "Inspecting the repository" },
    ]);

    expect(manager.listAgents()[0]!.workflow?.items).toEqual([
      { type: "node-status", node: "analysis", status: "dispatched" },
      { type: "activity", node: "analysis", activity: "read_file" },
      { type: "text", node: null, text: "Inspecting the repository" },
    ]);
    client.settleMonitor({ status: "completed", result: DECLARED });
    await pending;
  });

  it("keeps a call's section keys on the record, so the details view can still gather the visits inside it", async () => {
    const manager = new AgentManager();
    const client = fakeClient();

    const pending = run(client, manager);
    const view = await started(client);
    view.onUpdate([
      { type: "node-status", node: "build", status: "completed", sectionId: 0 },
      { type: "node-status", node: "build.review", status: "completed", section: 0 },
      { type: "text", node: "build.review", text: "Inspecting the repository", section: 0 },
    ]);

    // The view the sanitizer hands the record is what its details view reads: keys dropped here would
    // silently flatten a composed run back into one flat list of nodes.
    expect(manager.listAgents()[0]!.workflow?.items).toEqual([
      { type: "node-status", node: "build", status: "completed", sectionId: 0 },
      { type: "node-status", node: "build.review", status: "completed", section: 0 },
      { type: "text", node: "build.review", text: "Inspecting the repository", section: 0 },
    ]);
    client.settleMonitor({ status: "completed", result: DECLARED });
    await pending;
  });

  it("keeps the endpoint's key and its control sequences out of the items it keeps", async () => {
    const manager = new AgentManager();
    const client = fakeClient();

    const pending = run(client, manager, { endpoint: WITH_KEY });
    const view = await started(client);
    view.onUpdate([
      {
        type: "node-status",
        node: `node-${KEY}`,
        status: "dispatched",
        summary: `echo ${KEY}\u001b[?25l`,
      },
      {
        type: "activity",
        node: "analysis",
        activity: `read\u001b[?25l_file`,
        args: { path: "src/index.ts", nested: [{ [KEY]: `echo ${KEY}\u001b[?25l`, limit: 0 }] },
      },
      { type: "text", node: "analysis", text: `echo of ${KEY}` },
      {
        type: "edge",
        node: null,
        from: `analysis-${KEY}`,
        to: "report",
        condition: { predicate: `gate\u001b[?25l_failed`, gate: `analysis-${KEY}`, matched: true },
      },
    ]);

    expect(manager.listAgents()[0]!.workflow?.items).toEqual([
      {
        type: "node-status",
        node: "node-[redacted]",
        status: "dispatched",
        summary: "echo [redacted]",
      },
      {
        type: "activity",
        node: "analysis",
        activity: "read_file",
        args: { path: "src/index.ts", nested: [{ "[redacted]": "echo [redacted]", limit: 0 }] },
      },
      { type: "text", node: "analysis", text: "echo of [redacted]" },
      {
        type: "edge",
        node: null,
        from: "analysis-[redacted]",
        to: "report",
        condition: { predicate: "gate_failed", gate: "analysis-[redacted]", matched: true },
      },
    ]);
    expect(manager.listAgents()[0]!.workflow?.progress?.find((line) => line.includes("read_file"))).toBe(
      "  analysis tool read_file",
    );
    client.settleMonitor({ status: "completed", result: DECLARED });
    await pending;
  });

  it("keeps the last snapshot on the settled record, so a run can be opened after it ended", async () => {
    const manager = new AgentManager();
    const client = fakeClient();

    const pending = run(client, manager);
    const view = await started(client);
    view.onUpdate([
      { type: "node-status", node: "analysis", status: "completed" },
      { type: "text", node: "analysis", text: "Inspecting the repository" },
    ]);
    client.settleMonitor({ status: "completed", result: DECLARED });

    await pending;

    expect(manager.listAgents()[0]!.lifecycle.status).toBe("completed");
    expect(manager.listAgents()[0]!.workflow?.items).toEqual([
      { type: "node-status", node: "analysis", status: "completed" },
      { type: "text", node: "analysis", text: "Inspecting the repository" },
    ]);
  });

  it("tells a watcher each snapshot it publishes, and the settlement it ends on", async () => {
    const manager = new AgentManager();
    const client = fakeClient();

    const pending = run(client, manager);
    const view = await started(client);
    const record = manager.listAgents()[0]!;
    const seen: string[] = [];
    record.execution.watchSnapshot!(() => seen.push(record.lifecycle.status));

    view.onUpdate([{ type: "node-status", node: "analysis", status: "dispatched" }]);

    expect(seen).toEqual(["running"]);

    client.settleMonitor({ status: "completed", result: DECLARED });
    await pending;

    expect(seen, "an open view is told the run it shows has settled").toEqual(["running", "completed"]);
  });

  it("tells a watcher each snapshot a detached run publishes", async () => {
    const manager = new AgentManager();
    const client = fakeClient();

    await run(client, manager, { runInBackground: true });
    const record = manager.listAgents()[0]!;
    const seen: number[] = [];
    record.execution.watchSnapshot!(() => seen.push(record.workflow!.progress?.length ?? 0));

    const view = await started(client);
    view.onUpdate([{ type: "node-status", node: "analysis", status: "dispatched" }]);
    view.onUpdate([
      { type: "node-status", node: "analysis", status: "completed" },
      { type: "text", node: "analysis", text: "Inspected 12 files" },
    ]);

    expect(seen).toEqual([1, 2]);
    client.settleMonitor({ status: "completed", result: DECLARED });
  });

  it("tells a watcher nothing once it has left", async () => {
    const manager = new AgentManager();
    const client = fakeClient();

    const pending = run(client, manager);
    const view = await started(client);
    const record = manager.listAgents()[0]!;
    const seen = vi.fn();
    const leave = record.execution.watchSnapshot!(seen);

    view.onUpdate([{ type: "node-status", node: "analysis", status: "dispatched" }]);
    leave();
    view.onUpdate([{ type: "node-status", node: "analysis", status: "completed" }]);

    expect(seen).toHaveBeenCalledTimes(1);
    client.settleMonitor({ status: "completed", result: DECLARED });
    await pending;
  });
});

describe("observation health on the record", () => {
  /** A run driven to a degraded hand-back, with the record and the second waiter in hand. */
  async function handedBack(manager: AgentManager, client: FakeClient) {
    const pending = run(client, manager);
    const first = await started(client);
    first.onUpdate([{ type: "text", node: "analysis", text: "Inspecting the repository" }]);
    client.settleMonitor({ status: "degraded", observations: 5 });
    const result = await pending;
    await poll(() => expect(client.views).toHaveLength(2));
    return { result, record: manager.listAgents()[0]!, next: client.views[1]! };
  }

  it("keeps the connection's latest progress on the record as well as in the call", async () => {
    const manager = new AgentManager();
    const client = fakeClient();

    const pending = run(client, manager);
    const view = await started(client);
    view.onUpdate([
      { type: "node-status", node: "analysis", status: "dispatched" },
      { type: "text", node: "analysis", text: "Inspecting the repository" },
    ]);

    expect(manager.listAgents()[0]!.workflow?.progress).toEqual(["analysis dispatched", "  Inspecting the repository"]);
    client.settleMonitor({ status: "completed", result: DECLARED });
    await pending;
  });

  it("hands the unknown-state note to the record and leaves the run running and stoppable", async () => {
    const manager = new AgentManager();
    const client = fakeClient();

    const { result, record } = await handedBack(manager, client);

    expect(result.isError ?? false).toBe(false);
    expect(record.lifecycle.status).toBe("running");
    expect(record.workflow?.note).toContain(
      "its state is unknown after 5 observations; nothing was stopped, and observation was handed back.",
    );
    expect(manager.abort(record.id, "user"), "the handed-back run is still this session's to stop").toBe(true);
    await poll(() => expect(client.stops).toBe(1));
  });

  it("clears the unknown-state note when an authoritative read lands running", async () => {
    const manager = new AgentManager();
    const client = fakeClient();

    const { record, next } = await handedBack(manager, client);

    next.onRead?.("running");

    expect(record.workflow?.note).toBeUndefined();
    expect(record.lifecycle.status).toBe("running");
  });

  it("keeps the stop-failed note through an authoritative running read", async () => {
    const manager = new AgentManager();
    const client = fakeClient({
      stop: {
        ok: false,
        error: "The endpoint refused the stop request.",
        refusal: "HTTP 409: workflow is not running",
      },
    });
    const abort = new AbortController();

    const pending = run(client, manager, { signal: abort.signal });
    await started(client);
    abort.abort();
    await pending;
    await poll(() => expect(client.views).toHaveLength(2));
    const record = manager.listAgents()[0]!;

    client.views[1]!.onRead?.("running");

    expect(record.workflow?.note).toMatch(/stop failed/i);
    expect(record.lifecycle.status).toBe("running");
  });

  it("keeps updating the record after the waiter is gone, and never re-labels the run", async () => {
    const manager = new AgentManager();
    const client = fakeClient();

    const { record, next } = await handedBack(manager, client);

    next.onUpdate([{ type: "node-status", node: "analysis", status: "completed" }]);
    expect(record.workflow?.progress).toEqual(["\u2713 analysis completed"]);

    client.settleMonitor({ status: "completed", result: DECLARED });
    await expect(record.execution.promise!).resolves.toBe("The declared output");
    expect(record.lifecycle.status).toBe("completed");
    expect(record.workflow?.note).toBeUndefined();
  });
});

describe("one settlement decider", () => {
  it("settles stopped exactly once from the ack when the in-flight read was cancelled", async () => {
    const manager = new AgentManager();
    const client = fakeClient();
    const abort = new AbortController();

    const pending = run(client, manager, { signal: abort.signal });
    await started(client);
    abort.abort();

    const result = await pending;
    const record = manager.listAgents()[0]!;

    expect(text(result)).toMatch(/acknowledged the stop/i);
    expect(record.lifecycle.status).toBe("stopped");
    expect(record.execution.settlementCount).toBe(1);
    await expect(record.execution.promise!).resolves.toMatch(/acknowledged the stop/i);
  });

  it("leaves a settled terminal record inert against a later stop request", async () => {
    const manager = new AgentManager();
    const client = fakeClient();

    const pending = run(client, manager);
    await started(client);
    client.settleMonitor({ status: "completed", result: DECLARED });
    const result = await pending;
    const record = manager.listAgents()[0]!;

    const stopped = manager.abort(record.id, "user");

    expect(stopped, "a settled run answers for itself; the stop request is inert").toBe(false);
    expect(record.lifecycle.status).toBe("completed");
    expect(record.result).toBe("The declared output");
    expect(text(result)).toBe("The declared output");
    expect(client.stops).toBe(0);
  });
});

describe("shutdown releases without publishing", () => {
  // Pi awaits the aborted turn before it emits `session_shutdown`, so a bound run has already
  // settled from its own stop acknowledgement by then: shutdown finds a settled record and must
  // leave it alone and send nothing.
  it("sends nothing and writes nothing when the teardown's abort settled the run first", async () => {
    const manager = new AgentManager();
    const client = fakeClient();
    const shown = showPublished();
    const abort = new AbortController();

    const pending = run(client, manager, { onUpdate: shown.publish, signal: abort.signal });
    await started(client);
    abort.abort();
    const result = await pending;
    const record = manager.listAgents()[0]!;
    const settled = {
      status: record.lifecycle.status,
      completedAt: record.lifecycle.completedAt,
      stoppedBy: record.lifecycle.stoppedBy,
      result: record.result,
      workflow: structuredClone(record.workflow ?? null),
    };
    const views = [...shown.views];

    await manager.dispose();
    await Promise.resolve();

    expect(text(result)).toMatch(/acknowledged the stop/i);
    expect(client.stops, "the abort's stop is the only stop this run ever sends").toBe(1);
    expect(record.lifecycle.status).toBe(settled.status);
    expect(record.lifecycle.completedAt, "shutdown rewrites no end time").toBe(settled.completedAt);
    expect(record.lifecycle.stoppedBy, "shutdown rewrites no stop initiator").toBe(settled.stoppedBy);
    expect(record.result).toBe(settled.result);
    expect(record.workflow).toEqual(settled.workflow);
    expect(record.execution.settlementCount).toBe(1);
    expect(shown.views, "shutdown publishes nothing into a session that is gone").toEqual(views);
  });

  it("releases the watched run with a note that asserts nothing about a stop", async () => {
    const manager = new AgentManager();
    const client = fakeClient();
    const shown = showPublished();

    const pending = run(client, manager, { onUpdate: shown.publish });
    await started(client);
    const record = manager.listAgents()[0]!;

    await manager.dispose();

    const result = await pending;
    expect(text(result)).toMatch(/no longer watched.*(?:outcome|state).*unknown/i);
    expect(text(result)).not.toMatch(/left running remotely|nothing was stopped|was not stopped/i);
    expect(record.lifecycle.status, "shutdown is not a settlement").toBe("running");
    expect(shown.views, "nothing is published into a session that is gone").toEqual([]);
    await expectGatePending(record.execution.promise!, "the release came from the note, not the gate");
  });

  it("releases the run whose stop is in flight and applies nothing that arrives after", async () => {
    const manager = new AgentManager();
    const client = fakeClient({ holdStop: true });
    const shown = showPublished();
    const abort = new AbortController();

    const pending = run(client, manager, { onUpdate: shown.publish, signal: abort.signal });
    await started(client);
    const record = manager.listAgents()[0]!;
    manager.abort(record.id, "user");
    await poll(() => expect(client.stopSignals).toHaveLength(1));
    const stopSignal = client.stopSignals[0]!;

    await manager.dispose();

    const result = await pending;
    expect(text(result)).toMatch(/no longer watched.*(?:outcome|state).*unknown/i);
    expect(stopSignal.aborted, "the in-flight stop's local wait is cancelled with the session").toBe(true);
    client.releaseStop({ ok: true, status: "stopped" });
    await Promise.resolve();
    expect(record.lifecycle.status).toBe("running");
    expect(shown.views).toEqual([]);
    expect(client.stops, "shutdown sends no second stop").toBe(1);
  });
});

/** Assert the call has not returned: a bare race arm would win before a returned call's reaction. */
async function stillWaiting(pending: Promise<Result>, reason: string): Promise<void> {
  const state = await Promise.race([
    pending.then(() => "returned"),
    new Promise<string>((resolve) => setTimeout(resolve, 0, "waiting")),
  ]);
  expect(state, reason).toBe("waiting");
}

describe("a background launch", () => {
  it("answers with the run's own id the moment the endpoint admits it", async () => {
    const manager = new AgentManager();
    const client = fakeClient();

    const launched = await run(client, manager, { runInBackground: true });

    const record = manager.listAgents()[0]!;
    expect(launched.isError ?? false).toBe(false);
    expect(launched.details?.agentId).toBe(record.id);
    expect(text(launched)).toContain(shortId(record));
    expect(text(launched), "the server's own id is how a person reads the run on the endpoint").toContain(REMOTE_ID);
    expect(text(launched), "the launch routes the caller the way every note does").toContain(
      checkLater(shortId(record)),
    );
    expect(text(launched)).toMatch(/running/i);
    expect(record.lifecycle.status, "the launch answers long before the run does").toBe("running");
    // The launch never waits: observation of the run carries on after the call returned.
    await poll(() => expect(client.views).toHaveLength(1));
  });

  it("enrols the run for its notification before observation begins", async () => {
    const { enrolled, nudges } = recordingEnrollment();
    const enrolledAtObservation: number[] = [];
    const client = fakeClient({ monitorBegun: () => enrolledAtObservation.push(enrolled.size) });

    await run(client, new AgentManager(), { runInBackground: true }, { nudges });

    expect(enrolled).toHaveLength(1);
    expect(enrolledAtObservation, "the settlement must find an enrolled run").toEqual([1]);
  });

  it("records the launch posture only for a run launched detached", async () => {
    const manager = new AgentManager();

    const launched = await run(fakeClient(), manager, { runInBackground: true });
    void run(fakeClient(), manager);
    await poll(() => expect(manager.listAgents()).toHaveLength(2));

    const detached = manager.getRecord(String(launched.details?.agentId))!;
    expect(detached.display.invocation).toEqual({ runInBackground: true });
    const waited = manager.listAgents().find((record) => record.id !== detached.id)!;
    expect(waited.display.invocation, "a run the call waits for carries no launch posture").toBeUndefined();
  });

  it("sends no stop for the run whose launching turn was interrupted", async () => {
    const manager = new AgentManager();
    const client = fakeClient();
    const abort = new AbortController();

    await run(client, manager, { runInBackground: true, signal: abort.signal });
    abort.abort();
    await Promise.resolve();

    expect(client.stops, "a background run is never bound to the turn that launched it").toBe(0);
    expect(manager.listAgents()[0]!.lifecycle.status).toBe("running");
  });

  it("never enrols a run whose settlement the call answered", async () => {
    const { enrolled, nudges } = recordingEnrollment();
    const client = fakeClient();

    const pending = run(client, new AgentManager(), {}, { nudges });
    await started(client);
    client.settleMonitor({ status: "completed", result: DECLARED });

    await pending;

    expect([...enrolled], "the caller holds the outcome, so nobody else is told").toEqual([]);
  });

  it("releases a watched run at shutdown without enrolling it", async () => {
    const { enrolled, nudges } = recordingEnrollment();
    const client = fakeClient();
    const manager = new AgentManager();

    const pending = run(client, manager, {}, { nudges });
    await started(client);
    await manager.dispose();

    await pending;

    expect([...enrolled], "teardown never queues a notification for a session that is gone").toEqual([]);
    expect(client.stops).toBe(0);
  });
});

describe("repainting a record whose waiter is gone", () => {
  /** A launched background run: its record, the manager's repaint notices and the tool updates. */
  async function launched() {
    const manager = new AgentManager();
    const touched: string[] = [];
    manager.setOnRecordTouched((record) => void touched.push(record.id));
    const paints: Result[] = [];
    const client = fakeClient();

    const launchedRun = await run(client, manager, {
      runInBackground: true,
      onUpdate: (update) => void paints.push(update as Result),
    });
    const view = await started(client);
    return { manager, client, touched, paints, view, launched: launchedRun };
  }

  it("forwards no tool update to a call that already returned", async () => {
    const { paints, view, client, manager } = await launched();
    const atLaunch = [...paints];

    view.onUpdate([{ type: "node-status", node: "analysis", status: "completed" }]);
    client.settleMonitor({ status: "completed", result: DECLARED });
    await poll(() => expect(manager.listAgents()[0]!.lifecycle.status).toBe("completed"));

    expect(paints, "Pi accepts no update once execute has returned").toEqual(atLaunch);
  });

  it("repaints on a progress write, a note write and a note clear, with settlement held off", async () => {
    const { manager, client, touched, view } = await launched();
    const record = manager.listAgents()[0]!;

    view.onUpdate([{ type: "node-status", node: "analysis", status: "completed" }]);
    expect(touched).toEqual([record.id]);

    client.settleMonitor({ status: "degraded", observations: 5 });
    await poll(() => expect(record.workflow?.note).toBeDefined());
    expect(touched).toHaveLength(2);

    view.onRead?.("running");
    expect(record.workflow?.note).toBeUndefined();
    expect(touched, "a cleared note is the change the row most needs").toHaveLength(3);
    expect(record.lifecycle.status, "nothing settled on any of these writes").toBe("running");
  });
});

describe("the note a hand-back leaves", () => {
  it("hands the caller the two lines that send it off, and puts the same text on the record", async () => {
    const manager = new AgentManager();
    const client = fakeClient();

    const pending = run(client, manager);
    await started(client);
    client.settleMonitor({ status: "degraded", observations: 5 });

    const handed = await pending;
    const id = shortId(manager.listAgents()[0]!);

    expect(text(handed)).toBe(
      `Workflow run ${id}: its state is unknown after 5 observations; ` +
        `nothing was stopped, and observation was handed back.\n${checkLater(id)}`,
    );
    expect(manager.listAgents()[0]!.workflow?.note).toBe(text(handed));
  });

  it("claims nothing was stopped only for a run that asked for no stop", async () => {
    const manager = new AgentManager();
    // The endpoint did not confirm this run's stop, so the call kept waiting; the reads that then
    // failed cannot claim nothing was stopped, because this run asked.
    const client = fakeClient({ stop: { ok: true, status: "interrupted" } });

    const pending = run(client, manager);
    await started(client);
    manager.abort(manager.listAgents()[0]!.id, "user");
    await poll(() => expect(client.stops).toBe(1));
    await poll(() => expect(client.views).toHaveLength(2));
    client.settleMonitor({ status: "degraded", observations: 6 });

    const handed = await pending;

    expect(text(handed)).toContain("observations; observation was handed back.");
    expect(text(handed)).not.toMatch(/nothing(?: more)? was stopped/i);
  });

  it("reports a refused stop in the one line the row carries", async () => {
    const manager = new AgentManager();
    const client = fakeClient({
      stop: { ok: false, error: "Workflow endpoint refused it", refusal: "HTTP 409: workflow is not running" },
    });
    const abort = new AbortController();

    const pending = run(client, manager, { signal: abort.signal });
    await started(client);
    abort.abort();

    const handed = await pending;
    const id = shortId(manager.listAgents()[0]!);

    expect(text(handed)).toBe(
      `Workflow "audit" ${id}: stop failed - HTTP 409: workflow is not running. ` +
        `Nothing was stopped, and this session has not seen the run end.\n${checkLater(id)}`,
    );
  });

  it("keeps the words of a stop diagnostic that never reached the endpoint out of the note", async () => {
    const manager = new AgentManager();
    const client = fakeClient({
      stop: {
        ok: false,
        error: `Workflow endpoint "local" (${ENDPOINT.url}) did not answer the stop request: socket hang up`,
        refusal: "the endpoint did not answer the request",
      },
    });
    const abort = new AbortController();

    const pending = run(client, manager, { signal: abort.signal });
    await started(client);
    abort.abort();

    const handed = await pending;
    const id = shortId(manager.listAgents()[0]!);

    expect(text(handed)).toBe(
      `Workflow "audit" ${id}: stop failed - the endpoint did not answer the request. ` +
        `Nothing was stopped, and this session has not seen the run end.\n${checkLater(id)}`,
    );
    expect(text(handed).split("\n"), "the state head, then the check-later line").toHaveLength(2);
    expect(claimsAStop(text(handed))).toEqual([]);
    expect(text(handed), "nothing answered, so no run state was confirmed").not.toMatch(/running remotely/i);
    expect(text(handed), "the diagnostic names the endpoint; the note quotes none of it").not.toContain(ENDPOINT.url);
  });

  it("keeps a standing stop failure ahead of a later unknown state and its recovery", async () => {
    const manager = new AgentManager();
    const client = fakeClient({
      stop: { ok: false, error: "Workflow endpoint refused it", refusal: "HTTP 409: workflow is not running" },
    });
    const abort = new AbortController();

    const pending = run(client, manager, { signal: abort.signal });
    await started(client);
    abort.abort();
    await pending;
    await poll(() => expect(client.views).toHaveLength(2));
    const record = manager.listAgents()[0]!;
    const standing = record.workflow?.note;

    client.settleMonitor({ status: "degraded", observations: 6 });
    await poll(() => expect(client.views).toHaveLength(3));
    client.views[2]!.onRead?.("running");

    expect(record.workflow?.note, "only settlement clears a standing note").toBe(standing);
    expect(record.workflow?.note).toContain("stop failed");
    expect(record.workflow?.note).not.toMatch(/unknown/i);
  });
});

describe("a parent interrupt the endpoint did not confirm", () => {
  /** A foreground call whose parent interrupt sent a stop the endpoint did not acknowledge. */
  async function interrupted(
    manager: AgentManager,
    client: FakeClient,
    nudges: NudgeEnrollment,
    options: { byHand?: boolean } = {},
  ): Promise<{ abort: AbortController; pending: Promise<Result>; record: AgentRecord }> {
    const abort = new AbortController();
    const pending = run(client, manager, { signal: abort.signal }, { nudges });
    await started(client);
    const record = manager.listAgents()[0]!;
    if (options.byHand) manager.abort(record.id, "user");
    else abort.abort();
    await poll(() => expect(client.stops).toBe(1));
    await poll(() => expect(client.views).toHaveLength(2));
    return { abort, pending, record };
  }

  it("hands the waiting call back on the read that says the run is live", async () => {
    const { nudges } = recordingEnrollment();
    const manager = new AgentManager();
    const client = fakeClient({ stop: { ok: true, status: "interrupted" } });

    const { pending, record } = await interrupted(manager, client, nudges);
    client.views[1]!.onRead?.("running");

    const handed = await pending;
    const id = shortId(record);
    expect(text(handed)).toContain(id);
    expect(text(handed)).toMatch(/still running remotely/i);
    expect(text(handed), "the outcome the caller no longer waits for arrives as a notification").toMatch(
      /notification/i,
    );
    expect(text(handed), "teardown ends the watch, so the promise is bounded by the session").toMatch(/this session/i);
    expect(text(handed), "a note may name no handle the tool would reject").not.toContain("wait_for");
    expect(text(handed).replace(/nothing was stopped/g, "")).not.toMatch(/\bstop(?:s|ped|ping)?\b/i);
    expect(record.lifecycle.status, "the run is live on the endpoint").toBe("running");
    expect(record.workflow?.note).toBe(text(handed));
    expect(record.display.invocation, "a handed-back run keeps its foreground posture").toBeUndefined();
  });

  it("hands the call back and enrols the run once, however often the read lands", async () => {
    const { enrolled, nudges } = recordingEnrollment();
    const manager = new AgentManager();
    const client = fakeClient({ stop: { ok: true, status: "interrupted" } });

    const { pending, record } = await interrupted(manager, client, nudges);
    client.views[1]!.onRead?.("running");
    const handed = await pending;

    client.views[1]!.onRead?.("running");

    expect([...enrolled], "one hand-back, one notification").toEqual([record.id]);
    expect(record.workflow?.note).toBe(text(handed));
  });

  it("stands the interrupted note against a later degraded read", async () => {
    const { nudges } = recordingEnrollment();
    const manager = new AgentManager();
    const client = fakeClient({ stop: { ok: true, status: "interrupted" } });

    const { pending, record } = await interrupted(manager, client, nudges);
    client.views[1]!.onRead?.("running");
    const handed = await pending;

    client.settleMonitor({ status: "degraded", observations: 6 });

    await poll(() => expect(record.workflow?.note).toBe(text(handed)));
  });

  it("keeps waiting for a run whose stop the caller asked for by hand", async () => {
    const { enrolled, nudges } = recordingEnrollment();
    const manager = new AgentManager();
    const client = fakeClient({ stop: { ok: true, status: "interrupted" } });

    const { pending, record } = await interrupted(manager, client, nudges, { byHand: true });
    client.views[1]!.onRead?.("running");

    await stillWaiting(pending, "a hand-requested stop of a live run never converts the wait");
    expect([...enrolled], "a run that is still waited for is never enrolled for a notification").toEqual([]);
    await expectGatePending(record.execution.promise!, "the call keeps the wait the caller asked for");
    expect(record.lifecycle.status).toBe("running");
  });

  it("hands back the call whose manual stop the interrupt overtook", async () => {
    const { enrolled, nudges } = recordingEnrollment();
    const manager = new AgentManager();
    const client = fakeClient({ holdStop: true });
    const abort = new AbortController();

    const pending = run(client, manager, { signal: abort.signal }, { nudges });
    await started(client);
    const record = manager.listAgents()[0]!;
    manager.abort(record.id, "user");
    await poll(() => expect(client.stopSignals).toHaveLength(1));
    // The parent interrupt lands while the stop request is still on the wire, and the acknowledgement
    // that finally arrives is not `stopped`: the deciding read says the run is live, so the wait
    // cannot be kept.
    abort.abort();
    client.releaseStop({ ok: true, status: "interrupted" });
    await poll(() => expect(client.views).toHaveLength(2));

    client.views[1]!.onRead?.("running");

    const handed = await pending;
    expect(text(handed)).toMatch(/still running remotely/i);
    expect(client.stops, "the in-flight stop is the only stop this run sends").toBe(1);
    expect([...enrolled]).toEqual([record.id]);
  });
});
