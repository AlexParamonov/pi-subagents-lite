/**
 * agent-manager.ts — Tracks agents, per-model concurrency, background execution.
 *
 * Supports per-model and per-provider concurrency limits with queuing.
 */

import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { continueAgentSession, runAgent, type RunResult } from "./agent-runner.ts";
import { disposeChildSession } from "./session-teardown.ts";
import { reapSessionProcesses } from "./process-reaper.ts";
import { AgentOutputLog } from "./output-file.ts";
import { Watchdog } from "./watchdog.ts";
import { getStore } from "../shell.ts";
import {
  isActiveRecord,
  type AgentRecord,
  type RunCallbacks,
  type StopInitiator,
  type WatchdogStopDetail,
  type SpawnConfig,
  type WorkflowRunInfo,
  type WorkflowSettlementStatus,
} from "../types.ts";
import type { SubagentType } from "./types.ts";
import { getAgentConfig } from "./agent-types.ts";
import { addUsage, getLifetimeTotal, getSessionContextPercent } from "./usage.ts";
import { errorMessage, toSingleLine } from "../utils.ts";
import { DEFAULT_GRACE_TURNS } from "../config/config-io.ts";

export const WATCHDOG_TICK_MS = 5_000;

/** Milliseconds in one minute (config timeout thresholds are stored in minutes). */
const MINUTE_MS = 60_000;

/** Exact error message for queued agents that never start because the manager disposed (US-9). */
const DISPOSE_QUEUED_MESSAGE = "Agent manager disposed before the queued agent could start.";

/** UUID prefix length for agent IDs stored in the agents map (uniqueness). */
const AGENT_ID_PREFIX_LENGTH = 17;

const DEFAULT_CONCURRENCY_LIMIT = 4;

function formatModelError(
  type: SubagentType,
  model: { provider: string; id: string } | undefined,
  providerError: string,
): string {
  const sanitizedError = toSingleLine(providerError);
  return model ? `${type} (${model.provider}/${model.id}): ${sanitizedError}` : `${type}: ${sanitizedError}`;
}

export interface ConcurrencyConfig {
  /** Default concurrency limit for models not in the models or providers map. */
  default: number;
  /** Per-provider concurrency limits keyed by provider name (e.g. "llamacpp"). */
  providers?: Record<string, number>;
  /** Per-model concurrency limits keyed by "provider/modelId". */
  models?: Record<string, number>;
}

type OnAgentComplete = (record: AgentRecord) => void;
type OnAgentStart = (record: AgentRecord) => void;
/** A record's live view changed while no waiter owns the repaint (progress, a note written or cleared). */
type OnRecordTouched = (record: AgentRecord) => void;

interface ConcurrencySlot {
  limit: number;
  running: number;
}

/**
 * A run the session owns: how its own execution ends, plus the record once it has one. Membership in
 * `workflowClaims` is the whole of "the session still owns it", so nothing else has to be kept in step.
 */
interface WorkflowClaim {
  onEnd(reason: "stop" | "shutdown"): void;
  record?: AgentRecord;
}

interface SpawnArgs {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  type: SubagentType;
  prompt: string;
  options: SpawnOptions;
}

/** What a Workflow run's record is made of: the frozen run, and the call that made it. */
export interface WorkflowRunRegistration {
  workflow: WorkflowRunInfo;
  /** Row/widget headline for the run. */
  description: string;
  /** The checkout the endpoint runs in, when the caller selected a workspace. */
  worktreePath?: string;
  /** The branch the endpoint checks out, when the caller selected one. */
  branch?: string;
  toolCallId?: string;
  /** Foreground call's abort signal: Esc reaches the record's stop path, like ADR-0005. */
  signal?: AbortSignal;
  /**
   * How the run was launched, recorded the way a subagent records its own. Only an explicit
   * background launch sets it, and the tool row reads it to keep showing its launch receipt.
   */
  runInBackground?: boolean;
  /** Kept for the record's lifetime so the UI-notify fallback reaches any later nudge. */
  spawnCtx?: ExtensionContext;
}

/**
 * One run's claim on the session, from before its first request until its local observation ends.
 * `register` is the only way a Workflow record comes to exist, and it gives up once the session is
 * gone, so a create answer that lands after shutdown reaches nothing.
 */
export interface WorkflowRunOwnership {
  /** The run's record, or undefined when the session ended before the run had one. */
  register(args: WorkflowRunRegistration): AgentRecord | undefined;
  /** Give the claim back: this run is never going to have a record. */
  abandon(): void;
}

export interface SpawnOptions extends SpawnConfig, RunCallbacks {
  isBackground?: boolean;
  onBackgroundPromotion?: () => void;
  /** Parent abort signal; detached if the child promotes to background. */
  signal?: AbortSignal;
}

export class AgentManager {
  private agents = new Map<string, AgentRecord>();
  private watchdog = new Watchdog();
  private watchdogInterval: ReturnType<typeof setInterval>;
  private onComplete?: OnAgentComplete;
  private onStart?: OnAgentStart;
  private onRecordTouched?: OnRecordTouched;

  /** Completion-gate resolvers for every spawned record, keyed by agent id. The gate
   * (record.execution.promise) is created at spawn and opened exactly once at the record's
   * terminal transition; the resolver is dropped when the gate opens. Never assigned the
   * run's own promise (gate invariant). */
  private gateResolvers = new Map<string, (value: string) => void>();

  /** Parent-interrupt bindings by record, removed at every terminal transition. */
  private parentBindings = new WeakMap<AgentRecord, { signal: AbortSignal; handler: () => void }>();

  /** In-flight session teardown and process-reaping work, tracked so dispose() can await it. */
  private pendingDisposals = new Set<Promise<void>>();

  /** Settle-time reaping per session id; continuations wait for it before prompting. */
  private pendingReaps = new Map<string, Promise<void>>();

  /** Attached-but-unsettled run promises, tracked so dispose() can await them. */
  private inFlightRuns = new Set<Promise<string>>();

  /**
   * Runs the session owns, from before their first request to the end of their observation. A claim
   * exists before its record does, which is what lets shutdown reach a run still being created.
   */
  private workflowClaims = new Set<WorkflowClaim>();

  /** True once dispose() has run: the manager accepts no further work and owns no further runs. */
  private disposed = false;

  /** Session-level cumulative agent cost. Survives record removal (Clear/dispose). */
  private totalAgentCost = 0;

  /** Session-level completed agent count. Survives record removal (Clear/dispose). */
  private totalAgentCount = 0;

  /** Per-model concurrency slots keyed by "provider/modelId". */
  private concurrencySlots = new Map<string, ConcurrencySlot>();

  /** Per-provider concurrency slots — shared pool for all models from a provider. */
  private providerSlots = new Map<string, ConcurrencySlot>();

  private defaultConcurrency: number;

  private queue: { id: string; modelKey: string; args: SpawnArgs }[] = [];

  constructor(onComplete?: OnAgentComplete, concurrency?: ConcurrencyConfig, onStart?: OnAgentStart) {
    this.onComplete = onComplete;
    this.onStart = onStart;
    this.defaultConcurrency = concurrency?.default ?? DEFAULT_CONCURRENCY_LIMIT;

    for (const [provider, limit] of Object.entries(concurrency?.providers ?? {})) {
      this.applyConcurrencyEntry(this.providerSlots, provider, limit);
    }

    for (const [modelKey, limit] of Object.entries(concurrency?.models ?? {})) {
      this.applyConcurrencyEntry(this.concurrencySlots, modelKey, limit);
    }

    this.watchdogInterval = setInterval(() => this.checkWatchdogs(), WATCHDOG_TICK_MS);
    this.watchdogInterval.unref();
  }

  /**
   * Update the concurrency configuration.
   * Existing slots are updated; new slots are created; slots whose keys are
   * absent from the new config are deleted so the new limit takes effect.
   * In-flight agents that held a reference to a deleted slot still decrement
   * that orphaned object in their .finally — a brief undercount window where
   * the running total is not reflected in any live slot. This is acceptable:
   * the agent completes shortly, and new spawns use the reconciled slots.
   * The queue is drained after update so newly expanded limits take effect.
   */
  setConcurrency(config: ConcurrencyConfig): void {
    this.defaultConcurrency = config.default;

    for (const [provider, limit] of Object.entries(config.providers ?? {})) {
      this.applyConcurrencyEntry(this.providerSlots, provider, limit);
    }

    for (const key of this.providerSlots.keys()) {
      if (!(config.providers ?? {})[key]) {
        this.providerSlots.delete(key);
      }
    }

    for (const [modelKey, limit] of Object.entries(config.models ?? {})) {
      this.applyConcurrencyEntry(this.concurrencySlots, modelKey, limit);
    }

    for (const key of this.concurrencySlots.keys()) {
      if (!(config.models ?? {})[key]) {
        this.concurrencySlots.delete(key);
      }
    }

    this.drainQueue();
  }

  private applyConcurrencyEntry(map: Map<string, ConcurrencySlot>, key: string, limit: number): void {
    const safeLimit = Math.max(1, limit);
    const existing = map.get(key);
    if (existing) {
      existing.limit = safeLimit;
    } else {
      map.set(key, { limit: safeLimit, running: 0 });
    }
  }

  /**
   * Get or create a concurrency slot for a model key.
   * Precedence: per-model slot > per-provider shared slot > default (per-model).
   */
  private getSlot(modelKey: string): ConcurrencySlot {
    let slot = this.concurrencySlots.get(modelKey);
    if (slot) return slot;

    const provider = modelKey.split("/")[0];
    const providerSlot = this.providerSlots.get(provider);
    if (providerSlot) return providerSlot;

    slot = { limit: Math.max(1, this.defaultConcurrency), running: 0 };
    this.concurrencySlots.set(modelKey, slot);
    return slot;
  }

  /** Spawn an agent, returning its ID immediately; queued when the concurrency limit is reached. */
  spawn(pi: ExtensionAPI, ctx: ExtensionContext, type: SubagentType, prompt: string, options: SpawnOptions): string {
    const id = randomUUID().slice(0, AGENT_ID_PREFIX_LENGTH);
    const abortController = new AbortController();
    const args: SpawnArgs = { pi, ctx, type, prompt, options };

    let queued = false;
    let concurrencySlot: ConcurrencySlot | undefined;
    if (options.modelKey) {
      const slot = this.getSlot(options.modelKey);
      if (slot.running >= slot.limit) {
        queued = true;
        this.queue.push({ id, modelKey: options.modelKey, args });
      } else {
        concurrencySlot = slot;
      }
    }

    const record: AgentRecord = {
      id,
      lifecycle: {
        status: queued ? "queued" : "running",
        startedAt: Date.now(),
        // Flipped synchronously in startAgent; distinguishes never-started stops.
        started: false,
      },
      display: {
        type,
        description: options.description,
        invocation: options.invocation,
        worktreePath: options.worktreePath,
        worktreeLabel: options.worktreeLabel,
      },
      execution: {
        abortController,
        modelKey: options.modelKey,
        settled: false,
        settlementCount: 0,
      },
      stats: {
        lifetimeUsage: { input: 0, output: 0, cacheWrite: 0, cost: 0 },
        toolUses: 0,
        turnCount: 1,
        compactionCount: 0,
        maxTurns: options.maxTurns,
      },
    };
    // Capture the coordinator's live-view bridge so a continuation can re-wire
    // tool activity and streamed text into the widget's live view.
    record.execution.liveViewCallbacks = {
      onToolActivity: options.onToolActivity,
      onTextDelta: options.onTextDelta,
    };
    this.agents.set(id, record);

    // Completion gate: every record carries one from birth, opened exactly once
    // at its terminal transition (settlement, queued stop, start failure,
    // already-aborted spawn, dispose, removal).
    record.execution.promise = this.createCompletionGate(id);

    // Parent interrupt binding: registered before the queued early-return so
    // queued subagents are covered too. An already-aborted signal never starts
    // the subagent — it is recorded as stopped immediately instead (ADR-0005).
    if (options.signal) {
      if (options.signal.aborted) {
        // Never-started record: no run will settle it, so stopAgent opens the gate and notifies.
        this.stopAgent(record, "user");
        return id;
      }
      this.attachParentBinding(record, options.signal);
    }

    if (queued) return id;

    // startAgent can throw — clean up record so callers don't see an orphan
    try {
      this.startAgent(record, args, concurrencySlot);
    } catch (err) {
      this.detachParentBinding(record);
      this.openGate(id, "");
      this.agents.delete(id);
      throw err;
    }
    return id;
  }

  /** Reserve the slot until settlement, or release it immediately if setup throws before there is a run. */
  private startAgent(record: AgentRecord, args: SpawnArgs, concurrencySlot?: ConcurrencySlot): void {
    if (concurrencySlot) concurrencySlot.running++;
    try {
      const run = this.launchAgent(record, args);
      this.attachSettlementChain(record, run, concurrencySlot);
    } catch (err) {
      if (concurrencySlot) concurrencySlot.running--;
      throw err;
    }
  }

  private launchAgent(record: AgentRecord, { pi, ctx, type, prompt, options }: SpawnArgs): Promise<RunResult> {
    const { id } = record;
    record.lifecycle.status = "running";
    record.lifecycle.startedAt = Date.now();
    // Set synchronously before the run so a stop before the session exists
    // still renders as ran-then-stopped, not never-started.
    record.lifecycle.started = true;
    // The idle clock starts here, so a hung pre-session init phase is covered.
    this.watchdog.start(id);

    // Output transcript: agent frontmatter overrides the global setting (default false).
    const agentConfig = getAgentConfig(type);
    const outputTranscript = agentConfig?.outputTranscript ?? getStore().agent.outputTranscript;
    if (outputTranscript) {
      record.execution.outputLog = new AgentOutputLog(id, prompt, undefined, getStore().agent.outputThinkingBufferSize);
      record.display.outputFile = record.execution.outputLog.path;
    }

    this.onStart?.(record);

    return runAgent(ctx, type, prompt, {
      pi,
      agentId: id,
      model: options.model,
      maxTurns: options.maxTurns,
      maxTokens: options.maxTokens,
      thinkingLevel: options.thinkingLevel,
      cwd: options.worktreePath,
      graceTurns: options.graceTurns,
      projectTrusted: options.projectTrusted,
      signal: record.execution.abortController!.signal,
      onBackgroundPromotion: options.onBackgroundPromotion,
      ...this.runTrackingCallbacks(record, options, (turnCount) => {
        record.stats.turnCount = turnCount;
        options.onTurnEnd?.(turnCount);
      }),
      onSessionCreated: (session) => {
        record.execution.session = session;
        // Flush any steers that arrived before the session was ready
        if (record.execution.pendingSteers?.length) {
          for (const msg of record.execution.pendingSteers) {
            session.steer(msg).catch(() => {
              // Steer is advisory — a failure here (e.g. session already aborting)
              // is fine; the user can re-send if needed.
            });
          }
          record.execution.pendingSteers = undefined;
        }
        if (record.execution.outputLog) {
          record.execution.outputLog.attach(session);
        }
        options.onSessionCreated?.(session);
      },
    });
  }

  /**
   * Wire the shared settlement chain (status precedence, error formatting,
   * tally, slot release, gate open) onto a run promise. Used by both the
   * first run (startAgent) and continuations (continueSettledAgent) so the two paths
   * cannot drift. openGate is idempotent, so a continuation's second call
   * is a no-op — the gate resolver is dropped at the first settlement.
   */
  private attachSettlementChain(
    record: AgentRecord,
    runPromise: Promise<RunResult>,
    concurrencySlot?: ConcurrencySlot,
  ) {
    // Track the chain's terminal promise, not runPromise: dispose() must resume
    // only after the .finally body ran (its vanished-record teardown lands in
    // pendingDisposals), and derived-promise reactions resolve in that order.
    const settled = runPromise
      .then(({ responseText, session, aborted, turnLimited, modelError }) => {
        // Don't overwrite status if externally stopped via abort()
        if (record.lifecycle.status !== "stopped") {
          // Precedence: an abort during a model error wins; a model error outranks a turn limit.
          record.lifecycle.status = aborted
            ? "aborted"
            : modelError
              ? "error"
              : turnLimited
                ? "turn_limited"
                : "completed";
        }
        record.result = responseText;
        if (modelError) {
          record.error = formatModelError(record.display.type, session?.model, modelError);
        }
        record.execution.session = session;
        record.stats.contextPercent = getSessionContextPercent(session);
        record.lifecycle.completedAt ??= Date.now();
        return responseText;
      })
      .catch((err) => {
        // Don't overwrite status if externally stopped via abort()
        if (record.lifecycle.status !== "stopped") {
          record.lifecycle.status = "error";
        }
        // A failed continuation must not leave the prior run's result visible.
        record.result = undefined;
        record.error = errorMessage(err);
        record.lifecycle.completedAt ??= Date.now();
        return "";
      })
      .finally(() => {
        this.inFlightRuns.delete(settled);
        // Count this settlement before notifying, so the completion callback
        // can tell a continuation settlement (>= 2) from the first one.
        record.execution.settlementCount++;
        if (record.execution.outputLog) {
          try {
            record.execution.outputLog.finalize({
              turnCount: record.stats.turnCount ?? 0,
              toolUseCount: record.stats.toolUses,
              totalTokens: getLifetimeTotal(record.stats.lifetimeUsage),
            });
          } catch {
            /* ignore */
          }
          record.execution.outputLog = undefined;
        }

        if (concurrencySlot) concurrencySlot.running--;

        // The record was removed while this run was in flight (cleared or
        // stopped mid-setup): nobody else will dispose the session it created.
        if (!this.agents.has(record.id)) this.releaseSession(record);

        // The run is over: whatever its bash calls left running goes with it.
        this.reapStrayProcesses(record);

        this.tallyCompletion(record);
        this.drainQueue();
        // Detach before opening the gate so an abort racing settlement cannot
        // re-target the record, and the coordinator's await resumes only after
        // the result text is captured and the completion notify has fired.
        this.detachParentBinding(record);
        this.openGate(record.id, record.result ?? "");
        // The run chain is fully settled: a continuation may now re-reserve
        // the slot and prompt the session again.
        record.execution.settled = true;
      });
    this.inFlightRuns.add(settled);
  }

  private createCompletionGate(id: string): Promise<string> {
    let resolve!: (value: string) => void;
    const gate = new Promise<string>((res) => {
      resolve = res;
    });
    this.gateResolvers.set(id, resolve);
    return gate;
  }

  /** Open a record's completion gate. Idempotent — the resolver is dropped on first open. */
  private openGate(id: string, value: string): void {
    const resolve = this.gateResolvers.get(id);
    if (!resolve) return;
    this.gateResolvers.delete(id);
    resolve(value);
  }

  /** Bind a record to the interrupt of the tool call that created it: an abort stops the record. */
  private attachParentBinding(record: AgentRecord, signal: AbortSignal): void {
    const handler = () => this.abort(record.id, "user");
    signal.addEventListener("abort", handler, { once: true });
    this.parentBindings.set(record, { signal, handler });
  }

  /** Remove a record's parent-interrupt binding; a later abort of the signal is a no-op. */
  private detachParentBinding(record: AgentRecord): void {
    const binding = this.parentBindings.get(record);
    if (!binding) return;
    this.parentBindings.delete(record);
    binding.signal.removeEventListener("abort", binding.handler);
  }

  private notifyComplete(record: AgentRecord): void {
    try {
      this.onComplete?.(record);
    } catch {
      /* ignore */
    }
  }

  private tallyCompletion(record: AgentRecord): void {
    // Usage is monotonic (addUsage only accumulates), so the delta from the
    // last tally is the cost this run added. The first tally (talliedCost
    // undefined) also counts the agent; continuations never double-count.
    const cost = record.stats.lifetimeUsage.cost;
    const baseline = record.execution.talliedCost ?? 0;
    this.totalAgentCost += cost - baseline;
    const firstTally = record.execution.talliedCost === undefined;
    record.execution.talliedCost = cost;
    if (firstTally) this.totalAgentCount++;
    this.notifyComplete(record);
  }

  setOnComplete(cb: OnAgentComplete): void {
    this.onComplete = cb;
  }

  /**
   * Wire the repaint a record's own writes need once no tool call is waiting on them. Mirrors
   * `setOnComplete`: the host wiring owns the UI effect, the run owner only reports the change.
   */
  setOnRecordTouched(cb: OnRecordTouched): void {
    this.onRecordTouched = cb;
  }

  /** Report that a record's live view changed, so the surfaces reading it repaint. */
  notifyRecordTouched(record: AgentRecord): void {
    this.onRecordTouched?.(record);
  }

  /** Get the session-level cumulative agent cost. Survives record removal (Clear/dispose). */
  getTotalAgentCost(): number {
    return this.totalAgentCost;
  }

  /** When an agent's in-flight tool call began (ms epoch), or undefined if it is not executing. */
  getToolStartedAt(agentId: string, toolCallId: string): number | undefined {
    return this.watchdog.toolStartedAt(agentId, toolCallId);
  }

  /** Get the session-level completed agent count. Survives record removal (Clear/dispose). */
  getTotalAgentCount(): number {
    return this.totalAgentCount;
  }

  /**
   * Callback set shared by a first run and a continuation: accumulates stats
   * on the record, feeds the watchdog, and forwards to the caller's own
   * callbacks. writeTurnCount is the per-path policy — the first run records
   * the absolute count, a continuation adds to the previous total.
   */
  private runTrackingCallbacks(
    record: AgentRecord,
    forward: RunCallbacks | undefined,
    writeTurnCount: (turnCount: number) => void,
  ): RunCallbacks {
    return {
      onToolActivity: (activity) => {
        if (activity.type === "end") record.stats.toolUses++;
        this.watchdog.recordActivity(record.id, activity);
        forward?.onToolActivity?.(activity);
      },
      onAssistantUsage: (usage) => {
        addUsage(record.stats.lifetimeUsage, usage);
        forward?.onAssistantUsage?.(usage);
      },
      onCompaction: (info) => {
        record.stats.compactionCount++;
        forward?.onCompaction?.(info);
      },
      onTextDelta: (delta: string, fullText: string) => {
        // Streamed response text counts as activity for the idle watchdog.
        this.watchdog.recordText(record.id);
        forward?.onTextDelta?.(delta, fullText);
      },
      onTurnEnd: writeTurnCount,
    };
  }

  private drainQueue() {
    const started = new Set<string>();
    for (const entry of this.queue) {
      const record = this.agents.get(entry.id);
      if (!record || record.lifecycle.status !== "queued") continue;

      const slot = this.getSlot(entry.modelKey);
      if (slot.running >= slot.limit) continue;

      try {
        this.startAgent(record, entry.args, slot);
        started.add(entry.id);
      } catch (err) {
        // Late failure — surface on the record so the user can see it
        record.lifecycle.status = "error";
        record.error = errorMessage(err);
        record.lifecycle.completedAt = Date.now();
        this.detachParentBinding(record);
        this.openGate(record.id, "");
        started.add(entry.id);
        // Failed starts notify the UI but aren't tallied as completed agents
        this.notifyComplete(record);
      }
    }
    this.queue = this.queue.filter((e) => !started.has(e.id));
  }

  /**
   * Steer a running agent; queues the message when the session isn't created
   * yet. A settled agent (completed, errored, aborted, stopped, turn-limited)
   * with a live session is continued: the concurrency slot is re-reserved,
   * the record is reset to running, and the session is prompted again.
   */
  async steer(id: string, message: string): Promise<boolean> {
    const record = this.agents.get(id);
    if (!record) return false;
    // A Workflow run has no session to steer and nothing to buffer into (US-29).
    if (record.workflow) return false;

    if (record.lifecycle.status === "running") {
      if (!record.execution.session) {
        if (!record.execution.pendingSteers) record.execution.pendingSteers = [];
        record.execution.pendingSteers.push(message);
        return true;
      }

      try {
        await record.execution.session.steer(message);
        return true;
      } catch {
        // steer failures are surfaced to the caller via the boolean return value
        return false;
      }
    }
    return this.continueSettledAgent(record, message);
  }

  /**
   * Continue a settled agent: re-reserve the concurrency slot, reset the
   * record to running, and prompt the session again once the settle-time
   * reaping finishes. Returns false when the record cannot be continued
   * (still settling, no session, streaming, or the model's concurrency slot
   * is full).
   */
  private continueSettledAgent(record: AgentRecord, message: string): boolean {
    // settled flips to true only after the previous run chain's .finally, so
    // a continuation cannot race the settlement cleanup (slot release, gate).
    if (!record.execution.settled) return false;
    const session = record.execution.session;
    if (!session) return false;
    // Defensive: a streaming session is mid-response and cannot be prompted.
    if (session.isStreaming) return false;

    // Re-reserve the concurrency slot (reject when full, don't queue). Skip
    // entirely when the spawn had no model key — the record never held a slot.
    let concurrencySlot: ConcurrencySlot | undefined;
    const modelKey = record.execution.modelKey;
    if (modelKey) {
      const slot = this.getSlot(modelKey);
      if (slot.running >= slot.limit) return false;
      concurrencySlot = slot;
      concurrencySlot.running++;
    }

    // Reset the record to running; stats (usage, toolUses, turnCount) carry over.
    const abortController = new AbortController();
    record.execution.abortController = abortController;
    record.execution.settled = false;
    record.lifecycle.status = "running";
    record.lifecycle.startedAt = Date.now();
    record.lifecycle.completedAt = undefined;
    record.result = undefined;
    record.error = undefined;
    // A stale idle clock from the first run would kill the continuation
    // immediately — restart the watchdog before the new turn begins.
    this.watchdog.start(record.id);

    const previousTurns = record.stats.turnCount ?? 0;
    const runOptions = {
      ...this.runTrackingCallbacks(record, record.execution.liveViewCallbacks, (turnCount) => {
        record.stats.turnCount = previousTurns + turnCount;
      }),
      maxTurns: record.stats.maxTurns,
      graceTurns: getStore().agent.graceTurns ?? DEFAULT_GRACE_TURNS,
      signal: abortController.signal,
    };
    const promise = (async () => {
      // A continuation's bash processes share the session id, so the previous run's
      // settle-time reaping must finish before the next prompt starts.
      const pendingReap = this.pendingReaps.get(session.sessionId);
      if (pendingReap) await pendingReap;
      if (record.execution.session !== session) {
        throw new Error("agent session was released before the continuation started");
      }
      return continueAgentSession(session, message, runOptions);
    })();
    this.attachSettlementChain(record, promise, concurrencySlot);
    // The run proceeds asynchronously; the caller only learns the wiring
    // succeeded. The parent abort binding is deliberately NOT re-attached —
    // the parent turn that spawned the agent is over.
    return true;
  }

  getRecord(id: string): AgentRecord | undefined {
    return this.agents.get(id);
  }

  /** Stop forwarding the spawning tool's interrupt after a foreground agent is promoted. */
  detachParentInterrupt(id: string): void {
    const record = this.agents.get(id);
    if (record) this.detachParentBinding(record);
  }

  /**
   * Claim the session for a run before its first request. Shutdown from now on ends the run's
   * lifetime through `onEnd`, and its record can never be registered into a dead session.
   */
  beginWorkflowRun(onEnd: (reason: "stop" | "shutdown") => void): WorkflowRunOwnership {
    const claim: WorkflowClaim = { onEnd };
    if (!this.disposed) this.workflowClaims.add(claim);
    return {
      register: (args) => {
        if (!this.workflowClaims.has(claim)) return undefined;
        const record = this.createWorkflowRecord(args, onEnd);
        claim.record = record;
        return record;
      },
      abandon: () => this.closeWorkflowClaim(claim),
    };
  }

  /**
   * Register a remote Workflow run inside its claim: the same gate-carrying record a subagent gets,
   * with the local machinery left out (no session, watchdog, model slot or usage). The run's own
   * execution owns observation and answers for the remote side through the claim's `onEnd`.
   */
  private createWorkflowRecord(
    args: WorkflowRunRegistration,
    onEnd: (reason: "stop" | "shutdown") => void,
  ): AgentRecord {
    const id = randomUUID().slice(0, AGENT_ID_PREFIX_LENGTH);
    const record: AgentRecord = {
      id,
      workflow: args.workflow,
      lifecycle: { status: "running", startedAt: Date.now(), started: true },
      display: {
        type: args.workflow.name,
        description: args.description,
        ...(args.worktreePath === undefined ? {} : { worktreePath: args.worktreePath }),
        ...(args.branch === undefined ? {} : { worktreeLabel: args.branch }),
        toolCallId: args.toolCallId,
        ...(args.runInBackground ? { invocation: { runInBackground: true } } : {}),
      },
      execution: { settled: true, settlementCount: 0, endWorkflowRun: onEnd, spawnCtx: args.spawnCtx },
      stats: { lifetimeUsage: { input: 0, output: 0, cacheWrite: 0, cost: 0 }, toolUses: 0, compactionCount: 0 },
    };
    this.agents.set(id, record);
    record.execution.promise = this.createCompletionGate(id);
    if (args.signal) this.attachParentBinding(record, args.signal);
    this.onStart?.(record);
    return record;
  }

  private closeWorkflowClaim(claim: WorkflowClaim): void {
    this.workflowClaims.delete(claim);
  }

  /** Release the claim a settled record no longer needs, so shutdown visits live runs only. */
  private closeClaimForRecord(record: AgentRecord): void {
    for (const claim of this.workflowClaims) {
      if (claim.record === record) this.closeWorkflowClaim(claim);
    }
  }

  /**
   * Settle a Workflow run once: status, the one formatted text, the gate, one notification. A
   * second path (a stop ack racing the observation loop) finds the record terminal and changes
   * nothing, so no run is ever reported twice.
   */
  settleWorkflowRun(record: AgentRecord, status: WorkflowSettlementStatus, text: string): boolean {
    if (!isActiveRecord(record)) return false;
    record.lifecycle.status = status;
    record.lifecycle.completedAt = Date.now();
    if (status === "error") record.error = text;
    else record.result = text;
    record.execution.settlementCount++;
    this.detachParentBinding(record);
    this.closeClaimForRecord(record);
    this.openGate(record.id, text);
    this.notifyComplete(record);
    return true;
  }

  /**
   * Records addressed by a tool-supplied id: the exact key when present, else
   * every retained record whose id starts with it (ADR-0010). A blank prefix is
   * a prefix of every id, so it matches nothing. getRecord() stays exact-match
   * for internal callers, which already hold real keys.
   */
  matchAgents(id: string): AgentRecord[] {
    if (!id.trim()) return [];
    const exact = this.agents.get(id);
    if (exact) return [exact];
    return [...this.agents.values()].filter((record) => record.id.startsWith(id));
  }

  listAgents(): AgentRecord[] {
    return [...this.agents.values()].sort((a, b) => b.lifecycle.startedAt - a.lifecycle.startedAt);
  }

  /**
   * Remove a terminal record: dispose its session and detach any parent
   * interrupt binding (ADR-0006). Running/queued records are rejected — Stop is
   * the action there. Clear is the only per-record removal besides dispose().
   */
  clear(id: string): boolean {
    const record = this.agents.get(id);
    if (!record || isActiveRecord(record)) return false;
    this.removeRecord(id, record);
    return true;
  }

  abort(id: string, stoppedBy?: StopInitiator, stopDetail?: WatchdogStopDetail): boolean {
    const record = this.agents.get(id);
    if (!record) return false;

    return this.stopAgent(record, stoppedBy, stopDetail);
  }

  /** Abort the session or remove the agent from the queue. Returns false if not running/queued. */
  private stopAgent(record: AgentRecord, stoppedBy?: StopInitiator, stopDetail?: WatchdogStopDetail): boolean {
    if (record.workflow) {
      // A remote run is never stopped by an assignment: the endpoint answers, and its answer (or
      // the lack of one) decides the record's status. Callers still learn the request went out.
      if (record.lifecycle.status !== "running") return false;
      record.execution.endWorkflowRun?.("stop");
      return true;
    }
    const wasQueued = record.lifecycle.status === "queued";
    if (wasQueued) {
      this.queue = this.queue.filter((q) => q.id !== record.id);
    } else if (record.lifecycle.status !== "running") {
      return false;
    } else {
      record.execution.abortController?.abort();
    }
    record.lifecycle.status = "stopped";
    record.lifecycle.stoppedBy = stoppedBy;
    record.lifecycle.stopDetail = stopDetail;
    record.lifecycle.completedAt = Date.now();
    this.detachParentBinding(record);
    if (!record.lifecycle.started) {
      // A record that never started has no run whose .finally opens the
      // gate — open it now and notify directly. Such stops never tally as
      // completed agents.
      this.openGate(record.id, "");
      this.notifyComplete(record);
    }
    return true;
  }

  private removeRecord(id: string, record: AgentRecord): void {
    this.releaseSession(record);
    this.detachParentBinding(record);
    // A stopped record's run can still be settling (stopAgent flips status
    // synchronously; the gate opens in .finally) — resolve so the coordinator's
    // await never dangles, then drop the resolver. A later .finally resolve no-ops.
    this.openGate(id, "");
    this.agents.delete(id);
  }

  /** Stop the processes left behind by the record's session and expose the reap to continuations. */
  private reapStrayProcesses(record: AgentRecord): void {
    const session = record.execution.session;
    if (!session) return;
    const sessionId = session.sessionId;
    const done = reapSessionProcesses(sessionId);
    this.pendingReaps.set(sessionId, done);
    this.trackPending(done, () => {
      if (this.pendingReaps.get(sessionId) === done) this.pendingReaps.delete(sessionId);
    });
  }

  /**
   * Release the record's session through the shared teardown and drop the
   * reference. A settled run already reaped on settlement; an active or
   * vanished run reaps during teardown.
   */
  private releaseSession(record: AgentRecord): void {
    const session = record.execution.session;
    if (!session) return;
    record.execution.session = undefined;
    this.trackPending(disposeChildSession(session, { reap: !record.execution.settled }));
  }

  /**
   * Track fire-and-forget cleanup so dispose() drains every pending task before
   * returning. Both outcomes must remove the entry: the drain waits on this set
   * in a loop, so an entry that only settles on fulfilment would never leave.
   */
  private trackPending(work: Promise<void>, onSettled?: () => void): void {
    this.pendingDisposals.add(work);
    const forget = (): void => {
      this.pendingDisposals.delete(work);
      onSettled?.();
    };
    void work.then(forget, forget);
  }

  /** Stop agents violating tool/idle timeouts. Thresholds are read live so menu changes apply to running agents. */
  private checkWatchdogs(): void {
    const { toolTimeoutMinutes, idleTimeoutMinutes } = getStore().agent;
    const decisions = this.watchdog.check(
      toolTimeoutMinutes * MINUTE_MS,
      idleTimeoutMinutes * MINUTE_MS,
      (id) => this.agents.get(id)?.lifecycle.status === "running",
    );
    for (const [id, detail] of decisions) {
      this.abort(id, "watchdog", detail);
    }
  }

  /**
   * Terminate every child session and stop accepting work. The synchronous
   * pass ends every Workflow run's claim on the session, fails queued agents,
   * tears down the sessions it can see, and detaches bindings; the awaits cover
   * the rest: runs still in flight settle (their
   * vanished-record sessions are torn down and tracked), then every pending
   * teardown drains, so no session outlives this call.
   */
  async dispose(): Promise<void> {
    clearInterval(this.watchdogInterval);
    this.queue = [];
    this.disposed = true;
    // US-30: every run the session owns — its record existing or not — ends its own observation
    // here, and never stops the remote run.
    for (const claim of this.workflowClaims) {
      this.closeWorkflowClaim(claim);
      claim.onEnd("shutdown");
      if (claim.record) this.detachParentBinding(claim.record);
    }
    for (const record of this.agents.values()) {
      // A Workflow run's lifetime ended with its claim above; it has no session to release, and
      // nothing will ever settle a run whose session died: drop its gate resolver without opening
      // it, so no settlement text or notification can reach the gone session.
      if (record.workflow) {
        this.detachParentBinding(record);
        this.gateResolvers.delete(record.id);
        continue;
      }
      // Queued subagents never start: fail them honestly so the waiting tool
      // call resumes with an explicit error instead of hanging (US-9).
      if (record.lifecycle.status === "queued") {
        record.lifecycle.status = "error";
        record.error = DISPOSE_QUEUED_MESSAGE;
        record.lifecycle.completedAt = Date.now();
        this.openGate(record.id, "");
      }
      this.releaseSession(record);
      this.detachParentBinding(record);
    }
    // Running records' gates open when their runs settle after this synchronous
    // pass — keep their resolvers so .finally can still resolve (no dangling gate).
    this.agents.clear();
    // Runs still settling may create or re-attach sessions after the sweep
    // above; their vanished-record teardowns land in pendingDisposals during
    // this await (reaction order: .then → .catch → .finally → this).
    await Promise.allSettled(this.inFlightRuns);
    while (this.pendingDisposals.size > 0) {
      await Promise.allSettled(this.pendingDisposals);
    }
  }
}
