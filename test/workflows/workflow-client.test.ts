/**
 * workflow-client.test.ts — The WorkflowClient: one endpoint's HTTP protocol.
 *
 * Everything enters at the client and leaves through a real loopback socket serving the recorded
 * bytes (`recorded/`, see `fixtures.ts`), so a pass means the request the endpoint documents
 * arrived and the bytes it answered became the caller's result. `recorded/PROVENANCE.md` names the
 * one body there that is contract-derived rather than captured. The timing tests are the only ones
 * that take the clock away from the client: they run on fake timers, over the fetch fake or over the
 * socket with a virtual clock (`clockedLoopback`), so a pause the client owes costs no wall clock.
 */

import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { poll } from "../fixtures.js";
import {
  addressed,
  beforeEnd,
  clocked,
  clockedLoopback,
  CHUNK_MULTILINE,
  CONTROL_FRAMES,
  COMPLETED_RUN,
  createRequests,
  crlf,
  declaredOutputRead,
  deferred,
  DEFAULT_RESULT,
  DISPATCH,
  endpoint,
  errorBody,
  FAILED_RUN,
  frameOf,
  framesOf,
  PING,
  FAKED_URL,
  fakeWorkflowFetch,
  jsonResponse,
  lifecycle,
  mintEndpoint,
  progressFrame,
  readRequests,
  readState,
  recorded,
  recordedRead,
  recordedResponse,
  RECORDED,
  RECONNECT,
  REMOTE_ID,
  REPLAY_COMPLETED_STREAM,
  REPLAY_FAILED_STREAM,
  stopAck,
  stopRequests,
  streamRequests,
  wire,
  TERMINAL,
  textFrame,
  THINKING_MULTILINE,
  type EndpointOptions,
  type FrameVisit,
  type RecordedResponse,
  type TestEndpoint,
} from "./fixtures.js";
import type {
  WorkflowCreate,
  WorkflowOutcome,
  WorkflowPreview,
  WorkflowRunRequest,
  WorkflowView,
} from "../../src/workflows/workflow-client.js";
import { detailRows } from "../../src/workflows/stream-view.js";
import type { WorkflowDisplayItem } from "../../src/workflows/stream-view.js";
import {
  CAPTURED_RUN,
  MISSING_PATH,
  SCRATCH_PATH,
  wireRefusals,
  wireRequest,
  wireResponse,
  type WireKind,
} from "./repository-workflow.js";

let servers: TestEndpoint[] = [];

afterEach(async () => {
  for (const server of servers) await server.close();
  servers = [];
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function remote(options: EndpointOptions = {}): Promise<TestEndpoint> {
  const server = await endpoint(options);
  servers.push(server);
  return server;
}

async function client(url: string, apiKey?: string, fetchImpl?: typeof fetch) {
  const { createWorkflowClient } = await import("../../src/workflows/workflow-client.js");
  return createWorkflowClient(mintEndpoint(url, apiKey), fetchImpl ? { fetch: fetchImpl } : {});
}

/** The parsed Workflow file, as discovery hands it over: graph keys plus the client-owned one. */
const DEFINITION = {
  name: "audit",
  description: "Inspect a repository",
  nodes: [{ id: "analysis", params: { task_description: "{{task_description}}" } }],
  edges: [],
  entry_node: "analysis",
  endpoint: "release",
};

/** The graph the endpoint receives: the file as authored, with the client-owned `endpoint` key stripped. */
const { endpoint: _clientOwned, ...AUTHORED_GRAPH } = DEFINITION;

function request(prompt = "Review the repository", workspace: unknown = "/srv/checkout") {
  return { prompt, definition: DEFINITION, workspace };
}

/** The captured request for `kind` as this client takes it: its prompt and graph, with a chosen workspace. */
function wireRun(kind: WireKind, workspace: unknown): WorkflowRunRequest {
  const captured = wireRequest(kind);
  return { prompt: captured.prompt, definition: captured.workflow_config, workspace };
}

/** Text only the run's own record carries: it must never reach a note about a failed read. */
const PRIVATE = "the model decided to rewrite the parser";

function createBody(server: TestEndpoint): Record<string, unknown> {
  const [create] = createRequests(server);
  expect(create, "the endpoint must receive the create request").toBeDefined();
  return JSON.parse(create!.body) as Record<string, unknown>;
}

function error(run: WorkflowCreate): string {
  if (run.ok) throw new Error(`expected the create to fail, got ${JSON.stringify(run)}`);
  return run.error;
}

function previewError(preview: WorkflowPreview): string {
  if (preview.ok) throw new Error(`expected the preview to fail, got ${JSON.stringify(preview)}`);
  return preview.error;
}

// Every route is the one validated base plus its own path: joining an absolute path against a base
// re-roots at the host, which would send an authenticated request where no config named it.
describe("request routes", () => {
  it("builds all four routes under the base's path prefix", async () => {
    const socket = fakeWorkflowFetch({
      stream: (_frame, close) => close(),
      read: () => jsonResponse(200, readState()),
    });
    const run = await client("http://release.invalid:4001/gateway/workflows-v1/", undefined, socket.fetch);

    await run.create(request());
    await expect(run.monitor(REMOTE_ID, watcher().view)).resolves.toEqual({ status: "completed", result: null });
    await run.stop(REMOTE_ID);

    const base = "http://release.invalid:4001/gateway/workflows-v1";
    expect(socket.requests().map(({ method, url }) => `${method} ${url}`)).toEqual([
      `POST ${base}/api/workflows`,
      `GET ${base}/api/workflows/${REMOTE_ID}/stream`,
      `GET ${base}/api/workflows/${REMOTE_ID}`,
      `POST ${base}/api/workflows/${REMOTE_ID}/stop`,
    ]);
  });
});

// A fault names the base the run was sent to - the same value the run's record carries, through the
// publisher - and never the credential configured beside it (US-35, US-21).
describe("the URL a fault names", () => {
  it("names the whole base the run was sent to", async () => {
    const path = "/gateway/v1";
    const key = "example-private-key";
    const server = await remote({ prefix: path });
    await server.close();

    const run = await (await client(`${server.url}${path}`, key)).create(request());

    expect(error(run)).toContain(`(${server.url}${path})`);
    expect(error(run)).not.toContain(key);
    expect(error(run)).not.toContain(encodeURIComponent(key));
  });
});

describe("create", () => {
  // The wave 1 capture (`recorded/repository-workflow/`) is the contract this request is built
  // against: the prompt, the authored graph inline, and the selected path as a request-level
  // `workspace`. Nothing else rides along - the graph's own keys are forwarded and its endpoint key
  // is the only thing stripped.
  it("posts the captured create body for the captured graph and workspace", async () => {
    const server = await remote();
    const captured = wireRequest("create");

    const run = await (await client(server.url)).create(wireRun("create", SCRATCH_PATH));

    expect(run).toEqual({ ok: true, workflowId: server.run });
    expect(createBody(server)).toEqual(captured);
    expect(createRequests(server)[0]!.contentType).toMatch(/^application\/json(?:\s*;|$)/i);
  });

  it("sends no workspace at all when the caller named no path", async () => {
    const server = await remote();

    await (await client(server.url)).create({ prompt: "Review the repository", definition: DEFINITION });

    expect(Object.keys(createBody(server)).sort()).toEqual(["prompt", "workflow_config"]);
    expect(createBody(server).workflow_config).toEqual(AUTHORED_GRAPH);
  });

  it("sends the selected path as the request's workspace and touches nothing else", async () => {
    const server = await remote();

    await (await client(server.url)).create(request());

    expect(createBody(server)).toEqual({
      prompt: "Review the repository",
      workspace: { mode: "path", path: "/srv/checkout" },
      workflow_config: AUTHORED_GRAPH,
    });
  });

  it("passes the graph's own prompt vars through untouched", async () => {
    const server = await remote();

    await (
      await client(server.url)
    ).create({
      prompt: "Review release",
      definition: { ...DEFINITION, prompt_vars: { working_dir: "/authored/dir", branch: "stable" } },
    });

    expect(createBody(server).workflow_config).toEqual({
      ...AUTHORED_GRAPH,
      prompt_vars: { working_dir: "/authored/dir", branch: "stable" },
    });
  });

  // A path the server cannot use is refused here, before the socket opens: an omitted path is the
  // caller choosing no workspace, and only a supplied one that cannot be used is a mistake.
  it.for([
    { label: "relative", path: "repos/checkout", shown: '"repos/checkout"' },
    { label: "blank", path: "   ", shown: '"   "' },
    { label: "empty", path: "", shown: '""' },
    { label: "not a path", path: 42, shown: "a number" },
    { label: "a list", path: ["/srv/checkout"], shown: "a list" },
    { label: "null", path: null, shown: "null" },
  ])("refuses a $label path before contacting the endpoint", async ({ path, shown }) => {
    const server = await remote();

    const run = await (await client(server.url)).create(request("Review the repository", path));

    expect(error(run)).toMatch(/absolute directory/i);
    expect(error(run), "the refusal says what omitting the path would have done").toMatch(/omit/i);
    expect(error(run), "a refused path names itself so the caller can fix it").toContain(shown);
    expect(server.requests, "an unusable path sends nothing").toEqual([]);
  });

  it("redacts a key the refused path would otherwise spell back", async () => {
    const key = "example-private-key";
    const server = await remote();

    const run = await (await client(server.url, key)).create(request("Review the repository", `repos/${key}`));

    expect(error(run)).toContain("[redacted]");
    expect(error(run)).not.toContain(key);
    expect(server.requests).toEqual([]);
  });

  it("refuses a successful create response that does not identify its run", async () => {
    const url = "http://workflow.example:4001";
    const transport: typeof fetch = async () => new Response("{}", { status: 201 });

    const run = await (await client(url, undefined, transport)).create(request());

    expect(error(run)).toContain(url);
    expect(error(run)).toContain("created a run it did not identify");
    expect(error(run)).toContain("the response carried no workflow id");
  });

  // A run id the endpoint chooses becomes a route segment here, so it is admitted only as the literal
  // bytes that segment travels as: one that Fetch would percent-encode is a spelling a forwarding hop
  // can rewrite, and a rewritten target is exactly what no redaction of the literal can catch.
  for (const [label, id] of [
    ["a parent segment", ".."],
    ["a self segment", "."],
    ["an unpaired surrogate", "\ud800"],
    ["a percent sign", "wf%3C7%3E"],
    ["a plus", "wf+1"],
    ["a space and a slash", "wf 1/2"],
  ] as const) {
    it(`treats a created run identified by ${label} as an unknown outcome that asks for nothing`, async () => {
      const targets: string[] = [];
      const transport: typeof fetch = async (input) => {
        const url = String(input instanceof Request ? input.url : input);
        targets.push(url);
        return url.endsWith("/api/workflows")
          ? jsonResponse(201, { workflow_id: id, task_id: id })
          : jsonResponse(200, readState());
      };
      const run = await client(FAKED_URL, "example-private-key", transport);

      const created = await run.create(request());

      expect(error(created)).toContain(FAKED_URL);
      expect(error(created)).toMatch(/unknown outcome/i);
      expect(error(created)).toMatch(/was not retried/i);
      // A lone dot is ordinary punctuation in the fault's own sentences.
      if (id.length > 1) expect(error(created)).not.toContain(id);
      expect(targets).toEqual([`${FAKED_URL}/api/workflows`]);
    });
  }

  // An id the endpoint mints can spell the run's own credential once it becomes a route, and the
  // credential can appear only once the route, the id and the id's suffixes are joined. The three
  // routes this id would be followed on are therefore judged at this same gate, assembled exactly as
  // the requests assemble them - which is what catches a credential spanning the route/id or id/join.
  for (const [where, key, id] of [
    ["inside the id itself", "minted-7", "wf-minted-7-suffix"],
    ["across the route/id join", "flows/ab", "ab-1"],
    ["across the id/stream join", "1/stream", "run-1"],
    ["across the id/stop join", "1/stop", "run-1"],
  ] as const) {
    it(`treats a created run whose routes carry the credential ${where} as an unknown outcome`, async () => {
      const targets: string[] = [];
      const transport: typeof fetch = async (input) => {
        const url = String(input instanceof Request ? input.url : input);
        targets.push(url);
        return url.endsWith("/api/workflows")
          ? jsonResponse(201, { workflow_id: id, task_id: id })
          : jsonResponse(200, readState());
      };
      const run = await client(FAKED_URL, key, transport);

      const created = await run.create(request());

      const note = error(created);
      expect(note).toMatch(/unknown outcome/i);
      expect(note).toMatch(/was not retried/i);
      for (const value of [key, id, encodeURIComponent(id)]) expect(note).not.toContain(value);
      expect(targets).toEqual([`${FAKED_URL}/api/workflows`]);
    });
  }

  // The create gate judges the create response; `monitor` and `stop` take an id from their caller.
  // The one assembly both use keeps any id except a dot segment inside its own path segment, and the
  // dot segment is refused outright below.
  it("routes an id handed straight to monitor or stop as one segment on every follow-up route", async () => {
    const targets: string[] = [];
    const transport: typeof fetch = async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      targets.push(url);
      if (url.endsWith("/api/workflows")) return jsonResponse(201, { workflow_id: "wf-9", task_id: "wf-9" });
      if (url.endsWith("/stream")) return new Response("", { headers: { "content-type": "text/event-stream" } });
      if (url.endsWith("/stop")) return jsonResponse(200, stopAck("stopped", "wf 1/2"));
      return jsonResponse(200, readState());
    };
    const run = await client(FAKED_URL, "example-private-key", transport);
    await run.create(request());

    await expect(run.monitor("wf 1/2", watcher().view)).resolves.toEqual({ status: "completed", result: null });
    await expect(run.stop("wf 1/2")).resolves.toEqual({ ok: true, status: "stopped" });

    expect(targets).toEqual([
      `${FAKED_URL}/api/workflows`,
      `${FAKED_URL}/api/workflows/wf%201%2F2/stream`,
      `${FAKED_URL}/api/workflows/wf%201%2F2`,
      `${FAKED_URL}/api/workflows/wf%201%2F2/stop`,
    ]);
  });

  // The encoder leaves `.` and `..` alone, and the URL parser deletes such a segment: `..` would put
  // the request on another route of the endpoint. An empty id routes the collection route and a lone
  // surrogate has no encoding. A refusal is not a failed read, so it owes no retry and no backoff.
  it.for([{ id: "" }, { id: "." }, { id: ".." }, { id: "wf\ud800" }])(
    "refuses to follow the id $id without sending a request",
    async ({ id }) => {
      const targets: string[] = [];
      const transport: typeof fetch = async (input) => {
        targets.push(String(input instanceof Request ? input.url : input));
        return jsonResponse(200, readState());
      };
      const run = await client(FAKED_URL, "example-private-key", transport);

      await expect(run.monitor(id, watcher().view)).resolves.toEqual({
        status: "error",
        error: expect.stringContaining("names no run"),
      });
      await expect(run.stop(id)).resolves.toEqual({
        ok: false,
        error: expect.stringContaining("did not send the stop request"),
        refusal: "the run id names no request route",
      });
      expect(targets).toEqual([]);
    },
  );

  it("sends the bearer key only when the endpoint carries one", async () => {
    const withKey = await remote();
    const withoutKey = await remote();

    await (await client(withKey.url, "example-key")).create(request());
    await (await client(withoutKey.url)).create(request());

    expect(createRequests(withKey)[0]!.authorization).toBe("Bearer example-key");
    expect(createRequests(withoutKey)[0]!.authorization).toBeUndefined();
  });

  it("rejects an empty prompt before contacting the endpoint", async () => {
    const server = await remote();

    const run = await (await client(server.url)).create(request(""));

    expect(error(run)).toMatch(/prompt/i);
    expect(server.requests).toEqual([]);
  });

  it("rejects a prompt over the endpoint's byte cap before contacting it", async () => {
    const server = await remote();

    const run = await (await client(server.url)).create(request("é".repeat(5001)));

    expect(error(run)).toContain("10,000");
    expect(server.requests).toEqual([]);
  });

  it("accepts a prompt of exactly the byte cap", async () => {
    const server = await remote();
    const prompt = "é".repeat(5000);

    const run = await (await client(server.url)).create(request(prompt));

    expect(run.ok).toBe(true);
    expect(createBody(server).prompt).toBe(prompt);
  });

  for (const name of ["create-missing-prompt", "create-config-not-object"] as const) {
    it(`surfaces the captured ${name} rejection with the endpoint that answered it`, async () => {
      const server = await remote({ createAnswer: recordedResponse(name) });
      const stated = (JSON.parse(recordedResponse(name).body) as { error: string }).error;

      const run = await (await client(server.url)).create(request());

      expect(error(run)).toContain(stated);
      expect(error(run)).toContain(server.url);
    });
  }

  it("keeps an echoed key out of the error it reports", async () => {
    const key = "example-private-key";
    const server = await remote({
      createAnswer: { status: 422, body: errorBody(`Remote validation failed; credential ${key}`) },
    });

    const run = await (await client(server.url, key)).create(request());

    expect(error(run)).toContain("Remote validation failed");
    expect(error(run)).not.toContain(key);
  });

  // A refusal is bounded here and published again by the fault that names it, so a key that is part
  // of the marker must leave the marker the first pass produced whole.
  it("reports a refusal about a key that is part of the marker once, not twice", async () => {
    const server = await remote({ createAnswer: { status: 422, body: errorBody("the value is red here") } });

    const run = await (await client(server.url, "red")).create(request());

    expect(error(run)).toContain("the value is [redacted] here");
    expect(error(run)).not.toContain("[[redacted]");
  });

  // The cap is the publication seam's, and it bounds what the endpoint *said*, not the bytes it sent:
  // a long `error` is cut, a body that said nothing structured is not quoted at all.
  it("caps a refusal's reported text, so one long message cannot fill the row", async () => {
    const filler = "The upstream endpoint is unavailable. ";
    const server = await remote({ createAnswer: { status: 502, body: errorBody(`${filler.repeat(12)}TAIL`) } });

    const run = await (await client(server.url)).create(request());

    expect(error(run)).toContain(`HTTP 502: ${filler.repeat(7)}`);
    expect(error(run)).not.toContain("TAIL");
    expect(error(run).endsWith("\u2026")).toBe(true);
  });

  it("keeps a key the reported text would cut in half from surviving as a fragment", async () => {
    const key = "example-private-key";
    const server = await remote({ createAnswer: { status: 502, body: errorBody(`${"x".repeat(290)}${key}`) } });

    const run = await (await client(server.url, key)).create(request());

    expect(error(run)).toContain("[redacted]");
    expect(error(run)).not.toContain("example-pr");
  });

  it("reports a refusal of exactly the cap whole, with no ellipsis", async () => {
    const stated = "x".repeat(300);
    const server = await remote({ createAnswer: { status: 502, body: errorBody(stated) } });

    const run = await (await client(server.url)).create(request());

    expect(error(run)).toContain(stated);
    expect(error(run)).not.toContain("\u2026");
  });

  it("keeps the transport's own words publish-safe when nothing answers", async () => {
    // What the transport echoes about the exchange crosses the same rule as what the endpoint says:
    // a header it names must not carry the credential, and no escape sequence reaches the row.
    const key = "example-private-key";
    const transport = (async () => {
      throw new Error(`fetch failed with header "authorization: Bearer ${key}"\u001B[31m`);
    }) as unknown as typeof fetch;

    const run = await (await client(FAKED_URL, key, transport)).create(request());

    expect(error(run)).toContain('authorization: Bearer [redacted]"');
    expect(error(run)).not.toContain(key);
    expect(error(run)).not.toContain("\u001B");
  });

  it("reports a create whose response never arrived as an unknown outcome, sent once", async () => {
    const server = await remote({ loseCreateResponse: true });

    const run = await (await client(server.url)).create(request());

    expect(error(run)).toContain(server.url);
    expect(error(run)).toMatch(/unknown outcome/i);
    expect(error(run)).toMatch(/may still be running/i);
    expect(createRequests(server)).toHaveLength(1);
  });

  it("names the endpoint, its URL and every configured key when nothing answers", async () => {
    const server = await remote();
    await server.close();
    const { createWorkflowClient } = await import("../../src/workflows/workflow-client.js");

    const run = await createWorkflowClient(mintEndpoint(server.url), {
      endpointNames: ["local", "release"],
    }).create(request());

    expect(error(run)).toContain(server.url);
    expect(error(run)).toContain("local");
    expect(error(run)).toMatch(/configured endpoints/i);
    expect(error(run)).toContain("release");
  });

  it("leaves a rejection the server's own words, without the key list", async () => {
    const server = await remote({ createAnswer: { status: 422, body: errorBody("Remote validation failed") } });
    const { createWorkflowClient } = await import("../../src/workflows/workflow-client.js");

    const run = await createWorkflowClient(mintEndpoint(server.url), {
      endpointNames: ["local", "release"],
    }).create(request());

    expect(error(run)).toContain("Remote validation failed");
    expect(error(run)).not.toMatch(/configured endpoints/i);
  });

  it("refuses a cross-origin redirect rather than re-sending the key", async () => {
    const other = await remote();
    const server = await remote({ redirect: `${other.url}/api/workflows` });

    const run = await (await client(server.url, "redirect-key")).create(request());

    expect(error(run)).toContain(server.url);
    expect(other.requests).toEqual([]);
  });

  it("takes its ids from the already_started body as from the created one", async () => {
    const server = await remote();
    const { createWorkflowClient } = await import("../../src/workflows/workflow-client.js");

    const run = await createWorkflowClient(mintEndpoint(server.url), {
      fetch: () =>
        Promise.resolve(
          new Response(JSON.stringify({ workflow_id: COMPLETED_RUN, task_id: COMPLETED_RUN }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
        ),
    }).create(request());

    expect(run).toEqual({ ok: true, workflowId: COMPLETED_RUN });
  });
});

// A preview is the same authenticated create body with `dry_run` added: one route, one request, and
// an answer that is the endpoint's plan rather than a run this client may follow.
describe("preview", () => {
  const previewRequest = () => wireRun("preview", SCRATCH_PATH);

  // An arm changes one field of the captured 200 plan rather than inventing a shape the endpoint
  // never answers with.
  const capturedPlan = (): Record<string, unknown> =>
    (JSON.parse(wireResponse("preview").body) as { plan: Record<string, unknown> }).plan;
  const planAnswer = (change: (plan: Record<string, unknown>) => void, status = 200): RecordedResponse => {
    const plan = capturedPlan();
    change(plan);
    return { status, body: JSON.stringify({ plan }) };
  };
  const nodeOf = (plan: Record<string, unknown>): Record<string, unknown> =>
    (plan.nodes as Record<string, unknown>[])[0]!;
  const workspaceOf = (plan: Record<string, unknown>): Record<string, unknown> =>
    plan.workspace as Record<string, unknown>;

  it("sends the captured preview body on the create route and reads back the captured plan", async () => {
    const server = await remote({ createAnswer: wireResponse("preview") });

    const preview = await (await client(server.url)).preview(previewRequest());

    expect(preview).toEqual({
      ok: true,
      plan: {
        name: "scratch-check",
        entryNode: "check",
        outputNode: "check",
        workspacePath: SCRATCH_PATH,
        nodes: [{ id: "check", strategy: "docker_command", tools: [] }],
      },
    });
    expect(createBody(server)).toEqual(wireRequest("preview"));
    expect(wire(server), "a preview is one request: no run route is opened behind it").toEqual(["POST /api/workflows"]);
  });

  // An answer this client cannot read as a plan is an error, never a create to follow up on and never
  // a request to send again: the endpoint it sends to is the one that decides what a preview is.
  it.for([
    { arm: "a create answer", answer: wireResponse("create"), hidden: CAPTURED_RUN },
    {
      arm: "a plan whose node names no node",
      answer: { status: 200, body: '{"plan":{"nodes":[{"strategy":"docker_command"}]}}' },
      hidden: "docker_command",
    },
    { arm: "bytes that are not JSON", answer: { status: 200, body: "<html>a gateway page</html>" }, hidden: "gateway" },
  ])("reports a preview answered by $arm as its own error, once", async ({ answer, hidden }) => {
    const server = await remote({ createAnswer: answer });

    const refusal = previewError(await (await client(server.url)).preview(previewRequest()));

    expect(refusal).toMatch(/preview/i);
    expect(refusal).toMatch(/not retried/i);
    expect(refusal, "an unreadable answer is not quoted back at the caller").not.toContain(hidden);
    expect(wire(server)).toEqual(["POST /api/workflows"]);
  });

  // A preview reaches the caller only as the captured 200 carrying a complete plan. A refusal stays
  // the endpoint's own refusal, and any other answer is a protocol error - never a plan, and never a
  // second request.
  it("refuses a complete plan the endpoint answered with a status other than 200", async () => {
    const server = await remote({ createAnswer: planAnswer(() => {}, 202) });

    const refusal = previewError(await (await client(server.url)).preview(previewRequest()));

    expect(refusal).toMatch(/answered no preview plan/);
    expect(refusal).toMatch(/not retried/i);
    expect(refusal, "an answer that is not the preview is never quoted back at the caller").not.toContain(
      "docker_command",
    );
    expect(refusal).not.toContain(SCRATCH_PATH);
    expect(wire(server)).toEqual(["POST /api/workflows"]);
  });

  // The status decides what a preview is; a readable plan beside a refusal changes nothing, and the
  // refusal is still read from its own fields.
  it("refuses a non-200 by its structured fields even when its body also carries a plan", async () => {
    const server = await remote({
      createAnswer: {
        status: 503,
        body: JSON.stringify({
          errors: [{ code: "preview_unavailable", field: "dry_run", message: "previews are disabled on this host" }],
          plan: capturedPlan(),
          result: { text: "sentinel text a run produced" },
        }),
      },
    });

    const refusal = previewError(await (await client(server.url)).preview(previewRequest()));

    expect(refusal).toMatch(/refused the preview/);
    expect(refusal).toContain("HTTP 503");
    expect(refusal).toContain("dry_run: previews are disabled on this host (preview_unavailable)");
    expect(refusal).not.toContain("sentinel text a run produced");
    expect(refusal).not.toContain("docker_command");
    expect(wire(server)).toEqual(["POST /api/workflows"]);
  });

  it.for([
    // Every field the preview report reads is required: an answer that leaves one out is a protocol
    // error, not a plan rendered with that wiring left blank.
    {
      arm: "a node with no resolved strategy",
      answer: planAnswer((plan) => {
        delete nodeOf(plan).strategy;
      }),
      hidden: "docker_command",
    },
    {
      arm: "a node that names no tool grant",
      answer: planAnswer((plan) => {
        delete nodeOf(plan).tools;
      }),
      hidden: "docker_command",
    },
    {
      arm: "a tool grant this client cannot name",
      answer: planAnswer((plan) => {
        nodeOf(plan).tools = [{ name: "read_file" }];
      }),
      hidden: "read_file",
    },
    {
      arm: "a graph with no nodes at all",
      answer: planAnswer((plan) => {
        plan.nodes = [];
      }),
      hidden: "docker_command",
    },
    {
      arm: "no workspace where the request selected one",
      answer: planAnswer((plan) => {
        delete plan.workspace;
      }),
      hidden: SCRATCH_PATH,
    },
    {
      arm: "a workspace with no path",
      answer: planAnswer((plan) => {
        delete workspaceOf(plan).path;
      }),
      hidden: SCRATCH_PATH,
    },
    {
      arm: "bytes that are a JSON list",
      answer: { status: 200, body: JSON.stringify([capturedPlan()]) },
      hidden: "docker_command",
    },
    { arm: "bytes that are JSON null", answer: { status: 200, body: "null" }, hidden: "docker_command" },
  ])("refuses a 200 preview whose plan is an incomplete answer ($arm)", async ({ answer, hidden }) => {
    const server = await remote({ createAnswer: answer });

    const refusal = previewError(await (await client(server.url)).preview(previewRequest()));

    expect(refusal).toMatch(/preview/i);
    expect(refusal).toMatch(/not retried/i);
    expect(refusal, "an answer this client cannot report is not quoted back at the caller").not.toContain(hidden);
    expect(wire(server)).toEqual(["POST /api/workflows"]);
  });

  // The other half of "complete": the endpoint answers `null` for a request that selected no
  // workspace, and that is the whole answer, not a missing field.
  it("previews a request that selected no workspace when its plan answers none", async () => {
    const captured = wireRequest("preview");
    const server = await remote({
      createAnswer: planAnswer((plan) => {
        plan.workspace = null;
      }),
    });

    const preview = await (
      await client(server.url)
    ).preview({
      prompt: captured.prompt,
      definition: captured.workflow_config,
    });

    expect(preview).toEqual({
      ok: true,
      plan: {
        name: "scratch-check",
        entryNode: "check",
        outputNode: "check",
        workspacePath: null,
        nodes: [{ id: "check", strategy: "docker_command", tools: [] }],
      },
    });
    expect(Object.keys(createBody(server))).toEqual(["prompt", "dry_run", "workflow_config"]);
    expect(wire(server)).toEqual(["POST /api/workflows"]);
  });

  it("reports a preview whose answer never arrived, sent once", async () => {
    const server = await remote({ loseCreateResponse: true });

    const refusal = previewError(await (await client(server.url)).preview(previewRequest()));

    expect(refusal).toMatch(/not retried/i);
    expect(createRequests(server)).toHaveLength(1);
  });

  it("refuses an unusable workspace before a preview reaches the endpoint", async () => {
    const server = await remote();

    const refusal = previewError(
      await (await client(server.url)).preview({ ...previewRequest(), workspace: "repos/checkout" }),
    );

    expect(refusal).toMatch(/absolute directory/i);
    expect(server.requests).toEqual([]);
  });
});

// A refusal is read from the fields the endpoint sends to explain itself - `errors[]` with its `code`,
// `field` and `message`, beside the one-line `error` - and never from the bytes around them: the body
// a route answers with carries run data as often as it carries an explanation.
describe("refusals", () => {
  it("renders every captured field of the structured refusal for a malformed graph", async () => {
    const server = await remote({ createAnswer: wireResponse("malformed") });
    const captured = wireRequest("malformed");

    const refusal = previewError(await (await client(server.url)).preview(wireRun("malformed", SCRATCH_PATH)));

    expect(createBody(server)).toEqual(captured);
    expect(refusal).toMatch(/refused the preview/);
    expect(refusal).toMatch(/HTTP 422/);
    for (const entry of wireRefusals("malformed")) {
      expect(refusal).toContain(entry.field);
      expect(refusal).toContain(entry.message);
      expect(refusal).toContain(entry.code);
    }
  });

  // US-13 at the client seam: every defect the endpoint named reaches the caller in full, so the last
  // one is asserted too - a report that stopped early would cut exactly that entry - and so is every
  // entry's own message, which the re-captured `invalid` body lengthened mid-report.
  it("renders every independent error of the captured refusal in one report", async () => {
    const server = await remote({ createAnswer: wireResponse("invalid") });
    const captured = wireRequest("invalid");
    const refusals = wireRefusals("invalid");

    const preview = await (await client(server.url)).preview(wireRun("invalid", MISSING_PATH));

    expect(createBody(server)).toEqual(captured);
    const refusal = previewError(preview);
    expect(refusals.length).toBeGreaterThan(1);
    for (const entry of refusals) {
      expect(refusal).toContain(entry.field);
      expect(refusal).toContain(entry.message);
      expect(refusal).toContain(entry.code);
    }
  });

  it("reads the structured refusal and none of the body around it", async () => {
    const server = await remote({
      createAnswer: {
        status: 422,
        body: JSON.stringify({
          error: "Two defects",
          errors: [{ code: "invalid_edges", field: "workflow_config.edges", message: "edges must be a list" }],
          result: { text: "sentinel text a run produced" },
        }),
      },
    });

    const run = await (await client(server.url)).create(request());

    expect(error(run)).toContain("workflow_config.edges: edges must be a list (invalid_edges)");
    expect(error(run)).not.toContain("sentinel text a run produced");
    expect(error(run)).not.toContain("Two defects");
  });

  it("reports a refusal with no structured reason as a diagnostic, not the endpoint's bytes", async () => {
    const server = await remote({ createAnswer: { status: 502, body: "<html>The upstream endpoint is down.</html>" } });

    const run = await (await client(server.url)).create(request());

    expect(error(run)).toContain("HTTP 502");
    expect(error(run)).toMatch(/no structured reason/i);
    expect(error(run)).not.toContain("upstream");
    expect(error(run)).not.toContain("<html>");
  });

  it("keeps an echoed key out of a structured refusal's own words", async () => {
    const key = "example-private-key";
    const server = await remote({
      createAnswer: {
        status: 422,
        body: JSON.stringify({
          errors: [{ code: "unknown_tool", field: "nodes[0].tools", message: `tool ${key} is not offered` }],
        }),
      },
    });

    const run = await (await client(server.url, key)).create(request());

    expect(error(run)).toContain("[redacted]");
    expect(error(run)).not.toContain(key);
  });
});

// ── monitor: what the stream becomes on screen ───────────────────────────

interface Watcher {
  snapshots: WorkflowDisplayItem[][];
  view: WorkflowView;
  /** Resolve once a snapshot satisfying `seen` has been published; fail if the run ends first. */
  until(seen: (snapshot: WorkflowDisplayItem[]) => boolean, settled: Promise<unknown>, what: string): Promise<void>;
}

function watcher(signal?: AbortSignal): Watcher {
  const snapshots: WorkflowDisplayItem[][] = [];
  const view: WorkflowView = {
    onUpdate: (items) => snapshots.push(items.map((item) => ({ ...item }))),
    ...(signal ? { signal } : {}),
  };
  return {
    snapshots,
    view,
    until: (seen, settled, what) =>
      beforeEnd(
        poll(() => expect(snapshots.some(seen), `no view where ${what}`).toBe(true)),
        settled,
        `a view where ${what}`,
      ),
  };
}

/** A snapshot with fold-only metadata removed; the metadata is pinned by its own tests. */
function spelled(snapshot: readonly WorkflowDisplayItem[] | undefined): unknown[] {
  const foldOnly = new Set(["visit", "durationMs", "summary"]);
  return (snapshot ?? []).map((item) => Object.fromEntries(Object.entries(item).filter(([key]) => !foldOnly.has(key))));
}

function texts(snapshots: WorkflowDisplayItem[][]): string[] {
  return snapshots.flatMap((snapshot) => snapshot.flatMap((item) => (item.type === "text" ? [item.text] : [])));
}

/** The streamed-text lines one snapshot shows, in the order it lists them. */
function textLines(snapshot: readonly WorkflowDisplayItem[]): string[] {
  return snapshot.flatMap((item) => (item.type === "text" ? [item.text] : []));
}

/** Run the monitor over a stream the test controls; `settled` carries the outcome. The run is
 * created first: a client that never created opens no stream until a read answers `running`. */
async function follow(run: Awaited<ReturnType<typeof client>>, server: TestEndpoint, signal?: AbortSignal) {
  await run.create(request());
  const watch = watcher(signal);
  const settled = run.monitor(server.run, watch.view);
  return { ...watch, settled };
}

describe("monitor display", () => {
  it("reports one status line per node lifecycle event", async () => {
    const frames =
      lifecycle("node_dispatched", "analysis") +
      lifecycle("node_complete", "analysis") +
      lifecycle("node_dispatched", "report") +
      lifecycle("node_failed", "report") +
      lifecycle("node_dispatched", "review");
    const server = await remote({ streams: [frames], holdStream: true });
    const run = await client(server.url);

    const { snapshots, settled, until } = await follow(run, server);
    await until((s) => s.length >= 3, settled, "each node has a status line");
    server.releaseStream();
    await settled;

    // The captured `node_complete` payload carries the node's own text next to its status, and a node
    // that streamed nothing has that text to show.
    expect(spelled(snapshots.at(-1))).toEqual([
      { type: "node-status", node: "analysis", status: "completed" },
      { type: "text", node: "analysis", text: "Inspected 12 files" },
      { type: "node-status", node: "report", status: "failed" },
      { type: "node-status", node: "review", status: "dispatched" },
    ]);
  });

  it("puts streamed text and tool activity on the node the stream names", async () => {
    const server = await remote({
      streams: [DISPATCH + textFrame("Visible progress") + progressFrame("tool-call")],
      holdStream: true,
    });
    const run = await client(server.url);

    const { snapshots, settled, until } = await follow(run, server);
    await until((s) => s.some((item) => item.type === "text"), settled, "the chunk is on screen");
    server.releaseStream();
    await settled;

    expect(spelled(snapshots.at(-1))).toEqual([
      { type: "node-status", node: "analysis", status: "dispatched" },
      { type: "text", node: "analysis", text: "Visible progress" },
      { type: "activity", node: "analysis", activity: RECORDED.toolName, args: { path: RECORDED.toolPath } },
    ]);
  });

  it("shows nothing a terminal frame's own chunk delivered after it", async () => {
    // The frames a terminal frame shares a chunk with belong to a run that is already over: the read
    // is what answers next, so nothing past that frame reaches the display.
    const server = await remote({
      streams: [DISPATCH + textFrame("Inspecting the ") + TERMINAL + textFrame("after the terminal frame")],
    });
    const run = await client(server.url);

    const { snapshots, settled } = await follow(run, server);
    await expect(settled).resolves.toEqual({ status: "completed", result: DEFAULT_RESULT });

    expect(texts(snapshots)).toEqual(["Inspecting the "]);
  });

  it("suppresses thinking on both the named and the batched path", async () => {
    const server = await remote({
      streams: [
        DISPATCH +
          THINKING_MULTILINE +
          progressFrame("thinking-delta", "hidden batched reasoning") +
          textFrame("Visible progress"),
      ],
      holdStream: true,
    });
    const run = await client(server.url);

    const { snapshots, settled, until } = await follow(run, server);
    await until((s) => s.some((item) => item.type === "text"), settled, "the text chunk is on screen");
    server.releaseStream();
    await settled;

    expect(texts(snapshots)).toEqual(["Visible progress"]);
  });

  it("keeps one text line for a node whatever channels carried it", async () => {
    const frames =
      DISPATCH +
      textFrame("Visible progress") +
      progressFrame("relay-chunk", "Visible progress") +
      progressFrame("text-delta", "Visible progress") +
      progressFrame("full-turn", "Visible progress");
    const server = await remote({ streams: [frames], holdStream: true });
    const run = await client(server.url);

    const { snapshots, settled, until } = await follow(run, server);
    await until((s) => s.some((item) => item.type === "text"), settled, "the text is on screen");
    server.releaseStream();
    await settled;

    expect(texts(snapshots)).toEqual(["Visible progress"]);
  });

  it("accumulates chunks and replaces them with the node's full turn", async () => {
    let push: (frame: string) => void = () => {
      throw new Error("the stream did not open");
    };
    const socket = fakeWorkflowFetch({
      stream: (send) => {
        push = send;
        send(DISPATCH + textFrame("Reading the "));
      },
      read: () => jsonResponse(200, readState({ result: DEFAULT_RESULT })),
    });
    const run = await client(FAKED_URL, undefined, socket.fetch);
    await run.create(request());

    const watch = watcher();
    const settled = run.monitor(REMOTE_ID, watch.view);
    await poll(() => expect(texts(watch.snapshots)).toEqual(["Reading the "]));

    push(textFrame("changed files "));
    await poll(() => expect(texts(watch.snapshots)).toContain("Reading the changed files "));

    push(progressFrame("full-turn", "Reading the changed files and reporting three findings."));
    push(TERMINAL);
    await expect(settled).resolves.toEqual({ status: "completed", result: DEFAULT_RESULT });

    expect(texts(watch.snapshots)).toEqual([
      "Reading the ",
      "Reading the changed files ",
      "Reading the changed files and reporting three findings.",
    ]);
  });

  it("shows the turn that follows a node's tool turn", async () => {
    // The producer closes a tool-invoking turn with one `assistant_turn` frame carrying its
    // text, and the turn after it streams on the same node: the boundary ends one turn's text.
    const secondTurn = "Three findings, one of them the parser";
    const frames =
      DISPATCH +
      textFrame(RECORDED.internalText) +
      progressFrame("assistant-turn") +
      progressFrame("tool-call") +
      progressFrame("text-delta", secondTurn);
    const server = await remote({ streams: [frames], holdStream: true });
    const run = await client(server.url);

    const { snapshots, settled, until } = await follow(run, server);
    await until((s) => textLines(s).length === 2, settled, "both turns of the node are on screen");
    server.releaseStream();
    await settled;

    expect(spelled(snapshots.at(-1))).toEqual([
      { type: "node-status", node: "analysis", status: "dispatched" },
      { type: "text", node: "analysis", text: RECORDED.internalText },
      { type: "activity", node: "analysis", activity: RECORDED.toolName, args: { path: RECORDED.toolPath } },
      { type: "text", node: "analysis", text: secondTurn },
    ]);
  });

  it("shows text that arrives after a turn's full text", async () => {
    const frames =
      DISPATCH + progressFrame("full-turn", "Reading the diff") + textFrame("The repository has three findings.");
    const server = await remote({ streams: [frames], holdStream: true });
    const run = await client(server.url);

    const { snapshots, settled, until } = await follow(run, server);
    await until((s) => textLines(s).length === 2, settled, "the text after the full turn is on screen");
    server.releaseStream();
    await settled;

    expect(spelled(snapshots.at(-1))).toEqual([
      { type: "node-status", node: "analysis", status: "dispatched" },
      { type: "text", node: "analysis", text: "Reading the diff" },
      { type: "text", node: "analysis", text: "The repository has three findings." },
    ]);
  });

  it("replaces only the turn a full-turn frame closes", async () => {
    const closedTurn = "Reading the changed files, then three findings.";
    const nextTurn = "Writing the report.";
    let push: (frame: string) => void = () => {
      throw new Error("the stream did not open");
    };
    const socket = fakeWorkflowFetch({
      stream: (send) => {
        push = send;
        send(DISPATCH + textFrame("Reading the diff "));
      },
      read: () => jsonResponse(200, readState({ result: DEFAULT_RESULT })),
    });
    const run = await client(FAKED_URL, undefined, socket.fetch);
    await run.create(request());

    const watch = watcher();
    const settled = run.monitor(REMOTE_ID, watch.view);
    await poll(() => expect(textLines(watch.snapshots.at(-1)!)).toEqual(["Reading the diff "]));

    push(textFrame("then the tests "));
    await poll(() => expect(texts(watch.snapshots)).toContain("Reading the diff then the tests "));

    push(progressFrame("assistant-turn", closedTurn));
    push(progressFrame("text-delta", nextTurn));
    push(TERMINAL);
    await expect(settled).resolves.toEqual({ status: "completed", result: DEFAULT_RESULT });

    // The boundary rewrote the turn its chunks belonged to, and left the turn after it its own text.
    expect(textLines(watch.snapshots.at(-1)!)).toEqual([closedTurn, nextTurn]);
  });

  it("shows both turns when a buffered run delivers the same text twice", async () => {
    // A buffered run emits no chunks at all (the producer's doc: "a buffered run emits no chunk
    // events and stays silent"), so its turns arrive as consecutive full-turn frames, and two turns
    // can say the same thing. The producer's per-turn order: llm_completed, assistant_turn, tool_call,
    // tool_result.
    const turn = "Checking the parser";
    const frames =
      DISPATCH +
      progressFrame("spend") +
      progressFrame("assistant-turn", turn) +
      progressFrame("tool-call") +
      progressFrame("tool-result") +
      progressFrame("spend") +
      progressFrame("assistant-turn", turn);
    const server = await remote({ streams: [frames], holdStream: true });
    const run = await client(server.url);

    const { snapshots, settled, until } = await follow(run, server);
    await until((s) => textLines(s).length === 2, settled, "both delivered turns are on screen");
    server.releaseStream();
    await settled;

    expect(spelled(snapshots.at(-1))).toEqual([
      { type: "node-status", node: "analysis", status: "dispatched" },
      { type: "text", node: "analysis", text: turn },
      {
        type: "activity",
        node: "analysis",
        activity: RECORDED.toolName,
        args: { path: RECORDED.toolPath },
        status: "ok",
      },
      { type: "text", node: "analysis", text: turn },
    ]);
  });

  it("counts the turn a full-turn frame delivers even with nothing delivered between", async () => {
    // What closes a turn is the boundary frame itself, not the activity around it: a tool turn's
    // `assistant_turn` and the final turn's `llm_response` can arrive back to back on a buffered run.
    const turn = "Checking the parser";
    const frames =
      DISPATCH +
      progressFrame("spend") +
      progressFrame("assistant-turn", turn) +
      progressFrame("spend") +
      progressFrame("full-turn", turn);
    const server = await remote({ streams: [frames], holdStream: true });
    const run = await client(server.url);

    const { snapshots, settled, until } = await follow(run, server);
    await until((s) => textLines(s).length === 2, settled, "the back-to-back turns are both on screen");
    server.releaseStream();
    await settled;

    expect(spelled(snapshots.at(-1))).toEqual([
      { type: "node-status", node: "analysis", status: "dispatched" },
      { type: "text", node: "analysis", text: turn },
      { type: "text", node: "analysis", text: turn },
    ]);
  });

  it("shows nothing new for a full turn that only repeats the turn's chunks", async () => {
    const turn = "Reading the diff, then three findings.";
    let push: (frame: string) => void = () => {
      throw new Error("the stream did not open");
    };
    const socket = fakeWorkflowFetch({
      stream: (send) => {
        push = send;
      },
      read: () => jsonResponse(200, readState({ result: DEFAULT_RESULT })),
    });
    const run = await client(FAKED_URL, undefined, socket.fetch);
    await run.create(request());

    const watch = watcher();
    const settled = run.monitor(REMOTE_ID, watch.view);
    push(DISPATCH + textFrame(turn));
    await poll(() => expect(textLines(watch.snapshots.at(-1)!)).toEqual([turn]));

    // The boundary frame carries the text this turn's chunks already delivered: it replaces that
    // turn's contribution, so it is neither a new line nor the same line twice.
    push(progressFrame("full-turn", turn));
    push(progressFrame("tool-call"));
    await poll(() =>
      expect(
        watch.snapshots.at(-1)!.some((item) => item.type === "activity"),
        "the tool line arrived",
      ).toBe(true),
    );
    expect(watch.snapshots).toHaveLength(2);

    push(lifecycle("node_complete", "analysis"));
    await poll(() =>
      expect(
        watch.snapshots.at(-1)!.some((item) => item.type === "node-status" && item.status === "completed"),
        "the completion arrived",
      ).toBe(true),
    );
    expect(watch.snapshots).toHaveLength(3);

    push(TERMINAL);
    await expect(settled).resolves.toEqual({ status: "completed", result: DEFAULT_RESULT });
    expect(textLines(watch.snapshots.at(-1)!)).toEqual([turn]);
  });

  it("keeps a re-dispatched node's text in the visit that streamed it", async () => {
    // A second dispatch is a new visit: what the previous one streamed is not this visit's prefix, so
    // the two visits' chunks never fuse into one turn, and neither one's text is dropped for the other.
    const frames = DISPATCH + textFrame("Reading the ") + DISPATCH + textFrame("Reading the release notes ");
    const server = await remote({ streams: [frames], holdStream: true });
    const run = await client(server.url);

    const { snapshots, settled, until } = await follow(run, server);
    await until((s) => textLines(s).includes("Reading the release notes "), settled, "the new visit streams");
    server.releaseStream();
    await settled;

    expect(spelled(snapshots.at(-1))).toEqual([
      { type: "node-status", node: "analysis", status: "dispatched" },
      { type: "text", node: "analysis", text: "Reading the " },
      { type: "node-status", node: "analysis", status: "dispatched" },
      { type: "text", node: "analysis", text: "Reading the release notes " },
    ]);
  });

  it("keeps each node's turns with the node the frame names", async () => {
    const secondTurn = "Three findings stand";
    const frames =
      DISPATCH +
      textFrame("Reading the diff") +
      progressFrame("assistant-turn") +
      lifecycle("node_dispatched", "report") +
      textFrame("Drafting the summary") +
      progressFrame("text-delta", secondTurn, "analysis");
    const server = await remote({ streams: [frames], holdStream: true });
    const run = await client(server.url);

    const { snapshots, settled, until } = await follow(run, server);
    await until(
      (s) => textLines(s).includes(secondTurn) && textLines(s).includes("Drafting the summary"),
      settled,
      "each node shows its own turns",
    );
    server.releaseStream();
    await settled;

    expect(spelled(snapshots.at(-1))).toEqual([
      { type: "node-status", node: "analysis", status: "dispatched" },
      { type: "text", node: "analysis", text: RECORDED.internalText },
      { type: "text", node: "analysis", text: secondTurn },
      { type: "node-status", node: "report", status: "dispatched" },
      { type: "text", node: "report", text: "Drafting the summary" },
    ]);
  });

  it("reads the captured progress frames as the turns the producer emitted", async () => {
    // The captured steps in the recorder's own order (recorded/PROVENANCE.md): the batched delta the
    // spend step follows, the `assistant_turn` that closes that turn, the tool steps, then the next
    // turn's chunk and its full text. Thinking, spend and steering steps show nothing.
    const server = await remote({ streams: [recorded("node-progress-frames.sse")] });
    const run = await client(server.url);

    const { snapshots, settled } = await follow(run, server);
    await expect(settled).resolves.toEqual({ status: "completed", result: DEFAULT_RESULT });

    expect(spelled(snapshots.at(-1))).toEqual([
      { type: "text", node: "analysis", text: RECORDED.internalText },
      {
        type: "activity",
        node: "analysis",
        activity: RECORDED.toolName,
        args: { path: RECORDED.toolPath },
        status: "ok",
      },
      { type: "text", node: "analysis", text: RECORDED.fullTurnText },
    ]);
  });

  it("rejoins an event whose data spans multiple lines", async () => {
    const server = await remote({
      streams: [
        DISPATCH +
          CHUNK_MULTILINE +
          THINKING_MULTILINE +
          'event: node_progress\ndata: {"node_id":"analysis","step":"tool_call",\ndata:  "detail":{"tool":"read","args":{"path":"src/index.ts"}}}\n\n',
      ],
    });
    const run = await client(server.url);

    const { snapshots, settled } = await follow(run, server);
    const outcome = await settled;

    expect(outcome).toEqual({ status: "completed", result: DEFAULT_RESULT });
    expect(spelled(snapshots.at(-1))).toEqual([
      { type: "node-status", node: "analysis", status: "dispatched" },
      {
        type: "text",
        node: "analysis",
        text: "Inspecting the repository\n\nReporting three findings after a blank line",
      },
      { type: "activity", node: "analysis", activity: "read", args: { path: RECORDED.toolPath } },
    ]);
  });

  it("reads a CRLF-framed stream split across chunk boundaries", async () => {
    const chunk = crlf(textFrame("Progress on the run"));
    const cut = chunk.lastIndexOf("\r");
    let push: (frame: string) => void = () => {
      throw new Error("the stream did not open");
    };
    const socket = fakeWorkflowFetch({
      stream: (send) => {
        push = send;
        send(crlf(DISPATCH));
      },
      read: () => jsonResponse(200, readState({ result: DEFAULT_RESULT })),
    });
    const run = await client(FAKED_URL, undefined, socket.fetch);
    await run.create(request());

    const watch = watcher();
    const settled = run.monitor(REMOTE_ID, watch.view);
    push(chunk.slice(0, cut));
    push(chunk.slice(cut) + crlf(TERMINAL));

    await expect(settled).resolves.toEqual({ status: "completed", result: DEFAULT_RESULT });
    expect(texts(watch.snapshots)).toContain("Progress on the run");
  });

  it("keeps progress from an earlier connection when the run reconnects", async () => {
    // The pause the client owes before reopening a stream a running read points at is application
    // time, so the test owns that clock; the endpoint stays a real loopback socket. The second
    // connection replays the journal's dispatch, but the first connection's chunk is not in it.
    clockedLoopback();
    const server = await remote({
      streams: [
        DISPATCH + textFrame("old-only text") + progressFrame("tool-call"),
        DISPATCH + textFrame("new-only text") + TERMINAL,
      ],
      states: [
        readState({ status: "running" }),
        // A journal entry no connection delivered is not a second source.
        readState({
          result: DEFAULT_RESULT,
          events: [{ event: "node_retry", data: { node_id: "never-seen" } }],
        }),
      ],
    });
    const run = await client(server.url);

    const { snapshots, settled } = await follow(run, server);
    await expect(clocked(settled, "the second connection's terminal frame")).resolves.toEqual({
      status: "completed",
      result: DEFAULT_RESULT,
    });

    expect(spelled(snapshots.at(-1))).toEqual([
      { type: "node-status", node: "analysis", status: "dispatched" },
      { type: "text", node: "analysis", text: "old-only text" },
      {
        type: "activity",
        node: "analysis",
        activity: RECORDED.toolName,
        args: { path: RECORDED.toolPath },
      },
      { type: "text", node: "analysis", text: "new-only text" },
    ]);
    expect(JSON.stringify(snapshots)).not.toContain("never-seen");
    expect(streamRequests(server)).toHaveLength(2);
    expect(streamRequests(server).map((entry) => entry.lastEventId)).toEqual([undefined, undefined]);
  });

  it("sends the definitions a composed run calls, and shows its child visits inside that call", async () => {
    // The one seam the two halves of composition meet at: the graph that travels with what it calls
    // creates the run whose frames name the call address they were made inside. Sent and answered over
    // one socket, so a pass means the bundle the run went out with is the run whose rows get grouped.
    const caller = {
      name: "build_issue",
      description: "Composed root",
      entry_node: "call-0",
      nodes: [{ id: "call-0", workflow: "simple_builder" }],
      edges: [],
      endpoint: "release",
    };
    const called = {
      name: "simple_builder",
      description: "Build with TDD",
      entry_node: "implement",
      nodes: [{ id: "implement", params: { task_description: "{{task_description}}" } }],
      edges: [],
      endpoint: "release",
    };
    // The child's address is the call node's own id joined to the child node's, and its frames name the
    // call as their scope; the root's name no scope, exactly as the engine stamps them. One visit
    // identity per node the run named, carried by every frame of that visit.
    const callVisit: FrameVisit = { dispatch: 6 };
    const childVisit: FrameVisit = { scope: "call-0", dispatch: 7 };
    const stream =
      addressed(lifecycle("node_dispatched", "call-0"), "call-0", callVisit) +
      addressed(lifecycle("node_dispatched", "call-0.implement"), "call-0.implement", childVisit) +
      addressed(progressFrame("tool-call", undefined, "call-0.implement"), "call-0.implement", childVisit) +
      addressed(lifecycle("node_complete", "call-0.implement"), "call-0.implement", childVisit) +
      addressed(lifecycle("node_complete", "call-0"), "call-0", callVisit) +
      TERMINAL;
    const server = await remote({ streams: [stream] });
    const run = await client(server.url);
    const watch = watcher();

    await run.create({ prompt: "Build the issue", definition: caller, definitions: { simple_builder: called } });
    const settled = run.monitor(server.run, watch.view);

    await expect(settled).resolves.toEqual({ status: "completed", result: DEFAULT_RESULT });
    // Each definition travels as authored, and neither one's endpoint selector follows the run: only the
    // root's selects an endpoint, and it was already resolved to this socket.
    const { endpoint: _callerSelector, ...callerGraph } = caller;
    const { endpoint: _calledSelector, ...calledGraph } = called;
    expect(createBody(server)).toEqual({
      prompt: "Build the issue",
      workflow_config: callerGraph,
      workflow_definitions: { simple_builder: calledGraph },
    });

    const items = watch.snapshots.at(-1)!;
    // The call's own visit is the section the visits made inside it name, and each visit keeps its own
    // answer: the captured `node_complete` payload carries its node's stored result, so the call's reply
    // and its child's are the same words landing in two different places. Placement comes from the
    // identity each frame carried, not from the rows sitting next to each other.
    expect(spelled(items)).toEqual([
      { type: "node-status", node: "call-0", status: "completed", sectionId: 0 },
      { type: "text", node: "call-0", text: RECORDED.nodeResult, sectionId: 0 },
      { type: "node-status", node: "call-0.implement", status: "completed", section: 0 },
      {
        type: "activity",
        node: "call-0.implement",
        activity: RECORDED.toolName,
        args: { path: RECORDED.toolPath },
        section: 0,
      },
      { type: "text", node: "call-0.implement", text: RECORDED.nodeResult, section: 0 },
    ]);
    // The details view's rows for those entries: the call opens a section (a `call` row, not a node's),
    // its child's visit is shown inside it, and the call's own answer closes the section. Wording and
    // colour are the rows' own tests' to pin; which rows group is this one's.
    expect(detailRows(items).map((row) => row.kind)).toEqual(["call", "node", "tool", "text", "text"]);
  });
});

// ── monitor: GET is the only source of run state ─────────────────────────

describe("monitor reconcile", () => {
  it("takes its answer from GET rather than the terminal frame's copy", async () => {
    // The captured live connection ends with a terminal frame whose `result` is the retired marker;
    // the GET answer is the ratified declared-output shape, which no server delivers yet.
    const server = await remote({
      streams: [DISPATCH + TERMINAL],
      reads: [declaredOutputRead()],
    });
    const run = await client(server.url);
    await run.create(request());

    const outcome = (await run.monitor(server.run, watcher().view)) as { status: string; result: unknown };

    expect(outcome).toEqual({
      status: "completed",
      result: {
        text: "The declared output",
        usage: { input_tokens: 31, output_tokens: 7 },
        thinking: "private chain of thought",
        termination_reason: "final_answer",
      },
    });
    expect(readRequests(server)).toHaveLength(1);
  });

  it("settles once and shows one status line per node however often the frames are delivered", async () => {
    // The durable frames, delivered twice: the terminal frame arrives live on the first connection,
    // GET answers `running`, and the next connection replays the journal, terminal included. The raw
    // chunk is ephemeral, so only the first connection carries it.
    const journal = DISPATCH + TERMINAL;
    clockedLoopback();
    const server = await remote({
      streams: [DISPATCH + textFrame("Visible progress") + TERMINAL, journal],
      states: [readState({ status: "running" }), readState({ result: DEFAULT_RESULT })],
    });
    const run = await client(server.url);

    const { snapshots, settled } = await follow(run, server);

    await expect(clocked(settled, "the journal replayed on the second connection")).resolves.toEqual({
      status: "completed",
      result: DEFAULT_RESULT,
    });
    expect(streamRequests(server)).toHaveLength(2);
    expect(readRequests(server)).toHaveLength(2);
    // A replayed frame rebuilds the lines of its own connection; none of them is a second one.
    for (const snapshot of snapshots) {
      expect(spelled(snapshot.filter((item) => item.type === "node-status"))).toEqual([
        { type: "node-status", node: "analysis", status: "dispatched" },
      ]);
    }
    expect(spelled(snapshots.at(-1))).toEqual([
      { type: "node-status", node: "analysis", status: "dispatched" },
      { type: "text", node: "analysis", text: "Visible progress" },
    ]);
  });

  it("reads GET after the lifecycle silence window, whatever else arrived", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    let push: (frame: string) => void = () => {
      throw new Error("the stream did not open");
    };
    const socket = fakeWorkflowFetch({
      stream: (send) => {
        push = send;
        send(DISPATCH);
      },
      read: () => jsonResponse(200, readState({ result: DEFAULT_RESULT })),
    });
    const run = await client(FAKED_URL, undefined, socket.fetch);
    await run.create(request());

    // The window counts lifecycle events only: reaching it with pings and text in between is
    // what makes a ping or a chunk resetting it observable.
    const settled = run.monitor(REMOTE_ID, watcher().view);
    await vi.advanceTimersByTimeAsync(30_000);
    push(`${PING}${textFrame("first text chunk")}`);
    await vi.advanceTimersByTimeAsync(30_000);
    push(`${PING}${textFrame("second text chunk")}`);
    await vi.advanceTimersByTimeAsync(30_000);

    await expect(settled).resolves.toEqual({ status: "completed", result: DEFAULT_RESULT });
    expect(socket.reads()).toBe(1);
  });

  it("reads GET when the endpoint ages the connection out", async () => {
    // No close and no further frames: the connection stays open, so only the `reconnect` frame
    // itself can send the client to GET - neither EOF nor the silence window is in play.
    let push: (frame: string) => void = () => {
      throw new Error("the stream did not open");
    };
    const socket = fakeWorkflowFetch({
      stream: (send) => {
        push = send;
        send(DISPATCH);
      },
      read: () => jsonResponse(200, readState({ result: DEFAULT_RESULT })),
    });
    const run = await client(FAKED_URL, undefined, socket.fetch);
    await run.create(request());
    const w = watcher();

    const settled = run.monitor(REMOTE_ID, w.view);
    await poll(() => expect(w.snapshots.length).toBeGreaterThan(0));
    expect(socket.reads()).toBe(0);

    push(RECONNECT);

    await expect(settled).resolves.toEqual({ status: "completed", result: DEFAULT_RESULT });
    expect(socket.reads()).toBe(1);
  });

  it("hands the wait back as unknown while the endpoint cannot be read, and keeps reading", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const socket = fakeWorkflowFetch({
      stream: (_push, close) => close(),
      read: () => jsonResponse(503, { error: "Temporarily unavailable" }),
    });
    const run = await client(FAKED_URL, undefined, socket.fetch);
    await run.create(request());
    const abort = new AbortController();

    const waiting = run.monitor(REMOTE_ID, watcher(abort.signal).view);
    await vi.advanceTimersByTimeAsync(90_000);
    const degraded = await waiting;
    const readsAtReturn = socket.reads();

    expect(degraded).toEqual({ status: "degraded", observations: 5 });
    expect(readsAtReturn).toBeGreaterThanOrEqual(2);

    const resumed = run.monitor(REMOTE_ID, watcher(abort.signal).view);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(socket.reads(), "the carried delay is owed once, not restarted").toBe(readsAtReturn);
    await vi.advanceTimersByTimeAsync(1);
    await expect(resumed).resolves.toEqual({ status: "degraded", observations: 6 });
    expect(socket.reads()).toBeGreaterThan(readsAtReturn);

    const again = run.monitor(REMOTE_ID, watcher(abort.signal).view);
    await vi.advanceTimersByTimeAsync(1_000);
    abort.abort();
    await expect(again).resolves.toEqual({ status: "aborted" });
  });

  it("hands a refused read back as an unknown state, quoting neither the endpoint nor its key", async () => {
    // A refused read carries no run status, so it is an observation failure like a 5xx: it ends the
    // wait as unknown rather than settling anything (ADR-0013). What it says is the count of failed
    // observations and nothing else - not the endpoint's words, not its URL, not the run's envelope.
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const key = "example-private-key";
    const socket = fakeWorkflowFetch({
      stream: (_push, close) => close(),
      read: () => recordedRead("read-unauthorized"),
    });
    const run = await client(FAKED_URL, key, socket.fetch);

    const waiting = run.monitor(REMOTE_ID, watcher().view);
    await vi.advanceTimersByTimeAsync(90_000);
    const outcome = await waiting;

    expect(outcome).toEqual({ status: "degraded", observations: 5 });
    expect(JSON.stringify(outcome)).not.toContain(key);
    expect(JSON.stringify(outcome)).not.toContain(FAKED_URL);
    expect(JSON.stringify(outcome)).not.toContain("Unauthorized");
  });

  it.for([
    { status: 409, body: { status: "queued", events: [{ text: PRIVATE }] } },
    { status: 200, body: { status: "queued", result: { text: PRIVATE } } },
    {
      status: 500,
      body: { status: "running", events: [{ type: "thinking_delta", text: PRIVATE }], result: { text: PRIVATE } },
    },
    {
      status: 503,
      body: { status: "running", events: [{ type: "thinking_delta", text: PRIVATE }], result: { text: PRIVATE } },
    },
  ])(
    "hands a $status state read that answers nothing it can use back as a count, not the run's envelope",
    async ({ status, body }) => {
      // ADR-0013 reads `status`, `result` and `error` only. The envelope also carries the run's result
      // and journal text, and none of that belongs in the note a failed read hands back.
      vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
      const socket = fakeWorkflowFetch({
        stream: (_push, close) => close(),
        read: () => jsonResponse(status, body),
      });
      const run = await client(FAKED_URL, undefined, socket.fetch);
      await run.create(request());

      const waiting = run.monitor(REMOTE_ID, watcher().view);
      await vi.advanceTimersByTimeAsync(90_000);
      const outcome = await waiting;

      expect(outcome).toEqual({ status: "degraded", observations: 5 });
      expect(JSON.stringify(outcome)).not.toContain(PRIVATE);
    },
  );

  it("takes a failed run's message from GET, never the frame's reason", async () => {
    // The captured journal ends in a `workflow_failed` frame whose text is `reason`, not `error`;
    // only what GET answers for `error` reaches the caller. This endpoint closes the connection as
    // soon as it has answered, so the read below may come from that close: the frame as a trigger
    // is the test after this one.
    const server = await remote({
      run: FAILED_RUN,
      streams: [REPLAY_FAILED_STREAM],
      states: [readState({ status: "failed", error: "Runner lost its lease" })],
    });
    const run = await client(server.url);

    const outcome = await run.monitor(FAILED_RUN, watcher().view);

    expect(outcome).toEqual({ status: "failed", error: "Runner lost its lease" });
  });

  it("reads GET on the workflow_failed frame while the connection is still open", async () => {
    // This fake never closes the connection, so EOF never happens: the frame itself is what sends
    // the client to GET. The captured frame carries `reason`; the answer is a string no captured
    // frame carries, so the outcome also says which field was used.
    const failed = frameOf(REPLAY_FAILED_STREAM, "workflow_failed");
    let push: (frame: string) => void = () => {
      throw new Error("the stream did not open");
    };
    const socket = fakeWorkflowFetch({
      run: FAILED_RUN,
      stream: (send) => {
        push = send;
        send(
          framesOf(REPLAY_FAILED_STREAM)
            .filter((frame) => frame !== failed)
            .join(""),
        );
      },
      read: () => jsonResponse(200, readState({ status: "failed", error: "Runner lost its lease" })),
    });
    const run = await client(FAKED_URL, undefined, socket.fetch);
    await run.create(request());
    const w = watcher();

    const settled = run.monitor(FAILED_RUN, w.view);
    await poll(() => expect(w.snapshots.length).toBeGreaterThan(0));
    expect(socket.reads()).toBe(0);

    push(failed);

    await poll(() => expect(socket.reads()).toBe(1));
    await expect(settled).resolves.toEqual({ status: "failed", error: "Runner lost its lease" });
    expect(socket.reads()).toBe(1);
  });

  it("keeps an echoed key out of the failure reason GET carries", async () => {
    // GET's own `error` is server text too: the run settled remotely, and what it said must not
    // reach the caller carrying the credential the endpoint authenticates with (US-35).
    const key = "example-private-key";
    const server = await remote({
      run: FAILED_RUN,
      streams: [CONTROL_FRAMES],
      states: [readState({ status: "failed", error: `Node died holding ${key}` })],
    });
    const run = await client(server.url, key);

    const outcome = await run.monitor(FAILED_RUN, watcher().view);

    expect(outcome).toEqual({ status: "failed", error: "Node died holding [redacted]" });
  });

  it("reports the failed run across every line of the reason the endpoint recorded", async () => {
    const server = await remote({
      run: FAILED_RUN,
      streams: [REPLAY_FAILED_STREAM],
      reads: [recordedResponse("read-failed")],
    });
    const run = await client(server.url);

    const outcome = await run.monitor(FAILED_RUN, watcher().view);

    expect(outcome).toEqual({
      status: "failed",
      error: "node analysis failed: validator rejected the diff\nsecond line of the failure",
    });
  });

  it("reports the interrupted run GET describes, including the journal-less one", async () => {
    for (const name of ["read-interrupted", "read-known-no-log"] as const) {
      const server = await remote({ streams: [CONTROL_FRAMES], reads: [recordedResponse(name)] });
      const run = await client(server.url);

      const outcome = await run.monitor(server.run, watcher().view);

      expect(outcome).toEqual({ status: "interrupted", error: null });
    }
  });

  it("carries the caller's cancellation into the open connection", async () => {
    // A monitor that stops watching must not leave the endpoint streaming to a socket nobody reads.
    let connecting: AbortSignal | null | undefined;
    const socket = fakeWorkflowFetch({
      stream: () => {},
      read: () => jsonResponse(200, readState()),
    });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      connecting = init?.signal;
      return socket.fetch(input as string, init);
    });
    const run = await client(FAKED_URL);
    await run.create(request());
    const abort = new AbortController();

    const settled = run.monitor(REMOTE_ID, watcher(abort.signal).view);
    await poll(() => expect(connecting).toBeTruthy());
    abort.abort();

    await expect(settled).resolves.toEqual({ status: "aborted" });
    expect(connecting?.aborted).toBe(true);
  });

  it("stops watching and asks for nothing when the caller cancels", async () => {
    const server = await remote({ holdStream: true });
    const run = await client(server.url);
    await run.create(request());
    const abort = new AbortController();

    const settled = run.monitor(server.run, watcher(abort.signal).view);
    await server.streamOpened;
    abort.abort();

    await expect(settled).resolves.toEqual({ status: "aborted" });
    expect(server.requests.filter((entry) => entry.method === "POST" && entry.path.endsWith("/stop"))).toEqual([]);
    expect(readRequests(server)).toEqual([]);
  });

  it("closes the connection the endpoint is still pushing to when the caller cancels", async () => {
    // Only the server can see this: a client that stops reading may keep the socket open, and the
    // endpoint goes on streaming a run nobody is watching.
    const server = await remote({ streams: [DISPATCH], holdStream: true });
    const run = await client(server.url);
    await run.create(request());
    const abort = new AbortController();
    const w = watcher(abort.signal);

    const settled = run.monitor(server.run, w.view);
    await server.streamOpened;
    await w.until(() => w.snapshots.length > 0, settled, "the dispatch reaches the display");
    expect(server.streamSocketsOpen()).toBe(1);

    abort.abort();

    await expect(settled).resolves.toEqual({ status: "aborted" });
    // Event-driven, not polled: the endpoint's own close notification is the witness.
    await server.streamSocketClosed();
  });

  it("aborts a connection it replaces, and the one it settles on", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const connecting: AbortSignal[] = [];
    const socket = fakeWorkflowFetch({
      // Never closed: every connection the endpoint is given stays open on its side.
      stream: (send) => {
        send(DISPATCH + TERMINAL);
      },
      read: (reads) => jsonResponse(200, readState(reads === 1 ? { status: "running" } : { result: DEFAULT_RESULT })),
    });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith("/stream") && init?.signal) connecting.push(init.signal);
      return socket.fetch(input as string, init);
    });
    const run = await client(FAKED_URL);
    await run.create(request());

    const watching = run.monitor(REMOTE_ID, watcher().view);
    // The second connection opens after the pause a running read owes.
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(watching).resolves.toEqual({
      status: "completed",
      result: DEFAULT_RESULT,
    });

    expect(connecting).toHaveLength(2);
    expect(connecting.map((signal) => signal.aborted)).toEqual([true, true]);
  });

  it("publishes nothing to a caller that already has its outcome", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    let push: (frame: string) => void = () => {
      throw new Error("the stream did not open");
    };
    const socket = fakeWorkflowFetch({
      stream: (send) => {
        push = send;
        send(DISPATCH);
      },
      read: () => jsonResponse(200, readState()),
    });
    const run = await client(FAKED_URL, undefined, socket.fetch);
    await run.create(request());
    const abort = new AbortController();
    const w = watcher(abort.signal);

    const settled = run.monitor(REMOTE_ID, w.view);
    await vi.advanceTimersByTimeAsync(0);
    expect(w.snapshots.length).toBeGreaterThan(0);

    abort.abort();
    await expect(settled).resolves.toEqual({ status: "aborted" });

    // The endpoint has not noticed the cancel yet, and keeps pushing.
    push(textFrame("text that arrives after the caller cancelled"));
    await vi.advanceTimersByTimeAsync(0);
    expect(w.snapshots).toHaveLength(1);
  });

  it("sends no Last-Event-Id on any request it makes", async () => {
    // Every connection replays the whole journal: an id from a live connection is not a journal
    // position, so resuming would re-deliver seen frames and skip missed ones (ADR-0013).
    const server = await remote({ holdStream: true });
    const run = await client(server.url);

    await run.create(request());
    const watching = run.monitor(server.run, watcher().view);
    await server.streamOpened;
    await run.stop(server.run);
    await watching;

    expect(new Set(server.requests.map((entry) => entry.path))).toEqual(
      new Set([
        "/api/workflows",
        `/api/workflows/${server.run}/stream`,
        `/api/workflows/${server.run}`,
        `/api/workflows/${server.run}/stop`,
      ]),
    );
    expect(server.requests.map((entry) => entry.lastEventId)).toEqual(server.requests.map(() => undefined));
  });

  it("keeps following the run when the display wiring dies, and says so once", async () => {
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    const socket = fakeWorkflowFetch({
      stream: (send) => {
        send(DISPATCH);
        send(RECONNECT);
      },
      read: () => jsonResponse(200, readState({ result: DEFAULT_RESULT })),
    });
    const run = await client(FAKED_URL, undefined, socket.fetch);
    await run.create(request());

    const outcome = await run.monitor(REMOTE_ID, {
      onUpdate: () => {
        throw new Error("the renderer died");
      },
    });

    expect(outcome).toEqual({ status: "completed", result: DEFAULT_RESULT });
    expect(warnings.mock.calls).toHaveLength(1);
    expect(warnings.mock.calls.flat().join(" ")).toContain('"local"');
    warnings.mockRestore();
  });

  it("does not read a stream whose caller cancelled while it was opening", async () => {
    const opening = deferred<void>();
    const connecting: AbortSignal[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith("/api/workflows")) return jsonResponse(201, { workflow_id: REMOTE_ID, task_id: REMOTE_ID });
      if (!url.endsWith("/stream")) return jsonResponse(404, { error: "Workflow not found" });
      if (init?.signal) connecting.push(init.signal);
      await opening.promise;
      return new Response(lifecycle("workflow_started", "analysis"), {
        headers: { "content-type": "text/event-stream" },
      });
    });
    const abort = new AbortController();
    const w = watcher(abort.signal);
    const run = await client(FAKED_URL);
    await run.create(request());

    const settled = run.monitor(REMOTE_ID, w.view);
    await poll(() => expect(connecting).toHaveLength(1));
    abort.abort();
    opening.resolve();

    await expect(settled).resolves.toEqual({ status: "aborted" });
    expect(w.snapshots).toEqual([]);
    expect(connecting[0]?.aborted).toBe(true);
  });
});

// ── terminal result: GET's value, untouched ──────────────────────────────

describe("terminal result", () => {
  async function outcomeFor(result: unknown): Promise<WorkflowOutcome> {
    const server = await remote({ result });
    const run = await client(server.url);
    return run.monitor(server.run, watcher().view);
  }

  it("hands a completed run's result over untouched", async () => {
    const value = {
      text: "Visible answer",
      usage: { input_tokens: 341 },
      thinking: "private reasoning",
      termination_reason: "max_iterations",
    };

    const outcome = await outcomeFor(value);

    expect(outcome).toEqual({ status: "completed", result: value });
  });

  // `status` is a key a producer node may legitimately store: only the bare single-key marker is
  // the retired completion marker, so a declared output carrying it must still be delivered.
  for (const value of [
    0,
    false,
    { nested: null, values: [1, false] },
    { status: "completed", text: "Declared output" },
  ] as const) {
    it(`treats ${JSON.stringify(value)} as a delivered result`, async () => {
      expect(await outcomeFor(value)).toEqual({ status: "completed", result: value });
    });
  }

  it("reports an empty result slot as a completed run with no result", async () => {
    const server = await remote({
      run: COMPLETED_RUN,
      streams: [REPLAY_COMPLETED_STREAM],
      reads: [recordedResponse("read-completed-empty-result")],
    });
    const run = await client(server.url);

    const outcome = await run.monitor(COMPLETED_RUN, watcher().view);

    expect(outcome).toEqual({ status: "completed", result: null });
  });

  it("refuses the retired marker and names the endpoint and what it failed to deliver", async () => {
    const server = await remote({
      run: COMPLETED_RUN,
      streams: [REPLAY_COMPLETED_STREAM],
      reads: [recordedResponse("read-completed-marker")],
    });
    const run = await client(server.url);

    const outcome = await run.monitor(COMPLETED_RUN, watcher().view);

    expect(outcome.status).toBe("error");
    expect((outcome as { error: string }).error).toContain(server.url);
    expect((outcome as { error: string }).error).toMatch(/result|output/i);
    expect((outcome as { error: string }).error).not.toContain(RECORDED.nodeResult);
  });
});

// ── stop ────────────────────────────────────────────────────────────────

describe("stop", () => {
  it("reports the acknowledged kill and the read it came from", async () => {
    const server = await remote({ holdStream: true });
    const run = await client(server.url, "example-key");

    const stop = await run.stop(server.run);

    expect(stop).toEqual({ ok: true, status: "stopped" });
    const [request] = stopRequests(server);
    expect(request?.authorization).toBe("Bearer example-key");
  });

  for (const status of ["stopped", "already_finished", "interrupted"] as const) {
    it(`maps the ${status} acknowledgement to the caller`, async () => {
      vi.stubGlobal("fetch", async (input: RequestInfo | URL) =>
        String(input instanceof Request ? input.url : input).endsWith("/stop")
          ? jsonResponse(200, { status, workflow_id: REMOTE_ID })
          : jsonResponse(404, {}),
      );
      const run = await client(FAKED_URL);

      expect(await run.stop(REMOTE_ID)).toEqual({ ok: true, status });
    });
  }

  it("reports a stop the endpoint refused, with its reason", async () => {
    const server = await remote({ stopRejection: recordedResponse("stop-unknown") });
    const run = await client(server.url);

    const stop = await run.stop(server.run);

    expect(stop).toEqual({
      ok: false,
      error: expect.stringContaining("Workflow not found"),
      refusal: "HTTP 404: Workflow not found",
    });
    expect((stop as { error: string }).error).toContain(server.url);
  });

  it("keeps an echoed key out of the stop refusal it reports", async () => {
    const key = "example-private-key";
    const server = await remote({
      stopRejection: { status: 409, body: errorBody(`Refusing to stop; credential ${key} is not allowed`) },
    });
    const run = await client(server.url, key);

    const stop = await run.stop(server.run);

    expect(stop).toEqual({
      ok: false,
      error: expect.stringContaining("Refusing to stop"),
      refusal: "HTTP 409: Refusing to stop; credential [redacted] is not allowed",
    });
  });

  it("ends a stop whose local wait was cancelled as the failed stop the ack table expects", async () => {
    const socket = fakeWorkflowFetch({
      stream: (_push, close) => close(),
      read: () => jsonResponse(200, readState()),
      stop: (signal) =>
        new Promise<Response>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    });
    const run = await client(FAKED_URL, undefined, socket.fetch);
    const cancel = new AbortController();

    const waiting = run.stop(REMOTE_ID, cancel.signal);
    cancel.abort();

    await expect(waiting).resolves.toEqual({
      ok: false,
      error: expect.stringContaining("did not answer the stop request"),
      refusal: "the endpoint did not answer the request",
    });
  });

  // Every failed stop carries the short form a hand-back note quotes, and it says no more than
  // this: the note may deny a stop, never speak of one, and it quotes no endpoint detail.
  it("reports a stop answered with no acknowledgement, in the short form the note carries", async () => {
    const socket = fakeWorkflowFetch({
      stream: (_push, close) => close(),
      read: () => jsonResponse(200, readState()),
      stop: () => jsonResponse(200, { workflow_id: REMOTE_ID }),
    });
    const run = await client(FAKED_URL, "example-private-key", socket.fetch);

    const stop = await run.stop(REMOTE_ID);

    expect(stop).toEqual({
      ok: false,
      error: expect.stringContaining("answered the stop request unreadably"),
      refusal: "the endpoint answered with no usable acknowledgement",
    });
    expect((stop as { error: string }).error).toContain(FAKED_URL);
  });

  // A hand-back note quotes `refusal` alone, so the log is where the reason of a stop that never
  // reached the endpoint still reaches someone.
  it("logs the endpoint-named diagnostic of a stop the transport never carried", async () => {
    const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    const socket = fakeWorkflowFetch({
      stream: (_push, close) => close(),
      read: () => jsonResponse(200, readState()),
      stop: async () => {
        throw new Error("socket hang up");
      },
    });
    const run = await client(FAKED_URL, undefined, socket.fetch);

    await run.stop(REMOTE_ID);

    expect(warnings).toHaveBeenCalledTimes(1);
    expect(String(warnings.mock.calls[0]![0])).toContain(`Workflow endpoint "local" (${FAKED_URL})`);
    expect(String(warnings.mock.calls[0]![0])).toContain("socket hang up");
  });
});

// ── monitor continuity: the observation state belongs to the run, not to one wait ──

describe("monitor continuity", () => {
  it("keeps the 2/4/8/16/30/30 read cadence across a hand-back, capped and held", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const start = Date.now();
    const stamps: number[] = [];
    const socket = fakeWorkflowFetch({
      stream: (_push, close) => close(),
      read: () => {
        stamps.push(Date.now() - start);
        return jsonResponse(503, { error: "Temporarily unavailable" });
      },
    });
    const run = await client(FAKED_URL, undefined, socket.fetch);
    await run.create(request());

    const first = run.monitor(REMOTE_ID, watcher().view);
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(first).resolves.toEqual({ status: "degraded", observations: 5 });
    expect(stamps).toEqual([0, 2_000, 6_000, 14_000, 30_000]);

    const second = run.monitor(REMOTE_ID, watcher().view);
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(second).resolves.toEqual({ status: "degraded", observations: 6 });

    const third = run.monitor(REMOTE_ID, watcher().view);
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(third).resolves.toEqual({ status: "degraded", observations: 7 });
    expect(stamps).toEqual([0, 2_000, 6_000, 14_000, 30_000, 60_000, 90_000]);
  });

  it("starts the cadence over only an authoritative running read resets it", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const start = Date.now();
    const stamps: number[] = [];
    const socket = fakeWorkflowFetch({
      stream: (_push, close) => close(),
      read: (reads) => {
        stamps.push(Date.now() - start);
        return reads === 5
          ? jsonResponse(200, readState({ status: "running" }))
          : jsonResponse(503, { error: "Temporarily unavailable" });
      },
    });
    const run = await client(FAKED_URL, undefined, socket.fetch);
    await run.create(request());

    const watching = run.monitor(REMOTE_ID, watcher().view);
    await vi.advanceTimersByTimeAsync(61_000);
    await expect(watching).resolves.toEqual({ status: "degraded", observations: 5 });

    // Four failures, then `running`, then the failures start their count again from the base.
    expect(stamps).toEqual([0, 2_000, 6_000, 14_000, 30_000, 31_000, 33_000, 37_000, 45_000, 61_000]);
  });

  it("reports an authoritative running read to the view, and nothing else", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const socket = fakeWorkflowFetch({
      stream: (_push, close) => close(),
      read: (reads) => jsonResponse(200, readState(reads === 1 ? { status: "running" } : { result: DEFAULT_RESULT })),
    });
    const run = await client(FAKED_URL, undefined, socket.fetch);
    await run.create(request());
    const onRead = vi.fn();

    const watching = run.monitor(REMOTE_ID, { onUpdate: () => {}, onRead });
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(watching).resolves.toEqual({ status: "completed", result: DEFAULT_RESULT });

    expect(onRead.mock.calls).toEqual([["running"]]);
  });

  it("reads GET at the silence deadline of a connection carrying only unknown events", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    let push: (frame: string) => void = () => {
      throw new Error("the stream did not open");
    };
    const socket = fakeWorkflowFetch({
      stream: (send) => {
        push = send;
        send(DISPATCH);
      },
      read: () => jsonResponse(200, readState({ result: DEFAULT_RESULT })),
    });
    const run = await client(FAKED_URL, undefined, socket.fetch);
    await run.create(request());

    const watching = run.monitor(REMOTE_ID, watcher().view);
    // The unknown frames arrive mid-window, not at t=0: pushed at the opening, a client that rearmed
    // the silence clock on any frame would still read at the same 90s and the test would see nothing.
    await vi.advanceTimersByTimeAsync(60_000);
    push(
      ["constructor", "toString", "__proto__", "hasOwnProperty", "future_node_event"]
        .map((name) => `event: ${name}\ndata: {"node_id":"foreign-node"}\n\n`)
        .join(""),
    );
    await vi.advanceTimersByTimeAsync(29_999);
    expect(socket.reads(), "unknown names must not start an early read").toBe(0);

    await vi.advanceTimersByTimeAsync(1);
    expect(socket.reads(), "an unknown frame must not push the silence deadline out").toBe(1);
    await expect(watching).resolves.toEqual({ status: "completed", result: DEFAULT_RESULT });
  });

  it("charges no failed read for a read the wait cancelled", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const start = Date.now();
    const stamps: number[] = [];
    let bodies = 0;
    const transport: typeof fetch = async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith("/api/workflows")) return jsonResponse(201, { workflow_id: REMOTE_ID, task_id: REMOTE_ID });
      if (url.endsWith("/stream")) return new Response(null, { status: 200 });
      stamps.push(Date.now() - start);
      bodies += 1;
      if (bodies <= 4) return jsonResponse(503, { error: "Temporarily unavailable" });
      if (bodies === 6) return jsonResponse(200, readState({ status: "running" }));
      if (bodies >= 7) return jsonResponse(200, readState());
      // The body never arrives; only the request's own cancellation ends this read.
      return new Response(
        new ReadableStream<Uint8Array>({
          start(control) {
            init?.signal?.addEventListener("abort", () => control.error(init.signal?.reason), { once: true });
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const run = await client(FAKED_URL, undefined, transport);
    await run.create(request());
    const abort = new AbortController();

    const waiting = run.monitor(REMOTE_ID, watcher(abort.signal).view);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(stamps).toEqual([0, 2_000, 6_000, 14_000, 30_000]);

    abort.abort();
    await expect(waiting).resolves.toEqual({ status: "aborted" });

    // The cancelled read charged nothing: the next entry owes the four failures' 16s, not the
    // fifth's 30s, and a `running` answer takes the run on from there.
    const resumed = run.monitor(REMOTE_ID, watcher().view);
    await vi.advanceTimersByTimeAsync(16_000);
    expect(stamps).toEqual([0, 2_000, 6_000, 14_000, 30_000, 46_000]);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(resumed).resolves.toEqual({ status: "completed", result: null });
  });

  it("charges a read whose request or body the transport killed, and keeps the growing cadence", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const start = Date.now();
    const stamps: number[] = [];
    const socket = fakeWorkflowFetch({
      stream: (_push, close) => close(),
      read: (reads) => {
        stamps.push(Date.now() - start);
        if (reads === 1) throw new Error("connect ECONNREFUSED 127.0.0.1:4001");
        return new Response(
          new ReadableStream<Uint8Array>({
            start(control) {
              control.error(new Error("socket hang up"));
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const run = await client(FAKED_URL, undefined, socket.fetch);
    await run.create(request());

    const watching = run.monitor(REMOTE_ID, watcher().view);
    await vi.advanceTimersByTimeAsync(30_000);

    await expect(watching).resolves.toEqual({ status: "degraded", observations: 5 });
    expect(stamps).toEqual([0, 2_000, 6_000, 14_000, 30_000]);
  });

  it("reads GET before opening any stream while no read has answered running", async () => {
    const socket = fakeWorkflowFetch({
      stream: (_push, close) => close(),
      read: () => jsonResponse(200, readState({ result: DEFAULT_RESULT })),
    });
    const run = await client(FAKED_URL, undefined, socket.fetch);

    await expect(run.monitor(REMOTE_ID, watcher().view)).resolves.toEqual({
      status: "completed",
      result: DEFAULT_RESULT,
    });

    expect(socket.requests().map((entry) => `${entry.method} ${entry.url}`)).toEqual([
      `GET ${FAKED_URL}/api/workflows/${REMOTE_ID}`,
    ]);
  });

  it("opens its stream only once a read has answered running", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const socket = fakeWorkflowFetch({
      stream: (_push, close) => close(),
      read: (reads) => jsonResponse(200, readState(reads === 1 ? { status: "running" } : { result: DEFAULT_RESULT })),
    });
    const run = await client(FAKED_URL, undefined, socket.fetch);

    const watching = run.monitor(REMOTE_ID, watcher().view);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(watching).resolves.toEqual({
      status: "completed",
      result: DEFAULT_RESULT,
    });

    const runPath = `${FAKED_URL}/api/workflows/${REMOTE_ID}`;
    expect(socket.requests().map((entry) => entry.url)).toEqual([`${runPath}`, `${runPath}/stream`, `${runPath}`]);
  });
});
