/**
 * workflow-client.ts: The HTTP client for one Workflow run.
 *
 * `create` pushes a run; `preview` asks the same route what that run would do, answered by a plan and
 * nothing else. `monitor` follows a created run (SSE for display, GET for state), `stop` asks for a
 * kill. Run state comes from GET alone (ADR-0013); the stream is display-only and its event ids are
 * never read. This per-run client retains retry pacing across hand-backs; the run record retains
 * progress and observation health. The tool waiter only views the run and may return before it ends.
 * Every failure comes back as a domain result, never as an HTTP or transport exception.
 */

import { isAbsolute } from "node:path";
import { errorMessage } from "../utils.ts";
import { targetCarriesCredential } from "./endpoints.ts";
import { createPublicText } from "./public-text.ts";
import { field, parseRecord, record } from "./payload.ts";
import { SseParser } from "./sse.ts";
import { StreamView } from "./stream-view.ts";
import type { WorkflowDisplayItem } from "./stream-view.ts";
import type { WorkflowEndpoint } from "./endpoints.ts";

/** What a run needs: the prompt, the parsed Workflow file, and the workspace the caller chose. */
export interface WorkflowRunRequest {
  prompt: string;
  /** Parsed Workflow file. Its top-level `endpoint` key selects the endpoint and is never sent. */
  definition: Record<string, unknown>;
  /**
   * The workspace the caller chose, supplied verbatim from the tool's `path`. `undefined` means none
   * was chosen and the request carries no `workspace` field at all; a supplied value that is not an
   * absolute directory is refused before the request, and nothing here ever supplies a directory of
   * its own.
   */
  workspace?: unknown;
}

export type WorkflowCreate = { ok: true; workflowId: string } | { ok: false; error: string };

/**
 * One node of the endpoint's plan: the strategy it resolved to and the tools it granted. An empty
 * grant is the answer "no tools", not a missing one.
 */
export interface WorkflowPlanNode {
  id: string;
  strategy: string;
  tools: readonly string[];
}

/** The endpoint's resolved wiring for a submitted graph: what a preview answers with, and no run. */
export interface WorkflowPlan {
  name: string | null;
  entryNode: string | null;
  outputNode: string | null;
  /** The workspace the endpoint resolved, or `null` when the request selected none. */
  workspacePath: string | null;
  nodes: readonly WorkflowPlanNode[];
}

/** What a preview request leaves the caller: the endpoint's plan, or the reason there is none. */
export type WorkflowPreview = { ok: true; plan: WorkflowPlan } | { ok: false; error: string };

/** UTF-8 byte cap the endpoint enforces with a 422; checked before anything is sent. */
const PROMPT_MAX_BYTES = 10_000;
/** Deadline for one create, read or stop request. */
const REQUEST_DEADLINE_MS = 10_000;
/** Longest wait between two lifecycle events before reading GET to confirm the run. */
const LIFECYCLE_SILENCE_MS = 90_000;
/** Pause before reopening a connection GET says is still live. */
const RECONNECT_DELAY_MS = 1_000;
/** Read-failure backoff: it grows, is capped, and never gives up on its own. */
const READ_BACKOFF_START_MS = 2_000;
const READ_BACKOFF_CAP_MS = 30_000;
/** Failed reads after which a foreground wait is handed back as degraded. */
const FAILED_READS_BEFORE_DEGRADED = 5;

export interface WorkflowClientOptions {
  fetch?: typeof fetch;
  /** Every endpoint key the configuration offers, named when this endpoint never answers (US-21). */
  endpointNames?: string[];
}

/** How a caller follows a run: display snapshots for the caller to paint, and a cancel signal. */
export interface WorkflowView {
  /** Complete display state for the current connection; a new connection replaces the last. */
  onUpdate(items: readonly WorkflowDisplayItem[]): void;
  /** Called when an authoritative read answers `running`, never for any other state. */
  onRead?: (state: "running") => void;
  signal?: AbortSignal;
}

/**
 * What one monitor wait returns. `completed`, `failed` and `interrupted` come from GET; `error`
 * rejects the retired completion marker. `aborted` is local cancellation, not a server state.
 * `degraded` reports how many observations failed without the run saying anything; the caller owns
 * what that means, because only the caller knows its own run id and what it asked the endpoint.
 * Stop acknowledgements are reported separately.
 */
export type WorkflowOutcome =
  | { status: "completed"; result: unknown }
  | { status: "failed" | "interrupted"; error: string | null }
  | { status: "aborted" }
  | { status: "degraded"; observations: number }
  | { status: "error"; error: string };

/** The three answers the endpoint gives to a stop request. */
const STOP_STATUSES = ["stopped", "already_finished", "interrupted"] as const;

/** Why an id naming no run is refused before a request is sent; see `segmentOf`. */
const ROUTELESS =
  "it has no path segment: an empty id routes the collection route, `.` and `..` are deleted by the " +
  "URL parser, and a lone surrogate has no encoding";

type StopStatus = (typeof STOP_STATUSES)[number];

/**
 * The endpoint's three-way stop acknowledgement, or the reason it did not acknowledge. `refusal` is
 * that failure in the short form a hand-back note quotes: no endpoint name, URL or transport detail,
 * and no `stop`-family word of its own, because a note may deny a stop but never speak of one.
 * `error` is the same failure named by the endpoint it happened against: `stop` logs it, because the
 * note carries none of that detail.
 */
export type WorkflowStop = { ok: true; status: StopStatus } | { ok: false; error: string; refusal: string };

export interface WorkflowClient {
  create(request: WorkflowRunRequest): Promise<WorkflowCreate>;
  /** The same authenticated create body with `dry_run` set: the endpoint's plan, and no run to follow. */
  preview(request: WorkflowRunRequest): Promise<WorkflowPreview>;
  monitor(workflowId: string, view: WorkflowView): Promise<WorkflowOutcome>;
  /** `signal` cancels the local wait for the acknowledgement; it retracts nothing already sent. */
  stop(workflowId: string, signal?: AbortSignal): Promise<WorkflowStop>;
}

type Answer =
  | { ok: true; status: number; body: string }
  | { ok: false; kind: "cancelled" | "transport"; reason: string };

/** A route the join can append: an unrooted tail would extend the base's host instead. */
type Route = `/${string}`;

export function createWorkflowClient(endpoint: WorkflowEndpoint, options: WorkflowClientOptions = {}): WorkflowClient {
  const transport = options.fetch ?? fetch;
  const key = endpoint.apiKey;
  const base = endpoint.url;
  const published = createPublicText(key);
  // Observation state lives here because one client is one run's: a hand-back leaves this where it
  // is and the next `monitor` entry continues from it, so the backoff never restarts at the base.
  let failedReads = 0;
  let lastKnown: "running" | "unknown" = "unknown";
  let bypassNextDelay = false;

  /** One route of the run's validated base - never an absolute path resolved against it. */
  function url(route: Route): string {
    return `${base}${route}`;
  }

  /**
   * Why an id the endpoint answered cannot become this run's routes, or nothing when it can. The
   * routes are assembled by `runRoutes` - the same assembly the requests use - because the credential
   * a minted id spells can span the joins between the route, the id and its suffixes.
   */
  function unusableId(id: string): string | null {
    if (!literalSegment(id)) return "the workflow id it answered is not a literal path segment";
    if (key === undefined) return null;
    const routes = runRoutes(id);
    const carries = [routes.read, routes.stream, routes.stop].some((route) => targetCarriesCredential(url(route), key));
    return carries ? "the workflow id it answered spells the run's credential in its request path" : null;
  }

  /** A failure named by the endpoint it happened against, in text safe to publish. */
  function fault(what: string, detail: string): string {
    return published.shown(`Workflow endpoint "${endpoint.name}" (${base}) ${what}: ${detail}`).trim();
  }

  /** Why a request or a read task died: the message, plus the cause's when the transport nested one. */
  function failureReason(reason: unknown): string {
    if (!(reason instanceof Error)) return errorMessage(reason);
    const cause = reason.cause;
    return cause instanceof Error ? `${errorMessage(reason)}: ${errorMessage(cause)}` : errorMessage(reason);
  }

  async function answer(method: "GET" | "POST", path: Route, body?: string, signal?: AbortSignal): Promise<Answer> {
    const opened = await open(method, path, body, signal);
    if (!opened.ok) return opened;
    try {
      return { ok: true, status: opened.response.status, body: await opened.response.text() };
    } catch (reason) {
      // A body read that died because the caller went away is a cancellation, not a failure the
      // endpoint owes a read attempt for.
      return { ok: false, kind: signal?.aborted ? "cancelled" : "transport", reason: failureReason(reason) };
    } finally {
      opened.close();
    }
  }

  /**
   * One request with the endpoint's key and no cross-origin redirect, with two handles: `finish()`
   * ends the connect deadline, which a stream outlives; `close()` ends the request, and the caller
   * must call it once it is done with the body, or the endpoint keeps streaming to a socket nobody
   * reads. A stream bounds itself with the silence window instead of the deadline.
   */
  async function open(
    method: "GET" | "POST",
    path: Route,
    body?: string,
    signal?: AbortSignal,
  ): Promise<
    | { ok: true; response: Response; finish: () => void; close: () => void }
    | { ok: false; kind: "cancelled" | "transport"; reason: string }
  > {
    const controller = new AbortController();
    const deadline = setTimeout(
      () => controller.abort(new Error(`timed out after ${REQUEST_DEADLINE_MS}ms`)),
      REQUEST_DEADLINE_MS,
    );
    const abort = () => controller.abort(new Error("cancelled"));
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const response = await transport(url(path), {
        method,
        redirect: "error",
        signal: controller.signal,
        headers: {
          ...(key ? { authorization: `Bearer ${key}` } : {}),
          ...(body ? { "content-type": "application/json" } : {}),
        },
        ...(body ? { body } : {}),
      });
      return { ok: true, response, finish, close };
    } catch (reason) {
      // Nothing was established, so there is no handle to hand back and nothing to keep open.
      close();
      return { ok: false, kind: signal?.aborted ? "cancelled" : "transport", reason: failureReason(reason) };
    }

    function finish(): void {
      clearTimeout(deadline);
    }

    function close(): void {
      finish();
      signal?.removeEventListener("abort", abort);
      // A stream the caller walked away from is the one thing that must not stay open remotely.
      controller.abort(new Error("the request is over"));
    }
  }

  /**
   * The endpoint's own reason for refusing something, in the fields it sends to explain itself:
   * `errors[]` with its `code`, `field` and `message`, else the one-line `error`. A body with neither
   * says nothing - its bytes are never quoted, because a route's body carries run data as often as it
   * carries an explanation, and a refusal that had one put it in these fields.
   */
  function reason(body: string): string | null {
    const stated = parseRecord(body);
    const errors = errorsOf(stated);
    if (errors.length > 0)
      return errors
        .map(refusalLine)
        .map((line) => published.bounded(line))
        .join("; ");
    const message = field(stated, "error");
    return message === undefined ? null : published.bounded(message);
  }

  /** Why a request never left this client, in text that is safe to publish. */
  function notSent(problem: string): string {
    return published.shown(`Workflow request was not sent: ${problem}`);
  }

  /** The endpoints to choose between, when a request that never answered makes that the question. */
  function endpointSuffix(): string {
    const names = options.endpointNames ?? [];
    return names.length === 0 ? "" : ` Configured endpoints: ${names.join(", ")}.`;
  }

  /** A refusal the caller can read: the endpoint's structured reason, or a generic diagnostic. */
  function refusal(status: number, body: string): string {
    return `HTTP ${status}: ${reason(body) ?? UNSTRUCTURED_REFUSAL}`;
  }

  return {
    async create(request): Promise<WorkflowCreate> {
      const invalid = promptProblem(request.prompt) ?? workspaceProblem(request.workspace);
      if (invalid) return { ok: false, error: notSent(invalid) };

      const sent = await answer("POST", CREATE_ROUTE, JSON.stringify(runBody(request, false)));
      if (!sent.ok) {
        // Nothing answered, so the reader's question is which endpoint to send to. A rejection came
        // from the endpoint the run was sent to, and carries the server's own words alone.
        return unknownOutcome(sent.reason, endpointSuffix());
      }
      if (sent.status < 200 || sent.status >= 300) {
        return { ok: false, error: fault("rejected the run", refusal(sent.status, sent.body)) };
      }
      const workflowId = runId(sent.body);
      if (workflowId === null)
        return { ok: false, error: fault("created a run it did not identify", "the response carried no workflow id") };
      const unusable = unusableId(workflowId);
      if (unusable) return unknownOutcome(unusable);
      lastKnown = "running";
      return { ok: true, workflowId };
    },

    async preview(request): Promise<WorkflowPreview> {
      const invalid = promptProblem(request.prompt) ?? workspaceProblem(request.workspace);
      if (invalid) return { ok: false, error: notSent(invalid) };

      // The same route and the same body a run takes, with `dry_run` added: a preview is a question
      // about this graph, not a second dispatcher.
      const sent = await answer("POST", CREATE_ROUTE, JSON.stringify(runBody(request, true)));
      if (!sent.ok)
        return {
          ok: false,
          error: fault(
            "has no preview to report",
            `${sent.reason}. The preview request was sent once and not retried.${endpointSuffix()}`,
          ),
        };
      if (sent.status < 200 || sent.status >= 300) {
        return { ok: false, error: fault("refused the preview", refusal(sent.status, sent.body)) };
      }
      // A preview is the 200 preview shape and nothing else: another 2xx - a create receipt, an
      // accepted that names nothing - is not an answer about this graph, even when its body carries
      // a plan-shaped object. The completeness check is relative to this request, because the
      // workspace a plan owes is the one this request selected.
      const plan = sent.status === 200 ? readPlan(sent.body, workspaceField(request.workspace) !== null) : null;
      // An answer this client cannot read as a plan is never a create to follow and never a request to
      // send again: only the endpoint decides what a preview is, and it already answered.
      if (plan === null)
        return {
          ok: false,
          error: fault(
            "answered no preview plan",
            "the response carried no plan this client can read; the preview request was sent once and not retried",
          ),
        };
      return { ok: true, plan };
    },

    async monitor(workflowId, view): Promise<WorkflowOutcome> {
      // Refused here rather than read: an id that names no route cannot be fixed by retrying, so it
      // must not enter the backoff a failed read earns. `create` gates its own id already; this is
      // the entry that takes an id from elsewhere.
      if (segmentOf(workflowId) === null)
        return { status: "error", error: fault("was given an id that names no run", ROUTELESS) };
      // The delay a failed read owed is carried, not cancelled: a re-entry after a hand-back waits
      // it out before its first read. Only a non-`stopped` stop acknowledgement skips the delay.
      if (bypassNextDelay) bypassNextDelay = false;
      else if (failedReads > 0) await sleep(readBackoff(failedReads), view.signal);
      while (!view.signal?.aborted) {
        // A stream opens only while the last known state is `running` (a create or a read that
        // answered so); while it is not, the read is the only voice, and no open connection can
        // defer it.
        if (lastKnown === "running") {
          await push(workflowId, view);
          if (view.signal?.aborted) return { status: "aborted" };
        }

        const run = await read(workflowId, view.signal);
        // A read that answered after the wait was cancelled belongs to a caller that is gone: it
        // charges no failure and changes no state.
        if (view.signal?.aborted || run.kind === "cancelled") return { status: "aborted" };
        if (run.kind === "unreachable") {
          failedReads += 1;
          lastKnown = "unknown";
          if (failedReads >= FAILED_READS_BEFORE_DEGRADED) return { status: "degraded", observations: failedReads };
          await sleep(readBackoff(failedReads), view.signal);
          continue;
        }

        failedReads = 0;
        if (run.kind === "running") {
          lastKnown = "running";
          view.onRead?.("running");
          await sleep(RECONNECT_DELAY_MS, view.signal);
          continue;
        }
        return terminal(run);
      }
      return { status: "aborted" };
    },

    async stop(workflowId, signal): Promise<WorkflowStop> {
      const ack = await sendStop(workflowId, signal);
      // The run's note quotes `refusal` alone, so this is where the endpoint-named reason is left.
      if (!ack.ok) console.warn(`[pi-subagents-lite] ${ack.error}`);
      return ack;
    },
  };

  /**
   * A create that never answered usefully: the run may exist remotely, and it was sent exactly once.
   * `suffix` is what only this failure knows - the endpoints to choose between when nothing answered.
   */
  function unknownOutcome(detail: string, suffix = ""): WorkflowCreate {
    return {
      ok: false,
      error: fault(
        "has an unknown outcome",
        `${detail}. The run may still be running remotely; it was not retried.${suffix}`,
      ),
    };
  }

  /**
   * A stop the endpoint did not confirm, in its two forms: `error` names the endpoint it failed
   * against, and `refusal` is the short reason a hand-back note can quote.
   */
  function stopFailure(what: string, detail: string, refusal: string): WorkflowStop {
    return { ok: false, error: fault(what, detail), refusal };
  }

  /** One stop request and its acknowledgement, or the reason it did not arrive. */
  async function sendStop(workflowId: string, signal?: AbortSignal): Promise<WorkflowStop> {
    if (segmentOf(workflowId) === null)
      return stopFailure("did not send the stop request", ROUTELESS, "the run id names no request route");
    // Any stop request takes the stream away: the run's own state after a stop is whatever the
    // next authoritative read says.
    lastKnown = "unknown";
    const sent = await answer("POST", runRoutes(workflowId).stop, undefined, signal);
    if (!sent.ok)
      return stopFailure("did not answer the stop request", sent.reason, "the endpoint did not answer the request");
    if (sent.status < 200 || sent.status >= 300) {
      const refusalText = refusal(sent.status, sent.body);
      return stopFailure("refused the stop request", refusalText, refusalText);
    }
    const status = stopStatus(sent.body);
    if (!status)
      return stopFailure(
        "answered the stop request unreadably",
        `no stop status in ${published.bounded(sent.body)}`,
        "the endpoint answered with no usable acknowledgement",
      );
    // An acknowledgement that is not `stopped` says the run's own state must be read now: the
    // next entry skips its owed delay for exactly that one authoritative read.
    if (status !== "stopped") bypassNextDelay = true;
    return { ok: true, status };
  }

  /**
   * One SSE connection: display state is rebuilt from scratch, the silence clock is armed by
   * lifecycle frames only, and the connection ends on close, on silence, or on a terminal frame.
   * The wait ends on that trigger alone — a stream that stops yielding must not hold the caller,
   * because only GET can say what the run is (ADR-0013).
   */
  async function push(workflowId: string, view: WorkflowView): Promise<void> {
    const controller = new AbortController();
    const abort = () => reconcile();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let done!: () => void;
    const waiting = new Promise<void>((resolve) => {
      done = resolve;
    });
    const reconcile = () => {
      if (timer !== undefined) clearTimeout(timer);
      controller.abort(new Error("the connection is over"));
      done();
    };
    const arm = () => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(reconcile, LIFECYCLE_SILENCE_MS);
    };
    const connection = new StreamView();
    view.signal?.addEventListener("abort", abort, { once: true });
    void readStream(workflowId, view, connection, controller.signal, arm, reconcile).catch((reason) => {
      // A read task that died on its own must neither leave the wait unresolved nor die quietly.
      console.warn(`[pi-subagents-lite] ${fault("stopped following its own connection", failureReason(reason))}`);
      reconcile();
    });
    await waiting;
    if (timer !== undefined) clearTimeout(timer);
    view.signal?.removeEventListener("abort", abort);
  }

  async function readStream(
    workflowId: string,
    view: WorkflowView,
    connection: StreamView,
    signal: AbortSignal,
    arm: () => void,
    reconcile: () => void,
  ): Promise<void> {
    const opened = await open("GET", runRoutes(workflowId).stream, undefined, signal);
    if (!opened.ok) {
      reconcile();
      return;
    }
    try {
      // The connect deadline ends here; from now on the lifecycle silence window bounds the run.
      opened.finish();
      if (opened.response.ok && opened.response.body) {
        arm();
        const parser = new SseParser();
        for await (const text of streamed(opened.response.body)) {
          let changed = false;
          let lifecycle = false;
          let ending = false;
          for (const frame of parser.push(text)) {
            const effect = connection.apply(frame);
            changed ||= effect.changed;
            lifecycle ||= effect.lifecycle;
            if (effect.reconcile) {
              ending = true;
              break;
            }
          }
          if (lifecycle) arm();
          // A wait that has ended belongs to a caller that is gone: nothing more reaches it.
          if (changed && !signal.aborted) view.onUpdate(connection.snapshot());
          if (ending) break;
        }
      }
    } finally {
      // Reconnect or settle, the connection this wait used is over either way.
      opened.close();
      reconcile();
    }
  }

  /**
   * The connection's text, transport only: a read that breaks or is cancelled ends the iteration
   * quietly, because a connection that broke says nothing about the run's state (ADR-0013). The
   * decoder and the caller's renderer run outside here, so their bugs are not mistaken for one.
   */
  async function* streamed(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) return;
        yield decoder.decode(next.value, { stream: true });
      }
    } catch {
      return;
    } finally {
      reader.releaseLock();
    }
  }

  /**
   * GET, read for `status`, `result` and `error` only: its `events` array is not a source. A read
   * that answered nothing usable is reported as a failed observation, never in the endpoint's words:
   * the envelope a bad read carries is the run's own text whatever its status said.
   */
  async function read(
    workflowId: string,
    signal?: AbortSignal,
  ): Promise<
    | { kind: "cancelled" }
    | { kind: "unreachable" }
    | { kind: "running" }
    | { kind: "terminal"; status: TerminalStatus; result: unknown; error: string | null }
  > {
    const polled = await answer("GET", runRoutes(workflowId).read, undefined, signal);
    if (!polled.ok) return polled.kind === "cancelled" ? { kind: "cancelled" } : { kind: "unreachable" };
    if (polled.status < 200 || polled.status >= 300) return { kind: "unreachable" };
    const body = parseRecord(polled.body);
    const status = RUN_STATUSES.find((known) => known === body?.status);
    if (!body || !status) return { kind: "unreachable" };
    if (status === "running") return { kind: "running" };
    return {
      kind: "terminal",
      status,
      result: body.result,
      error: typeof body.error === "string" ? body.error : null,
    };
  }

  /** GET's terminal state, with GET's payload in publishable text. The marker is refused, never answered. */
  function terminal(run: { status: TerminalStatus; result: unknown; error: string | null }): WorkflowOutcome {
    if (run.status !== "completed") {
      return { status: run.status, error: run.error === null ? null : published.shown(run.error) };
    }
    // GET always carries the key (recorded/PROVENANCE.md); a missing one still means "no output",
    // never an undefined reaching the caller.
    const result = run.result === undefined ? null : run.result;
    const marker = record(result);
    if (marker && Object.keys(marker).length === 1 && marker.status === "completed") {
      return {
        status: "error",
        error: fault(
          "delivered no terminal result",
          'a completed run answered with the retired completion marker {"status":"completed"} instead of the ' +
            "workflow's declared output, so this endpoint does not deliver terminal results",
        ),
      };
    }
    return { status: "completed", result };
  }
}

const RUN_STATUSES = ["running", "completed", "failed", "interrupted"] as const;

type RunStatus = (typeof RUN_STATUSES)[number];

/** The growing, capped pause owed after `failed` consecutive failed reads. */
function readBackoff(failed: number): number {
  return Math.min(READ_BACKOFF_START_MS * 2 ** (failed - 1), READ_BACKOFF_CAP_MS);
}

/** The states GET settles a run in; `running` is never one of them. */
type TerminalStatus = Exclude<RunStatus, "running">;

function stopStatus(body: string): StopStatus | null {
  return STOP_STATUSES.find((known) => known === parseRecord(body)?.status) ?? null;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const wake = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", wake);
      resolve();
    };
    const timer = setTimeout(wake, ms);
    signal?.addEventListener("abort", wake, { once: true });
  });
}

/** The id the endpoint created the run under, or nothing when its answer named none. */
function runId(body: string): string | null {
  return field(parseRecord(body), "workflow_id") ?? null;
}

/**
 * The three routes one run is followed on. One assembly serves the requests and the admission that
 * gates them, so a check of a run's target cannot fall behind the target actually sent.
 *
 * Precondition: the id is `segmentOf`-routable. Both entries that take an id from elsewhere
 * (`monitor`, `stop`) refuse otherwise, and `create` gates the id it read from the endpoint.
 */
function runRoutes(workflowId: string): { read: Route; stream: Route; stop: Route } {
  const segment = encodeURIComponent(workflowId);
  return {
    read: `/api/workflows/${segment}`,
    stream: `/api/workflows/${segment}/stream`,
    stop: `/api/workflows/${segment}/stop`,
  };
}

/**
 * Whether an id arrives as the bytes its path segment travels as. A segment `encodeURIComponent`
 * changes is a spelling a forwarding hop can rewrite, so `create` refuses it. The empty segment is
 * not reachable through `create`, which reads the id through `field` (non-empty by construction);
 * it is refused because a later caller that admits an id from elsewhere must not re-derive that an
 * empty segment routes the collection route.
 */
function literalSegment(id: string): boolean {
  return segmentOf(id) === id;
}

/** The id as its path segment travels, or nothing for an id that names no route: an empty segment
 * routes the collection route, `.` and `..` are deleted by the URL parser (the encoder leaves both
 * alone), and a lone surrogate has no encoding. */
function segmentOf(id: string): string | null {
  let encoded: string;
  try {
    encoded = encodeURIComponent(id);
  } catch {
    return null;
  }
  return encoded === "" || encoded === "." || encoded === ".." ? null : encoded;
}

/** The one route a run or its preview is submitted on. */
const CREATE_ROUTE: Route = "/api/workflows";

/** What an endpoint that answers a refusal with neither `errors[]` nor `error` is said to have done. */
const UNSTRUCTURED_REFUSAL = "the endpoint gave no structured reason for the refusal";

function promptProblem(prompt: string): string | null {
  if (prompt.trim() === "") return "a workflow run needs a non-empty prompt";
  const bytes = Buffer.byteLength(prompt, "utf8");
  if (bytes > PROMPT_MAX_BYTES) {
    return `the prompt is ${bytes} bytes and this endpoint accepts at most ${PROMPT_MAX_BYTES.toLocaleString("en-US")} of them`;
  }
  return null;
}

/** The create body: the graph as authored, plus the request-level fields the caller's choice selects. */
function runBody(request: WorkflowRunRequest, dryRun: boolean): Record<string, unknown> {
  const { endpoint: _endpoint, ...config } = request.definition;
  const workspace = workspaceField(request.workspace);
  return {
    prompt: request.prompt,
    ...(dryRun ? { dry_run: true } : {}),
    ...(workspace === null ? {} : { workspace }),
    workflow_config: config,
  };
}

/** The request's `workspace` field, or nothing when the caller named no usable workspace. */
function workspaceField(supplied: unknown): { mode: "path"; path: string } | null {
  return typeof supplied === "string" && isAbsolute(supplied) ? { mode: "path", path: supplied } : null;
}

/** Why a supplied workspace cannot be sent; nothing when it is usable or omitted. */
function workspaceProblem(supplied: unknown): string | null {
  if (supplied === undefined || workspaceField(supplied) !== null) return null;
  const given =
    typeof supplied === "string"
      ? `the path ${JSON.stringify(supplied)} is not an absolute directory`
      : `the path was given as ${named(supplied)}, which is not a directory path`;
  return `${given}; pass an absolute directory, or omit the path so the run carries no workspace at all`;
}

/** The refusal entries a body carries, in order; a body that sends none is not a structured refusal. */
function errorsOf(payload: Record<string, unknown> | null): Record<string, unknown>[] {
  const errors = payload?.errors;
  if (!Array.isArray(errors)) return [];
  return errors.map((entry) => record(entry)).filter((entry): entry is Record<string, unknown> => entry !== null);
}

/** One refusal entry as the caller reads it: what it failed on, the endpoint's words, and the code. */
function refusalLine(entry: Record<string, unknown>): string {
  const offender = field(entry, "field") ?? "the request";
  const message = field(entry, "message") ?? "was refused";
  const code = field(entry, "code");
  return code === undefined ? `${offender}: ${message}` : `${offender}: ${message} (${code})`;
}

/**
 * The plan a preview answered, or nothing when its body carries no complete plan for this request: a
 * plan missing any wiring the caller is shown - a node's strategy, its tool grant, the selected
 * workspace - would report wiring the endpoint never resolved, so it is an unreadable answer rather
 * than a partial preview.
 *
 * `workspaceSelected` is what makes completeness relative to the request: the endpoint names the
 * workspace it was given and answers `null` when it was given none.
 */
function readPlan(body: string, workspaceSelected: boolean): WorkflowPlan | null {
  const plan = record(parseRecord(body)?.plan);
  // An admitted graph always has at least one node, so a plan naming none says nothing about wiring.
  if (!plan || !Array.isArray(plan.nodes) || plan.nodes.length === 0) return null;
  const nodes: WorkflowPlanNode[] = [];
  for (const entry of plan.nodes) {
    const node = planNode(entry);
    // A node this client cannot fully read makes the whole plan unreadable: a partial plan would
    // report the wiring of a graph the endpoint did not answer with.
    if (node === null) return null;
    nodes.push(node);
  }
  const workspacePath = workspaceOf(plan, workspaceSelected);
  if (workspacePath === undefined) return null;
  return {
    name: field(plan, "name") ?? null,
    entryNode: field(plan, "entry_node") ?? null,
    outputNode: field(plan, "output_node") ?? null,
    workspacePath,
    nodes,
  };
}

/**
 * The workspace the plan resolves, or `undefined` when it does not answer this request's: a nameable
 * path where the request selected one, and nothing where it selected none. The path is the endpoint's
 * own canonical spelling, so it is reported and never compared with the value that was sent.
 */
function workspaceOf(plan: Record<string, unknown>, workspaceSelected: boolean): string | null | undefined {
  const selected = plan.workspace;
  if (selected === undefined || selected === null) return workspaceSelected ? undefined : null;
  return field(record(selected), "path");
}

/**
 * One plan node's resolved wiring, or nothing when it leaves any of it unstated: the id the caller
 * reads the node by, the strategy the endpoint resolved, and the tools it granted.
 */
function planNode(value: unknown): WorkflowPlanNode | null {
  const node = record(value);
  if (!node) return null;
  const id = field(node, "id");
  const strategy = field(node, "strategy");
  if (!id || !strategy || !Array.isArray(node.tools)) return null;
  const tools = node.tools.filter((tool): tool is string => typeof tool === "string");
  // A grant naming anything but a tool name is a wiring this client cannot report.
  return tools.length === node.tools.length ? { id, strategy, tools } : null;
}

/** A supplied value named in a message: strings quoted, anything else by its kind. */
function named(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (value === null) return "null";
  if (typeof value === "object") return Array.isArray(value) ? "a list" : "an object";
  return `a ${typeof value}`;
}
