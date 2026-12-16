/**
 * conversation-viewer.ts — Live scrollable overlay over a transcript source.
 *
 * The source supplies the entries to show and reports when they change; a session supplies its own
 * events for streaming, tool timing and context usage, a source without one reports a bare change.
 * Adapted for pi-subagents-lite type shapes.
 */

import { getHideThinkingBlock } from "../pi-settings.ts";

import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Input,
  Markdown,
  matchesKey,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { isActiveRecord, type AgentRecord } from "../types.ts";
import { type SessionLike } from "../agents/usage.ts";
import { extractText } from "../prompt/context.ts";
import { finishedIconAndStatus } from "./status-line.ts";
import type { ModelThinkingPlacement } from "../config/types.ts";
import type { Theme, ToolBg } from "./types.ts";
import { makeMarkdownTheme } from "./markdown-theme.ts";
import {
  buildLocationParts,
  buildMetadataLineParts,
  buildModelThinkingTag,
  buildStatsParts,
  fgPreservingNestedStyles,
  formatToolDuration,
  getDisplayName,
  recordDescription,
  recordDisplayName,
  recordStatsArgs,
  resolveAgentModelThinking,
  type StatsVisibility,
} from "./format.ts";
import { plainText } from "./sanitize.ts";
import { formatCallLine, nestedCallLine } from "./pi-call-line.ts";
import { overlayViewportRows } from "./overlay.ts";
import { createViewerKeys, keyLabel, type ViewerKeybindings, type ViewerKeys } from "./viewer-keys.ts";

/** Fixed chrome excluding header rows: top border, two separators, footer and bottom border. */
const CHROME_LINES_BASE = 5;
/** Debounce interval for streaming renders — reduces CPU during fast token arrival. */
const STREAM_RENDER_DEBOUNCE_MS = 100;
/** Redraw interval for the "Elapsed" readout of running tool calls. */
const TOOL_TIMER_TICK_MS = 1000;

/** Result lines shown under a collapsed tool call; the reader expands it for the rest. */
const COLLAPSED_RESULT_LINES = 3;

/**
 * What a tool result contributes to rendering: whether the call errored (the
 * call line's status color), how long it took, and its text (shown as plain
 * text under the call: a short preview collapsed, everything expanded).
 */
interface ToolResultStatus {
  isError: boolean;
  details?: unknown;
  /**
   * Read straight off the toolResult message: only hosts >= pi 1.1 stamp it, so
   * on older hosts timing comes solely from the events the viewer itself saw.
   */
  durationMs?: number;
  content?: unknown;
}

/**
 * Plain text of a tool result's content, safe to render. Tool output is untrusted
 * bytes (a `curl` body, a binary `grep`), so it goes through {@link plainText}.
 */
function resultText(content: unknown): string {
  const text = typeof content === "string" ? content : Array.isArray(content) ? extractText(content) : "";
  return plainText(text);
}

/** A user message's text: pi stores it as a plain string or as content blocks. */
function userText(msg: any): string {
  return typeof msg.content === "string" ? msg.content : extractText(msg.content);
}

/** Optional wiring for tool-call display: timing seeds and the global collapsed/expanded flag. */
export interface ToolDisplayOptions {
  /**
   * Start time of an executing tool call, for calls already running when the
   * viewer opened (their `tool_execution_start` was never seen). Omitted -> no timing for those.
   */
  getToolStartedAt?: (toolCallId: string) => number | undefined;
  /** pi's global tool-output flag (`ctx.ui.getToolsExpanded`). Omitted -> always collapsed. */
  isExpanded?: () => boolean;
  /** Flip the global flag (`ctx.ui.setToolsExpanded(!…)`), so pi refreshes its own rows. Omitted -> key ignored. */
  toggleExpanded?: () => void;
}

/** Optional wiring of the viewer to the agent it shows and to pi's keybindings. */
export interface ConversationViewerOptions {
  /** Abort the agent shown here. Omitted -> no stop affordance (e.g. read-only history). */
  onStop?: () => void;
  /** User keybindings from `ctx.ui.custom()`. Omitted -> hardcoded defaults. */
  keybindings?: ViewerKeybindings;
  /** Send a steering message to the agent. Omitted -> no compose affordance. */
  onSteer?: (message: string) => void;
  /** Tool timing seeds and pi's global collapsed/expanded flag. */
  toolDisplay?: ToolDisplayOptions;
  /** Summarize runs of adjacent eligible calls, show no tool result body and omit hidden thinking. Omitted means on, as the preference does. */
  compactToolCalls?: boolean;
  /** Tool names that keep their normal call block, minus the result body, and split a run. Matched exactly, case-sensitively. Omitted means no exclusions: the caller passes the stored list. */
  ungroupedTools?: readonly string[];
  /** Which of a record's stats the header may show, as the Agent card filters them. Omitted shows every stat, tools included; the shipped config hides tools and cost. */
  statsVisibility?: StatsVisibility;
  /** Where the Agent card places model/thinking, so the header puts it there too. Omitted means the header. */
  modelThinkingPlacement?: ModelThinkingPlacement;
}

/** One entry that is not a conversation message: a row its source already painted, shown as it stands. */
export interface TranscriptRow {
  role: "row";
  text: string;
  /** The node whose body this row belongs to, so a folded header can hide it. */
  nodeId?: string;
}

/** What the viewer shows: a conversation message, or one entry a source contributes itself. */
export type TranscriptEntry = AgentSession["messages"][number] | TranscriptRow | TranscriptNode | TranscriptTurn;

/** What a node's own row reports about the node: in flight, done, or failed. */
export type TranscriptNodeState = "running" | "done" | "failed";

/**
 * One turn of a source that has no session behind it, shown exactly as a session's assistant message
 * is: its text as Markdown, its calls grouped or listed by the reader's own tool-display settings. It
 * carries only the content reported by its source, including tool arguments when present. It has no
 * model, usage, timings or call ids.
 */
export interface TranscriptTurn {
  role: "turn";
  content: (
    | { type: "text"; text: string }
    | {
        type: "toolCall";
        name: string;
        arguments?: Record<string, unknown>;
        /** Producer details carried with the call, such as a list of nested tool calls. */
        details?: unknown;
        /** The call's own result, when the source reports it separately from the node's state. */
        outcome?: "ok" | "failed";
      }
  )[];
  /** The node whose body this turn belongs to, so a folded header can hide it. */
  nodeId?: string;
}

/**
 * One node of a source with no session behind it: the marker of the node and of the state it reported,
 * on the background a call in that state gets. It holds no content — what a node produced arrives as
 * the turns of the conversation it belongs to.
 */
export interface TranscriptNode {
  role: "node";
  /** The visit's own key, so one occurrence can be folded without touching the others. */
  id: string;
  /** The call whose section this visit was made inside, when there is one. */
  parentId?: string;
  /** The row's own text, naming the node and the state it reported. */
  title: string;
  state: TranscriptNodeState;
  /** The server's own elapsed time for this visit, when it reported one. */
  durationMs?: number;
  /** The last line of what the node answered with, when it answered. */
  summary?: string;
}

/**
 * Everything the viewer reads from what it shows. An `AgentSession` satisfies it; so does a source
 * with no session behind it, which reports a change with no event - the entries it holds now are its
 * whole content, and it has no model whose context window could be reported.
 */
export interface TranscriptSource extends Partial<SessionLike> {
  messages: TranscriptEntry[];
  subscribe(listener: (event?: AgentSessionEvent) => void): () => void;
}

/** A settled tool call's or a node header's rows: lines [start, end) of the content. */
interface ToolBlock {
  id: string;
  start: number;
  end: number;
  /** A node header folds its own body; a run row unfolds its calls; a turn row unfolds a finished turn. */
  node?: true;
  run?: true;
  turn?: true;
}

/** A tool call as the viewer paints it: the id links its result and clicks, name and args fill the row. */
interface ToolCall {
  id?: string;
  name: string;
  args?: Record<string, unknown>;
  /** Producer details carried with the call, such as a list of nested tool calls. */
  details?: unknown;
  /** The call's own result, when the source reports it separately from the node's state. */
  outcome?: "ok" | "failed";
  /** The node whose turn carried this call, when the source has no toolResult message of its own. */
  state?: TranscriptNodeState;
}

/** The result a call's colour comes from: a session's own message, or the node that carried a run's call. */
function resultFor(call: ToolCall, results: ReadonlyMap<string, ToolResultStatus>): ToolResultStatus | undefined {
  if (call.outcome !== undefined) return { isError: call.outcome === "failed" };
  const result = call.id === undefined ? undefined : results.get(call.id);
  if (result !== undefined) return result;
  if (call.state === undefined || call.state === "running") return undefined;
  return { isError: call.state === "failed" };
}

type NestedCallStatus = "running" | "ok" | "error" | "cancelled";

interface NestedToolCall {
  name: string;
  args: string;
  status: NestedCallStatus;
  durationMs?: number;
  error?: string;
}

function nestedToolCallsFrom(details: unknown): NestedToolCall[] {
  if (typeof details !== "object" || details === null || Array.isArray(details)) return [];
  const calls = (details as { calls?: unknown }).calls;
  if (!Array.isArray(calls)) return [];

  return calls.flatMap((value): NestedToolCall[] => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return [];
    const call = value as Record<string, unknown>;
    const status = call.status;
    if (
      typeof call.name !== "string" ||
      (status !== "running" && status !== "ok" && status !== "error" && status !== "cancelled")
    ) {
      return [];
    }
    return [
      {
        name: plainText(call.name).replace(/\s+/g, " "),
        args: typeof call.args === "string" ? plainText(call.args).replace(/\s+/g, " ") : "",
        status,
        ...(typeof call.durationMs === "number" && Number.isFinite(call.durationMs) && call.durationMs >= 0
          ? { durationMs: call.durationMs }
          : {}),
        ...(typeof call.error === "string" && call.error ? { error: plainText(call.error) } : {}),
      },
    ];
  });
}

function nestedStatusIcon(status: NestedCallStatus, theme: Theme): string {
  switch (status) {
    case "running":
      return theme.fg("warning", "…");
    case "ok":
      return theme.fg("success", "✓");
    case "error":
      return theme.fg("error", "✗");
    case "cancelled":
      return theme.fg("muted", "⊘");
  }
}

function nestedDuration(ms: number | undefined): string {
  if (ms === undefined) return "";
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/**
 * One position in the compact layout: painted rows, a normal or compact call, a run summary, or a
 * finished turn holding the calls it swallowed. A turn is keyed by its first call's own id, so a fold
 * above renumbering the layout cannot rename it. A normal call keeps the block its message cached with.
 */
type CompactEntry =
  | { kind: "rows"; rows: string[]; blocks: ToolBlock[]; reply?: true }
  | { kind: "normal-call"; call: ToolCall; cachedBlock?: string[]; indent: number }
  | { kind: "compact-call"; call: ToolCall; indent: number }
  | { kind: "run"; id: string; calls: ToolCall[]; indent: number }
  | { kind: "turn"; id: string; calls: ToolCall[]; entries: CompactEntry[]; indent: number };

/** One position pass one built: a turn exists only once the fold creates it. */
type CompactPosition = Exclude<CompactEntry, { kind: "turn" }>;

/**
 * One message's cached paint: `rows` is everything it paints outside its calls, `blocks` the click
 * targets inside them, `calls` - compact mode only - the whole block of every call that layout keeps
 * whole, aligned with `callsOfMessage` and undefined where the layout paints the call itself. That
 * layout is planned from the transcript on every rebuild, and a kept call's block is the part of it
 * no grouping can change.
 */
interface CachedMessage {
  rows: string[];
  blocks: ToolBlock[];
  calls: (string[] | undefined)[];
}

/** Whether this entry is an assistant's text reply, the boundary that makes earlier calls old. */
function hasTextReply(entry: TranscriptEntry): boolean {
  if (entry.role !== "turn" && entry.role !== "assistant") return false;
  return entry.content.some((part) => part.type === "text" && part.text.trim() !== "");
}

/** The node whose body an entry belongs to, so folding and indentation can walk one parent chain. */
function entryOwner(entry: TranscriptEntry): string | undefined {
  if (entry.role === "node") return entry.parentId;
  if (entry.role === "row" || entry.role === "turn") return entry.nodeId;
  return undefined;
}

/** The turn's tool calls, in the order the viewer paints them: a session's message and a bare turn alike. */
function callsOfMessage(msg: any, states?: ReadonlyMap<string, TranscriptNodeState>): ToolCall[] {
  if ((msg?.role !== "assistant" && msg?.role !== "turn") || !Array.isArray(msg.content)) return [];
  const state = states === undefined ? undefined : states.get(msg.nodeId);
  const calls: ToolCall[] = [];
  for (const c of msg.content) {
    if (c?.type === "toolCall") {
      calls.push({
        id: c.id,
        name: c.name,
        args: c.arguments,
        details: c.details,
        state,
        ...(c.outcome === undefined ? {} : { outcome: c.outcome }),
      });
    }
  }
  return calls;
}

/** The background a settled tool call's result gets: the one palette Agent and Workflow calls share. */
function callBg(result: ToolResultStatus | undefined): ToolBg {
  return result ? (result.isError ? "toolErrorBg" : "toolSuccessBg") : "toolPendingBg";
}

/** The background a node header gets from the same status path as a tool call's result. */
function nodeBg(state: TranscriptNodeState): ToolBg {
  return callBg(state === "running" ? undefined : { isError: state === "failed" });
}

/** The blank rows a body's trailing newlines wrap into are no lines to show. */
function dropTrailingBlankRows(rows: string[]): string[] {
  while (rows.length > 0 && plainText(rows[rows.length - 1]!).trim() === "") rows.pop();
  return rows;
}

export class ConversationViewer implements Component {
  private modelDisplayStyle: "id" | "name" = "id";
  private scrollOffset = 0;
  private autoScroll = true;
  private unsubscribe: (() => void) | undefined;
  private lastInnerW = 0;
  private closed = false;
  /** Cached paint per message index - avoids re-rendering unchanged messages and their call blocks. */
  private messageCache = new Map<number, CachedMessage>();
  /** Message count and width of the last cache population. Mismatch → stale. */
  private cacheMeta: { count: number; width: number; messagesRef: any[] | undefined } = {
    count: 0,
    width: 0,
    messagesRef: undefined,
  };
  /** Cached transcript rows; streaming rows are built separately for the visible window. */
  private cachedHistoryLines: readonly string[] | undefined;

  /** Two-press confirm guard for the stop key, so a stray key can't kill the agent. */
  private stopArmed = false;
  private keys: ViewerKeys;
  /** Steering composer -- present while the user is typing a message to the agent. */
  private composer: Input | undefined;
  /** Accumulated thinking text from streaming deltas, cleared on thinking_end. */
  private streamingThinking = "";
  /** Accumulated response text from streaming deltas, cleared on text_end. */
  private streamingText = "";
  /** Persistent Markdown instance for streaming thinking — lazily initialized. */
  private streamingThinkingMd: Markdown | undefined;
  /** Persistent Markdown instance for streaming text — lazily initialized. */
  private streamingTextMd: Markdown | undefined;
  /** Debounce timer for streaming renders — avoids fighting the TUI's 16ms loop. */
  private renderTimer: ReturnType<typeof setTimeout> | undefined;

  /** Start time of tool calls executing right now, by toolCallId. Fed by `tool_execution_start`. */
  private toolStartedAt = new Map<string, number>();
  /** Duration of tool calls that ended before their toolResult message landed, by toolCallId. */
  private toolFinishedMs = new Map<string, number>();
  /** Validated nested calls from a running tool call, until its result enters the transcript. */
  private toolPartialCalls = new Map<string, NestedToolCall[]>();
  /** Redraws the "Elapsed" readout once a second while a tool call is running. */
  private toolTimer: ReturnType<typeof setInterval> | undefined;

  /** Collapsed/expanded state the cached lines were rendered for; re-read from pi on every render. */
  private toolsExpanded = false;
  /** Per-call state set by clicking a call; wins over the global flag until that flag flips (as in pi). */
  private expandedByCall = new Map<string, boolean>();
  /** Runs a reader opened by clicking their summary row. */
  private expandedRuns = new Set<string>();
  /** Finished turns a reader opened by clicking their summary row. */
  private expandedTurns = new Set<string>();
  /** Per-node state set by clicking a header or pressing the toggle; finished starts folded. */
  private expandedByNode = new Map<string, boolean>();
  /** The node whose header the reader last clicked, for the keyboard toggle. */
  private focusedNodeId: string | undefined;
  /** State of the nodes in the current transcript, needed to know a fold's default. */
  private nodeStates = new Map<string, TranscriptNodeState>();
  /** Entries a folded header would take off screen, by node id. */
  private hiddenCounts = new Map<string, number>();
  /** The newest visit and every call whose body holds it; they stay open until a later visit starts. */
  private openVisitChain = new Set<string>();
  /** Clickable (settled) tool blocks and node headers in `cachedHistoryLines` coordinates. */
  private toolBlocks: ToolBlock[] = [];
  /** The node headers among `toolBlocks`, for the keyboard toggle's current node. */
  private nodeBlocks: ToolBlock[] = [];
  /**
   * Content area of the last rendered frame: the viewer row the content starts
   * at, the first content line shown, and the number of rows. Mouse rows are
   * relative to this component, so this is what maps a click to a `toolBlocks`
   * line. Undefined until something has been rendered.
   */
  private clickOrigin: { topRow: number; firstLine: number; rows: number } | undefined;
  /** Thinking visibility: starts with pi's setting, toggled locally with pi's `app.thinking.toggle` key. */
  private thinkingVisible: boolean;
  /** Compact presentation, fixed at open: summarized call runs, no result bodies and no hidden thinking. */
  private readonly compactToolCalls: boolean;
  /** Tool names the compact layout keeps whole; each one also splits a run. */
  private readonly ungroupedTools: ReadonlySet<string>;
  /** The card's stats filter, fixed at open. */
  private readonly statsVisibility: StatsVisibility;
  /** Where the card places model/thinking, fixed at open. */
  private readonly modelThinkingPlacement: ModelThinkingPlacement;
  private readonly onStop?: () => void;
  private readonly onSteer?: (message: string) => void;
  private readonly toolDisplay: ToolDisplayOptions;

  constructor(
    private tui: TUI,
    private source: TranscriptSource,
    private record: AgentRecord,
    private theme: Theme,
    private done: (result: undefined) => void,
    options: ConversationViewerOptions = {},
  ) {
    this.onStop = options.onStop;
    this.onSteer = options.onSteer;
    this.toolDisplay = options.toolDisplay ?? {};
    this.thinkingVisible = !getHideThinkingBlock();
    this.compactToolCalls = options.compactToolCalls !== false;
    this.ungroupedTools = new Set(options.ungroupedTools ?? []);
    this.statsVisibility = options.statsVisibility ?? {};
    this.modelThinkingPlacement = options.modelThinkingPlacement ?? "header";
    this.keys = createViewerKeys(options.keybindings);
    this.toolsExpanded = this.toolDisplay.isExpanded?.() ?? false;
    this.seedRunningToolCalls();
    this.unsubscribe = source.subscribe((event) => {
      try {
        this.handleSourceEvent(event);
      } catch {
        // Swallow — a throw here would crash the host menu; events can arrive after closure, before dispose.
      }
    });
  }

  /** Apply what the source reports to what is on screen. A session's event names the part of the
   * transcript that moved; a source with no session reports only that its entries changed. */
  private handleSourceEvent(event: AgentSessionEvent | undefined): void {
    if (this.closed) return;
    if (event === undefined) {
      // A source with no session says only that its entries changed: what it holds now replaces
      // what it held, so nothing cached may survive the next frame.
      this.invalidate();
      this.scheduleRender();
      return;
    }
    if (event.type === "message_update") {
      const me = event.assistantMessageEvent;
      const prevThinking = this.streamingThinking;
      const prevText = this.streamingText;
      switch (me?.type) {
        case "thinking_start":
        case "thinking_end":
          this.streamingThinking = "";
          this.streamingThinkingMd?.setText("");
          this.refreshStreamingMessage();
          break;
        case "thinking_delta":
          this.streamingThinking += me.delta;
          this.ensureThinkingMd().setText(this.streamingThinking);
          break;
        case "text_start":
        case "text_end":
          this.streamingText = "";
          this.streamingTextMd?.setText("");
          this.refreshStreamingMessage();
          break;
        case "text_delta":
          this.streamingText += me.delta;
          this.ensureTextMd().setText(this.streamingText);
          break;
      }
      if (this.streamingThinking !== prevThinking || this.streamingText !== prevText) {
        this.scheduleRender();
      }
    } else if (event.type === "tool_execution_start") {
      this.toolStartedAt.set(event.toolCallId, Date.now());
      this.toolPartialCalls.delete(event.toolCallId);
      this.refreshToolCalls([event.toolCallId]);
    } else if (event.type === "tool_execution_update") {
      const hadPartial = this.toolPartialCalls.has(event.toolCallId);
      const calls = nestedToolCallsFrom(event.partialResult?.details);
      if (calls.length > 0) this.toolPartialCalls.set(event.toolCallId, calls);
      else this.toolPartialCalls.delete(event.toolCallId);
      if (hadPartial || calls.length > 0) this.refreshToolCalls([event.toolCallId]);
    } else if (event.type === "tool_execution_end") {
      const startedAt = this.toolStartedAt.get(event.toolCallId);
      this.toolStartedAt.delete(event.toolCallId);
      // pi >= 1.4 reports the monotonic duration on the event; older typings lack the field.
      const reportedMs = (event as { durationMs?: number }).durationMs;
      const durationMs = reportedMs ?? (startedAt === undefined ? undefined : Date.now() - startedAt);
      if (durationMs !== undefined) this.toolFinishedMs.set(event.toolCallId, durationMs);
      this.refreshToolCalls([event.toolCallId]);
    } else if (event.type === "message_end") {
      if (event.message.role === "toolResult") this.toolPartialCalls.delete(event.message.toolCallId);
      // Session-level end-of-message (pi swaps the final message object
      // into the last slot at "done") — same refresh as the boundaries.
      this.refreshStreamingMessage();
    }
  }
  private ensureThinkingMd(): Markdown {
    if (!this.streamingThinkingMd) {
      this.streamingThinkingMd = new Markdown("", 1, 0, makeMarkdownTheme(this.theme), {
        color: (text: string) => this.theme.fg("thinkingText", text),
        italic: true,
      });
    }
    return this.streamingThinkingMd;
  }

  private ensureTextMd(): Markdown {
    if (!this.streamingTextMd) {
      this.streamingTextMd = new Markdown("", 1, 0, makeMarkdownTheme(this.theme));
    }
    return this.streamingTextMd;
  }

  /**
   * Re-render the call lines of the given tool calls.
   *
   * The per-index message cache would otherwise freeze a call line at whatever
   * "Elapsed" it first showed. Calls without a recorded start (the viewer
   * opened mid-call) show no timing until their result lands.
   */
  private refreshToolCalls(toolCallIds: Iterable<string>): void {
    const ids = new Set(toolCallIds);
    const messages = this.source.messages;
    messages.forEach((msg: any, index: number) => {
      if (msg?.role !== "assistant" || !Array.isArray(msg.content)) return;
      if (msg.content.some((c: any) => c?.type === "toolCall" && ids.has(c.id))) {
        this.messageCache.delete(index);
      }
    });
    this.cachedHistoryLines = undefined;
    this.syncToolTimer();
    this.scheduleRender();
  }

  /** Keep the 1s "Elapsed" redraw running exactly while some call is executing. */
  private syncToolTimer(): void {
    if (this.toolStartedAt.size === 0) {
      this.stopToolTimer();
      return;
    }
    if (this.toolTimer !== undefined) return;
    this.toolTimer = setInterval(() => {
      if (this.closed || this.toolStartedAt.size === 0) {
        this.stopToolTimer();
        return;
      }
      this.refreshToolCalls(this.toolStartedAt.keys());
    }, TOOL_TIMER_TICK_MS);
  }

  /** Pick up tool calls that are executing as the viewer opens: calls with no result yet that the owner knows the start of. */
  private seedRunningToolCalls(): void {
    const getToolStartedAt = this.toolDisplay.getToolStartedAt;
    if (!getToolStartedAt) return;
    const messages: any[] = this.source.messages;
    const settled = new Set<string>();
    for (const msg of messages) {
      if (msg?.role === "toolResult" && msg.toolCallId) settled.add(msg.toolCallId);
    }
    for (const msg of messages) {
      if (msg?.role !== "assistant" || !Array.isArray(msg.content)) continue;
      for (const c of msg.content) {
        if (c?.type !== "toolCall" || !c.id || settled.has(c.id)) continue;
        const startedAt = getToolStartedAt(c.id);
        if (startedAt !== undefined) this.toolStartedAt.set(c.id, startedAt);
      }
    }
    if (this.toolStartedAt.size > 0) this.refreshToolCalls(this.toolStartedAt.keys());
  }

  private stopToolTimer(): void {
    if (this.toolTimer !== undefined) {
      clearInterval(this.toolTimer);
      this.toolTimer = undefined;
    }
  }

  /** Re-read pi's global flag; a flip (ours or anyone's) re-renders every call, since each caches its own lines. */
  private syncToolsExpanded(): void {
    const expanded = this.toolDisplay.isExpanded?.() ?? false;
    if (expanded === this.toolsExpanded) return;
    this.toolsExpanded = expanded;
    this.expandedByCall.clear();
    this.expandedRuns.clear();
    this.expandedTurns.clear();
    this.invalidatePaint();
  }

  /** "Took 4.2s" for a settled call, "Elapsed 4.2s" for a running one, undefined when unknown. */
  private toolTimingText(id: string | undefined, result: ToolResultStatus | undefined): string | undefined {
    if (!id) return undefined;
    const durationMs = result?.durationMs ?? this.toolFinishedMs.get(id);
    if (durationMs !== undefined) {
      const formatted = formatToolDuration(durationMs);
      return formatted === undefined ? undefined : `Took ${formatted}`;
    }
    if (result) return undefined; // settled without a recorded duration
    const startedAt = this.toolStartedAt.get(id);
    if (startedAt === undefined) return undefined;
    const formatted = formatToolDuration(Date.now() - startedAt);
    return formatted === undefined ? undefined : `Elapsed ${formatted}`;
  }

  private scheduleRender(): void {
    if (this.renderTimer !== undefined) return; // already scheduled
    this.renderTimer = setTimeout(() => {
      this.renderTimer = undefined;
      if (!this.closed) this.tui.requestRender();
    }, STREAM_RENDER_DEBOUNCE_MS);
  }

  /**
   * Re-render the in-flight (last) message's cache entry from the session
   * transcript.
   *
   * pi's agent loop replaces the last messages-array slot on every streaming
   * delta, keeping the array reference and length constant — so the per-index
   * cache (keyed on reference + count + width) never goes stale on its own
   * while a message streams, and its entry stays frozen at whatever was on
   * screen when it was first rendered. Meanwhile the streaming accumulators
   * are cleared exactly at the block boundaries, so a completed block would
   * vanish: no longer in an accumulator, and absent from the frozen cache
   * entry that predates it.
   *
   * Called exactly on the events that clear an accumulator (`thinking_start`,
   * `thinking_end`, `text_start`, `text_end`) plus the session's
   * `message_end`. The rebuild happens synchronously, at the boundary itself:
   * at that moment the finished block exists only in the transcript (the
   * accumulator that duplicated it was just cleared, and for a `*_start` the
   * new block has no content yet), so the rebuild can never duplicate the
   * live suffix — deferring the rebuild to the debounced render could land
   * after the next block's deltas arrived, and the cumulative partial would
   * render its block twice. `toolcall_*` events mutate the partial without
   * clearing an accumulator and are deliberately not refreshed here; the call
   * line lands with the next boundary, and `message_end` always follows the
   * last `toolcall_end`, so args are complete before the tool even runs.
   */
  private refreshStreamingMessage(): void {
    const messages = this.source.messages;
    if (messages.length === 0) return;
    const index = messages.length - 1;
    // The transcript portion must be rebuilt from the refreshed entry.
    this.cachedHistoryLines = undefined;
    const msg = messages[index];
    if (this.lastInnerW > 0 && msg?.role === "assistant") {
      // No toolResults: the in-flight message's calls have no results yet
      // (they arrive as later messages) — render the calls as pending.
      this.cacheMessage(index, msg, this.lastInnerW, new Map());
    } else {
      // Nothing to rebuild against (no render yet, or a non-assistant end
      // event) — drop the entry and let the next full build handle it.
      this.messageCache.delete(index);
    }
    this.scheduleRender();
  }

  /**
   * Render a message once and cache what paints it: its own rows, the click targets inside them and,
   * in compact mode, the whole block of each call that layout keeps whole. Such a block changes only
   * when its result, timing, width or expansion changes - and each of those already drops this entry -
   * so a compact rebuild can paint it without rendering anything. An eligible call has no block here:
   * the layout summarizes it or paints its own row.
   */
  private cacheMessage(
    index: number,
    msg: any,
    width: number,
    toolResults: Map<string, ToolResultStatus>,
    indent = 0,
  ): CachedMessage {
    // Leave room for the inset even when a deeply nested row is short on width.
    const inset = Math.min(indent, Math.max(0, width - 8));
    const blocks: ToolBlock[] = [];
    const rows = this.insetRows(this.renderMessage(msg, width - inset, toolResults, blocks), inset);
    const calls = this.compactToolCalls
      ? callsOfMessage(msg, this.nodeStates).map((call) =>
          this.keepsWhole(call, toolResults)
            ? this.insetRows(this.renderToolCall(call, width - inset, toolResults), inset)
            : undefined,
        )
      : [];
    const cached: CachedMessage = { rows, blocks, calls };
    this.messageCache.set(index, cached);
    return cached;
  }

  private insetRows(rows: string[], inset: number): string[] {
    if (inset === 0) return rows;
    const prefix = " ".repeat(inset);
    return rows.map((line) => prefix + line);
  }

  /**
   * One node's header on the background its state gets, as a three-line block like a tool call. A
   * finished node starts folded to this one row, carrying its name, state, elapsed time and last answer
   * line; the header toggles its body.
   */
  private renderNodeRow(node: TranscriptNode, width: number, blocks: ToolBlock[]): string[] {
    const expanded = this.isNodeExpandedById(node.id);
    const hidden = expanded ? 0 : (this.hiddenCounts.get(node.id) ?? 0);
    const parts = [node.title];
    const duration = node.durationMs === undefined ? undefined : formatToolDuration(node.durationMs);
    if (duration) parts.push(duration);
    const summary = node.summary === undefined ? undefined : plainText(node.summary).replace(/\s+/g, " ").trim();
    if (summary) parts.push(summary);
    const note = hidden > 0 ? ` (${hidden} hidden)` : "";
    const marker = `${expanded ? "\u25be" : "\u25b8"} `;
    const header = ` ${marker}${expanded ? node.title : parts.join(" \u00b7 ")}${note} `;
    const bg = nodeBg(node.state);
    const rows = this.wrapInBg(bg, this.callRows(truncateToWidth(header, Math.max(0, width - 2)), bg, width), width);
    blocks.push({ id: node.id, start: 0, end: rows.length, node: true });
    return rows;
  }

  /** Render one message's lines, recording the tool blocks it paints; shared by the rebuild paths. */
  private renderMessage(
    msg: any,
    width: number,
    toolResults: Map<string, ToolResultStatus>,
    blocks: ToolBlock[],
  ): string[] {
    switch (msg.role) {
      case "user":
        return this.renderUserMessage(msg, width);
      case "row":
        return wrapTextWithAnsi(msg.text, width);
      case "node":
        return this.renderNodeRow(msg, width, blocks);
      case "assistant":
      case "turn":
        // A source's own turn is an assistant message's content, with no model metadata attached to it.
        return this.renderAssistantMessage(msg, width, toolResults, blocks);
      case "toolResult":
        // A standalone result message paints nothing: its text reaches the frame inside its call's
        // block, and compact mode paints no such block content at all.
        return [];
      default:
        return [];
    }
  }

  handleInput(data: string): void {
    if (this.closed) return; // already closing, ignore stray keys
    // While composing a steer message, the input owns all keys (Enter sends,
    // Esc cancels -- both wired in openComposer()). Editing keys flow through.
    if (this.composer) {
      this.composer.handleInput(data);
      this.tui.requestRender();
      return;
    }

    if (matchesKey(data, "escape") || matchesKey(data, "q")) {
      this.closed = true;
      this.done(undefined);
      return;
    }

    // Enter opens the steering composer (only while the agent can still be
    // steered) -- then type + Enter sends, Esc or an empty submit returns. When
    // not steerable, fall through so the key still disarms a pending stop.
    if (matchesKey(data, "enter") && this.canSteer()) {
      this.stopArmed = false;
      this.openComposer();
      return;
    }

    // Stop/abort the agent (only while it can still be stopped). Two-press:
    // first "s" arms, second confirms -- any other key disarms.
    if (matchesKey(data, "s")) {
      if (this.isStoppable()) {
        if (this.stopArmed) {
          this.stopArmed = false;
          this.onStop?.();
        } else {
          this.stopArmed = true;
        }
        this.tui.requestRender();
      }
      return;
    }
    if (this.stopArmed) this.stopArmed = false;

    // The viewer owns the key while it has focus. A run's node headers fold one visit at a
    // time; a session's transcript has no nodes, so the key stays pi's tool-output toggle.
    if (this.keys.toggleExpand(data)) {
      const node = this.currentNodeId();
      if (node === undefined) this.toolDisplay.toggleExpanded?.();
      else this.toggleNode(node);
      this.tui.requestRender();
      return;
    }

    if (this.keys.toggleThinking(data) && this.sessionBacked()) {
      this.thinkingVisible = !this.thinkingVisible;
      this.invalidate(); // Clear cache so messages re-render with new visibility
      this.tui.requestRender();
      return;
    }

    const viewportHeight = this.viewportHeight();
    const maxScroll = this.scrollMax();

    if (this.keys.scrollUp(data)) {
      this.scrollBy(-1);
    } else if (this.keys.scrollDown(data)) {
      this.scrollBy(1);
    } else if (this.keys.pageUp(data)) {
      this.scrollOffset = Math.max(0, this.scrollOffset - viewportHeight);
      this.autoScroll = false;
    } else if (this.keys.pageDown(data)) {
      this.scrollOffset = Math.min(maxScroll, this.scrollOffset + viewportHeight);
      this.autoScroll = this.scrollOffset >= maxScroll;
    } else if (matchesKey(data, "home") || data === "g") {
      this.scrollOffset = 0;
      this.autoScroll = false;
    } else if (matchesKey(data, "end") || data === "G") {
      this.scrollOffset = maxScroll;
      this.autoScroll = true;
    }
  }

  /**
   * Mouse wheel scrolls the conversation. Without this handler pi's
   * alternate-screen renderer treats the event as unhandled and scrolls the
   * chat behind the overlay instead.
   */
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.closed) return undefined;
    if (event.type === "click" && event.button === "left") return this.toggleCallAt(event.y);
    if (event.type !== "wheel" || !event.wheelDelta) return undefined;
    this.scrollBy(event.wheelDelta);
    return { handled: true };
  }

  /** Clicking a node header folds that visit; clicking a settled tool call opens just that call. */
  private toggleCallAt(row: number): TuiMouseEventResult | undefined {
    const origin = this.clickOrigin;
    if (!origin) return undefined;
    const contentRow = row - origin.topRow;
    if (contentRow < 0 || contentRow >= origin.rows) return undefined;
    const line = origin.firstLine + contentRow;
    const block = this.toolBlocks.find((b) => line >= b.start && line < b.end);
    if (!block) return undefined;

    if (block.node) {
      this.focusedNodeId = block.id;
      this.toggleNode(block.id);
    } else if (block.turn) {
      if (this.expandedTurns.has(block.id)) this.expandedTurns.delete(block.id);
      else this.expandedTurns.add(block.id);
    } else if (block.run) {
      if (this.expandedRuns.has(block.id)) this.expandedRuns.delete(block.id);
      else this.expandedRuns.add(block.id);
    } else {
      this.expandedByCall.set(block.id, !this.isCallExpanded(block.id));
    }
    this.invalidatePaint();
    return { handled: true };
  }

  /** The node the keyboard toggle answers: the one last clicked, else the last header on screen. */
  private currentNodeId(): string | undefined {
    if (this.focusedNodeId !== undefined && this.nodeStates.has(this.focusedNodeId)) return this.focusedNodeId;
    const origin = this.clickOrigin;
    const onScreen = this.nodeBlocks.filter(
      (block) =>
        origin === undefined || (block.start >= origin.firstLine && block.start < origin.firstLine + origin.rows),
    );
    return (onScreen.length > 0 ? onScreen : this.nodeBlocks).at(-1)?.id;
  }

  /** Fold or unfold one visit; opening a call opens the visits nested inside it too. */
  private toggleNode(id: string): void {
    const expanded = !this.isNodeExpandedById(id);
    this.expandedByNode.set(id, expanded);
    if (expanded) this.expandDescendants(id);
    this.invalidatePaint();
  }

  /** A reader opening a call asks for the progress inside it, not another layer of headers. */
  private expandDescendants(id: string): void {
    const nodes = new Map(this.source.messages.flatMap((entry) => (entry.role === "node" ? [[entry.id, entry]] : [])));
    const parents = new Map([...nodes].map(([key, node]) => [key, node.parentId]));
    for (const [key, node] of nodes) {
      for (let parent = node.parentId; parent !== undefined; parent = parents.get(parent)) {
        if (parent === id) {
          this.expandedByNode.set(key, true);
          break;
        }
      }
    }
  }

  private isNodeExpandedById(id: string): boolean {
    return this.expandedByNode.get(id) ?? (this.nodeStates.get(id) !== "done" || this.openVisitChain.has(id));
  }

  /** Scroll by `delta` lines (negative = up), clamped; re-engages auto-scroll when at the bottom. */
  private scrollBy(delta: number): void {
    const maxScroll = this.scrollMax();
    this.scrollOffset = Math.min(maxScroll, Math.max(0, this.scrollOffset + delta));
    this.autoScroll = this.scrollOffset >= maxScroll;
  }

  /**
   * The Agent card's fields in the card's order: status icon and words, name, model/thinking tag and
   * description, then a metadata row of the stats the card allows, worktree and output file. A record
   * with no metadata draws one row, which the chrome count follows.
   */
  private headerLines(): string[] {
    const th = this.theme;
    const record = this.record;
    const name = recordDisplayName(record, getDisplayName(record.display.type));
    const { icon, statusText } = finishedIconAndStatus(
      record.lifecycle,
      record.error,
      th,
      record.display.type || undefined,
    );
    const { model, thinking } = resolveAgentModelThinking(record, this.modelDisplayStyle);
    const tag =
      this.modelThinkingPlacement === "header" ? buildModelThinkingTag(model, thinking, this.statsVisibility) : "";
    const header =
      `${icon}${statusText} ${th.bold(name)}${tag ? ` ${th.fg("dim", tag)}` : ""}` +
      `  ${th.fg("dim", recordDescription(record))}`;

    const stats = buildStatsParts(recordStatsArgs(record), th, this.statsVisibility).join("·");
    // The card's metadata row, with its stats between the model/thinking it may lead with and where
    // the record lives.
    const card = buildMetadataLineParts(
      record,
      this.modelDisplayStyle,
      this.statsVisibility,
      this.modelThinkingPlacement,
    );
    card.splice(card.length - buildLocationParts(record).length, 0, stats);
    const metadata = card.filter((part) => part !== "");
    if (metadata.length === 0) return [header];
    return [header, fgPreservingNestedStyles(th, "dim", metadata.join(" · "))];
  }

  render(width: number): string[] {
    if (this.closed) return []; // closing — framework may still call render after done()
    if (width < 6) {
      // Too narrow for any meaningful rendering, so there is no frame to hit-test against.
      this.clickOrigin = undefined;
      return [];
    }
    this.syncToolsExpanded();
    const th = this.theme;
    const innerW = width - 4; // border + padding
    this.lastInnerW = innerW;
    const lines: string[] = [];

    const row = (content: string) => {
      const padded = content + " ".repeat(Math.max(0, innerW - visibleWidth(content)));
      return th.fg("border", "│") + " " + truncateToWidth(padded, innerW, "...", true) + " " + th.fg("border", "│");
    };
    const hrTop = th.fg("border", `╭${"─".repeat(width - 2)}╮`);
    const hrBot = th.fg("border", `╰${"─".repeat(width - 2)}╯`);
    const hrMid = row(th.fg("dim", "─".repeat(innerW)));

    // Header
    lines.push(hrTop);
    const header = this.headerLines();
    for (const content of header) lines.push(row(content));
    lines.push(hrMid);

    // Content area
    const history = this.buildHistoryLines(innerW);
    const streaming = this.buildStreamingLines(innerW);
    const totalContentLines = history.length + streaming.length;
    const viewportHeight = this.viewportHeight();
    const maxScroll = Math.max(0, totalContentLines - viewportHeight);

    if (this.autoScroll) {
      this.scrollOffset = maxScroll;
    }

    const visibleStart = Math.min(this.scrollOffset, maxScroll);
    // Recorded from what is actually painted, so a click maps to the row under
    // the pointer even when auto-scroll or streaming moved the window.
    this.clickOrigin = { topRow: lines.length, firstLine: visibleStart, rows: viewportHeight };

    for (let i = visibleStart; i < visibleStart + viewportHeight; i++) {
      const text = i < history.length ? history[i] : streaming[i - history.length];
      lines.push(row(text ?? ""));
    }

    // Footer
    lines.push(hrMid);
    // US-2: the action verb distinguishes steering a running agent from
    // continuing a settled one.
    const steerVerb = isActiveRecord(this.record) ? "steer" : "continue";
    if (this.composer) {
      // Composer row: the Input renders its own `> ` prompt and cursor.
      lines.push(row(this.composer.render(innerW)[0] ?? ""));
      const composeHint = th.fg("dim", "Enter send · Esc cancel");
      const composeLeft = th.fg("accent", `✎ ${steerVerb}`);
      const composeGap = Math.max(1, innerW - visibleWidth(composeLeft) - visibleWidth(composeHint));
      lines.push(row(composeLeft + " ".repeat(composeGap) + composeHint));
    } else {
      // Actions on the left, navigation on the right.
      const sep = th.fg("dim", " · ");
      const actions: string[] = [];
      if (this.canSteer()) actions.push(th.fg("dim", `Enter ${steerVerb}`));
      if (this.isStoppable()) {
        actions.push(this.stopArmed ? th.fg("error", "s again to STOP") : th.fg("dim", "s stop"));
      }
      const sessionBacked = this.sessionBacked();
      const thinkingKey = sessionBacked ? this.keys.thinkingHint() : undefined;
      if (thinkingKey !== undefined) actions.push(th.fg("dim", `${keyLabel(thinkingKey)} thinking`));
      // The fold is the reader's tool-output flag, whichever kind of record this is: a run's turns have
      // no result bodies, but its calls group and ungroup the same way.
      const expandKey = this.keys.expandHint();
      if (expandKey !== undefined) {
        actions.push(th.fg("dim", `${keyLabel(expandKey)} ${this.nodeBlocks.length > 0 ? "node" : "tools"}`));
      }
      const footerRight = th.fg("dim", "↑↓ scroll · g/G top/bottom · PgUp/PgDn · Esc/q close");

      // Prepend scroll position readout only when there's spare width
      const currentLine = Math.min(visibleStart + viewportHeight, totalContentLines);
      const scrollPct = totalContentLines <= viewportHeight ? 100 : Math.round((currentLine / totalContentLines) * 100);
      const count = th.fg("dim", `(${currentLine}/${totalContentLines} · ${scrollPct}%)`);
      const withCount = [count, ...actions].join(sep);
      // Widest left side that still fits beside the navigation group, readout first.
      const fits = (left: string) => visibleWidth(left) + 1 + visibleWidth(footerRight) <= innerW;
      const footerLeft = [withCount, count, actions.join(sep)].find(fits) ?? "";

      const footerGap = Math.max(1, innerW - visibleWidth(footerLeft) - visibleWidth(footerRight));
      lines.push(row(footerLeft + " ".repeat(footerGap) + footerRight));
    }
    lines.push(hrBot);

    return lines;
  }

  /** The record's session is the capability flag: steering, thinking blocks and tool calls exist only behind one. */
  private sessionBacked(): boolean {
    return !!this.record.execution.session;
  }

  private isStoppable(): boolean {
    return !!this.onStop && isActiveRecord(this.record);
  }

  private canSteer(): boolean {
    // Offered whenever a session exists — a settled agent can be continued.
    return !!this.onSteer && this.sessionBacked();
  }

  private openComposer(): void {
    const input = new Input();
    input.focused = true;
    input.onSubmit = (value: string) => {
      const message = value.trim();
      if (message) this.onSteer?.(message);
      this.closeComposer();
    };
    input.onEscape = () => {
      this.closeComposer();
    };
    this.composer = input;
    this.tui.requestRender();
  }

  private closeComposer(): void {
    this.composer = undefined;
    this.tui.requestRender();
  }

  /** Drop the cached paint: the next frame renders every message again. */
  private invalidatePaint(): void {
    this.messageCache.clear();
    this.cachedHistoryLines = undefined;
  }

  invalidate(): void {
    this.invalidatePaint();
    this.clickOrigin = undefined; // no frame on screen, so the rows its blocks were mapped to are gone
    this.nodeBlocks = [];
    this.cacheMeta = { count: 0, width: 0, messagesRef: undefined };
  }

  dispose(): void {
    this.closed = true;
    this.stopToolTimer();
    this.invalidate();
    if (this.renderTimer !== undefined) {
      clearTimeout(this.renderTimer);
      this.renderTimer = undefined;
    }
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = undefined;
    }
  }
  setModelDisplayStyle(style: "id" | "name") {
    this.modelDisplayStyle = style;
  }

  private viewportHeight(): number {
    // Count the chrome rather than paint over it: a frame taller than the terminal composites past
    // the footer's bottom border. Composer adds a row; the header adds what this record draws.
    const chrome = CHROME_LINES_BASE + this.headerLines().length + (this.composer ? 1 : 0);
    return overlayViewportRows(this.tui.terminal.rows, chrome);
  }

  private scrollMax(): number {
    const width = this.lastInnerW;
    if (width <= 0) return 0;
    const totalLines = this.buildHistoryLines(width).length + this.buildStreamingLines(width).length;
    return Math.max(0, totalLines - this.viewportHeight());
  }
  /**
   * Drop cached assistant messages whose tool calls just received a result.
   *
   * A tool call line's background derives from whether its result exists
   * (`toolPendingBg` vs `toolSuccessBg`/`toolErrorBg`), and assistant messages
   * are cached per-index. A newly arrived toolResult must therefore invalidate
   * the cached assistant that references it, or the call line would stay stuck
   * in its pending color even though the call has settled.
   */
  private invalidateCacheForNewMessages(newMsgs: any[], oldCount: number, allMessages: any[]): void {
    const newToolCallIds = new Set<string>();
    for (const m of newMsgs) {
      if (m.role === "toolResult" && m.toolCallId) {
        newToolCallIds.add(m.toolCallId);
      }
    }
    if (newToolCallIds.size === 0) return;

    for (let i = 0; i < oldCount; i++) {
      if (!this.messageCache.has(i)) continue;
      const msg = allMessages[i];
      if (msg?.role !== "assistant") continue;
      for (const c of msg.content) {
        if (c.type === "toolCall" && newToolCallIds.has(c.id)) {
          this.messageCache.delete(i);
          break;
        }
      }
    }
  }

  /** Record the messages array reference so array replacement (e.g. compaction) is detected. */
  private updateCacheMeta(messages: any[], width: number): void {
    this.cacheMeta = { count: messages.length, width, messagesRef: messages };
    this.cachedHistoryLines = undefined;
  }

  private wrapInBg(bg: string, inner: string[], width: number): string[] {
    const fill = this.theme.bg(bg, " ".repeat(width));
    return [fill, ...inner, fill];
  }

  private renderUserMessage(msg: any, width: number): string[] {
    const th = this.theme;
    const text = userText(msg);
    if (!text.trim()) return [];
    const wrapped = wrapTextWithAnsi(text.trim(), width - 2);
    const inner: string[] = [];
    for (const line of wrapped) {
      const padNeeded = Math.max(0, width - 2 - visibleWidth(line));
      inner.push(th.bg("userMessageBg", th.fg("userMessageText", ` ${line}${" ".repeat(padNeeded)} `)));
    }
    return [...this.wrapInBg("userMessageBg", inner, width), ""];
  }

  private renderAssistantMessage(
    msg: any,
    width: number,
    toolResults: Map<string, ToolResultStatus>,
    blocks: ToolBlock[],
  ): string[] {
    const th = this.theme;
    const lines: string[] = [];
    const textParts: string[] = [];
    const thinkingParts: string[] = [];
    for (const c of msg.content) {
      if (c.type === "text" && c.text) textParts.push(c.text);
      else if (c.type === "thinking" && c.thinking) thinkingParts.push(c.thinking);
    }
    // Thinking blocks — italic Markdown, matching Pi's assistant-message.ts
    if (thinkingParts.length > 0) {
      if (this.thinkingVisible) {
        const md = new Markdown(thinkingParts.join("\n\n").trim(), 1, 0, makeMarkdownTheme(th), {
          color: (text: string) => th.fg("thinkingText", text),
          italic: true,
        });
        lines.push(...md.render(width));
        lines.push("");
      } else {
        lines.push(...this.renderHiddenThinkingLabel());
      }
    }
    // Assistant text
    if (textParts.length > 0) {
      const md = new Markdown(textParts.join("\n\n").trim(), 1, 0, makeMarkdownTheme(th));
      const textLines = md.render(width);
      if (textLines.length > 0) {
        lines.push(...textLines);
        lines.push("");
      }
    }
    // Tool calls. In compact mode the assembly paints them per frame, and cacheMessage keeps the
    // blocks of the calls that layout keeps whole beside these rows rather than inside them.
    if (this.compactToolCalls) return lines;
    for (const tc of callsOfMessage(msg, this.nodeStates)) {
      this.appendCallBlock(tc, width, toolResults, lines, blocks);
    }
    return lines;
  }

  /**
   * One call's complete normal block: fill bars, result (never in compact mode), its own trailing
   * blank row, click target included. `cached` supplies the block's own rows, so a cached message is
   * not rendered again.
   */
  private appendCallBlock(
    tc: ToolCall,
    width: number,
    toolResults: Map<string, ToolResultStatus>,
    lines: string[],
    blocks: ToolBlock[],
    cached?: string[],
    indent = 0,
  ): void {
    const start = lines.length;
    const inset = Math.min(indent, Math.max(0, width - 8));
    lines.push(...(cached ?? this.insetRows(this.renderToolCall(tc, width - inset, toolResults), inset)));
    // Like pi, only a call with a result can be toggled by clicking it.
    if (tc.id && toolResults.has(tc.id)) blocks.push({ id: tc.id, start, end: lines.length });
    lines.push("");
  }

  private renderToolCall(tc: ToolCall, width: number, toolResults: Map<string, ToolResultStatus>): string[] {
    const th = this.theme;
    const expanded = this.isCallExpanded(tc.id);
    const result = resultFor(tc, toolResults);
    const bg = callBg(result);
    const timing = this.toolTimingText(tc.id, result);
    // Collapsed: timing sits on the title line. Expanded: at the end, like pi's muted footer line.
    const inner = this.callRows(this.callTitleText(tc, expanded ? undefined : timing), bg, width);
    const calls = this.nestedCallsFor(tc, result);
    if (calls.length > 0) this.appendNestedCalls(calls, width, bg, expanded, inner);
    // Compact mode shows no result body for any call, an ungrouped one included.
    if (!this.compactToolCalls) {
      inner.push(
        ...this.bodyRows(
          this.bodyLines(resultText(result?.content), width - 2, expanded, tc.name === "bash"),
          bg,
          width,
        ),
      );
    }
    if (timing && expanded) {
      for (const line of ["", th.fg("muted", timing)]) {
        inner.push(th.bg(bg, ` ${line}${" ".repeat(Math.max(0, width - 2 - visibleWidth(line)))} `));
      }
    }
    return this.wrapInBg(bg, inner, width);
  }

  private nestedCallsFor(call: ToolCall, result?: ToolResultStatus): NestedToolCall[] {
    if (call.details !== undefined) return nestedToolCallsFrom(call.details);
    if (result !== undefined) return nestedToolCallsFrom(result.details);
    return call.id === undefined ? [] : (this.toolPartialCalls.get(call.id) ?? []);
  }

  /** A call with nested details keeps its block whole, like an ungrouped tool. */
  private keepsWhole(call: ToolCall, toolResults: Map<string, ToolResultStatus>): boolean {
    return this.ungroupedTools.has(call.name) || this.nestedCallsFor(call, resultFor(call, toolResults)).length > 0;
  }

  private appendNestedCalls(
    calls: NestedToolCall[],
    width: number,
    parentBg: ToolBg,
    expanded: boolean,
    lines: string[],
  ): void {
    let run: NestedToolCall[] = [];
    const appendRun = () => {
      if (run.length === 1) this.appendNestedCall(run[0]!, width, parentBg, expanded, lines);
      else if (run.length > 1) {
        const state = (
          [
            ["error", "failed"],
            ["cancelled", "cancelled"],
            ["running", "running"],
          ] as const
        )
          .flatMap(([status, label]) => {
            const count = run.filter((call) => call.status === status).length;
            return count === 0 ? [] : [`${count} ${label}`];
          })
          .join(", ");
        lines.push(...this.callRows(this.runSummaryText(run, state), "toolPendingBg", width));
      }
      run = [];
    };

    for (const call of calls) {
      if (this.compactToolCalls && !expanded && !this.ungroupedTools.has(call.name)) {
        run.push(call);
      } else {
        appendRun();
        this.appendNestedCall(call, width, parentBg, expanded, lines);
      }
    }
    appendRun();
  }

  private appendNestedCall(call: NestedToolCall, width: number, bg: ToolBg, expanded: boolean, lines: string[]): void {
    const duration = nestedDuration(call.durationMs);
    const detail = nestedCallLine(call.name, call.args, this.theme, expanded);
    // Row padding (2) plus the status icon and its space (2); the duration keeps its own space.
    const room = width - 4 - (duration ? visibleWidth(duration) + 1 : 0);
    const row = `${nestedStatusIcon(call.status, this.theme)} ${expanded ? detail : truncateToWidth(detail, room)}`;
    lines.push(...this.callRows(duration ? `${row} ${this.theme.fg("dim", duration)}` : row, bg, width));
    // Why a nested call failed belongs to its row, and only the reader who asked for detail sees it.
    if (expanded && call.error) {
      lines.push(...this.callRows(this.theme.fg("error", `  ${call.error}`), bg, width));
    }
  }

  /** The call row's own text: pi's call line, then the timing, padded for the fill bar. */
  private callTitleText(tc: ToolCall, timing: string | undefined): string {
    return ` ${formatCallLine(tc.name, tc.args, this.theme, this.isCallExpanded(tc.id), timing)} `;
  }

  /** Wrap one row of text and paint it full width on a call's status background. */
  private callRows(text: string, bg: ToolBg, width: number): string[] {
    const th = this.theme;
    return wrapTextWithAnsi(text, width - 2).map((line) => {
      const padNeeded = Math.max(0, width - visibleWidth(line));
      return th.bg(bg, th.fg("toolTitle", `${line}${" ".repeat(padNeeded)}`));
    });
  }

  /**
   * Compact entries in display order, in two passes: group consecutive eligible calls into runs, then
   * fold the finished turn above the last reply. Rows a message paints and excluded calls end a run;
   * pi's expanded flag shows every call, so no run forms and no turn folds.
   */
  private compactEntries(
    visible: readonly { entry: TranscriptEntry; index: number; indent: number }[],
    width: number,
    toolResults: Map<string, ToolResultStatus>,
  ): CompactEntry[] {
    const entries: CompactPosition[] = [];
    let openRun: { kind: "run"; id: string; calls: ToolCall[]; indent: number } | undefined;
    visible.forEach(({ entry: msg, index: msgIndex, indent }) => {
      // In compact mode a cached message's rows hold no call rows, so they are the one answer to
      // "does this message paint visible content?": blank text and blank turns paint nothing, so they
      // do not end the open run. The same entry holds the blocks the layout keeps whole, by position.
      const cached = this.messageCache.get(msgIndex) ?? this.cacheMessage(msgIndex, msg, width, toolResults, indent);
      entries.push({
        kind: "rows",
        rows: cached.rows,
        blocks: cached.blocks,
        ...(hasTextReply(msg) ? { reply: true as const } : {}),
      });
      if (cached.rows.length > 0) openRun = undefined;
      for (const [position, call] of callsOfMessage(msg, this.nodeStates).entries()) {
        const keepWhole = this.keepsWhole(call, toolResults);
        if (this.toolsExpanded || keepWhole) {
          entries.push(
            keepWhole
              ? { kind: "normal-call", call, cachedBlock: cached.calls[position], indent }
              : { kind: "compact-call", call, indent },
          );
          openRun = undefined;
        } else if (openRun) {
          openRun.calls.push(call);
        } else {
          openRun = { kind: "run", id: `run-${msgIndex}-${position}`, calls: [call], indent };
          entries.push(openRun);
        }
      }
    });
    return this.collapseFinishedTurns(entries);
  }

  /**
   * Pass two: fold the finished turn above the last model reply. A stretch of two or more call
   * positions (runs, ungrouped blocks or both) becomes one clickable row; one call stays as it is.
   */
  private collapseFinishedTurns(entries: CompactPosition[]): CompactEntry[] {
    if (this.toolsExpanded) return entries;
    let lastReply = -1;
    entries.forEach((entry, index) => {
      if (entry.kind === "rows" && entry.rows.length > 0 && entry.reply === true) lastReply = index;
    });
    if (lastReply === -1) return entries;

    const out: CompactEntry[] = [];
    let stretch: { calls: ToolCall[]; entries: CompactEntry[]; indent: number } | undefined;
    const flush = () => {
      const open = stretch;
      stretch = undefined;
      if (open === undefined) return;
      const only = open.entries[0];
      if (open.entries.length === 1 && only?.kind === "normal-call") {
        // A finished turn that made one ungrouped call folds that call's block to its own row; no turn
        // is ever summarized as one tool.
        out.push({ kind: "compact-call", call: only.call, indent: only.indent });
        return;
      }
      if (open.entries.length < 2) {
        out.push(...open.entries);
        return;
      }
      out.push({
        kind: "turn",
        id: `turn-${open.calls[0].id}`,
        calls: open.calls,
        entries: open.entries,
        indent: open.indent,
      });
    };
    entries.forEach((entry, index) => {
      if (entry.kind === "rows") {
        // Rows a finished turn paints sit between its calls, so they end the stretch they closed; the
        // blank ones a message that paints nothing contributes leave the turn one stretch.
        if (entry.rows.length > 0) flush();
        out.push(entry);
        return;
      }
      if (index > lastReply) {
        flush();
        out.push(entry);
        return;
      }
      const opened = (stretch ??= {
        calls: [],
        entries: [],
        indent: entry.indent,
      });
      opened.entries.push(entry);
      opened.indent = entry.indent;
      if (entry.kind === "run") opened.calls.push(...entry.calls);
      else opened.calls.push(entry.call);
    });
    flush();
    return out;
  }

  /**
   * Compact content rows and their click targets. Grouping comes straight from the transcript, never
   * from cached rows; a call the layout keeps whole paints the block cached with its own message.
   *
   * Every compact display item ends with the blank row a normal call block already ends with, so the
   * spacing around a summary and between two displayed calls is the viewer's usual one. Visible
   * content and an excluded call's block carry their own spacing and get nothing added around them.
   */
  private appendCompactRows(
    visible: readonly { entry: TranscriptEntry; index: number; indent: number }[],
    width: number,
    toolResults: Map<string, ToolResultStatus>,
    lines: string[],
    toolBlocks: ToolBlock[],
  ): void {
    for (const entry of this.compactEntries(visible, width, toolResults)) {
      this.appendCompactEntry(entry, width, toolResults, lines, toolBlocks);
    }
  }

  private appendCompactEntry(
    entry: CompactEntry,
    width: number,
    toolResults: Map<string, ToolResultStatus>,
    lines: string[],
    toolBlocks: ToolBlock[],
  ): void {
    if (entry.kind === "rows") {
      const base = lines.length;
      lines.push(...entry.rows);
      for (const block of entry.blocks) {
        toolBlocks.push({ ...block, start: base + block.start, end: base + block.end });
      }
      return;
    }
    if (entry.kind === "normal-call") {
      // A missing block means the message grew in place since it was cached, so render this one.
      this.appendCallBlock(entry.call, width, toolResults, lines, toolBlocks, entry.cachedBlock, entry.indent);
      return;
    }
    if (entry.kind === "compact-call") {
      this.appendCompactCall(entry.call, width, toolResults, lines, entry.indent);
      lines.push("");
      return;
    }
    // A run of one is that call's own row, never a summary of one tool.
    if (entry.kind === "run" && entry.calls.length === 1) {
      this.appendCompactCall(entry.calls[0]!, width, toolResults, lines, entry.indent);
      lines.push("");
      return;
    }
    const start = lines.length;
    const calls = entry.calls;
    const inset = Math.min(entry.indent, Math.max(0, width - 8));
    lines.push(...this.insetRows(this.callRows(this.runSummaryText(calls), "toolPendingBg", width - inset), inset));
    toolBlocks.push(
      entry.kind === "turn"
        ? { id: entry.id, turn: true, start, end: lines.length }
        : { id: entry.id, run: true, start, end: lines.length },
    );
    lines.push("");
    // A summary the reader opened stays above what it holds, so it remains the target that folds it back.
    if (entry.kind === "turn" && this.expandedTurns.has(entry.id)) {
      for (const inner of entry.entries) this.appendCompactEntry(inner, width, toolResults, lines, toolBlocks);
    }
    if (entry.kind === "run" && this.expandedRuns.has(entry.id)) {
      for (const call of calls) {
        this.appendCompactCall(call, width, toolResults, lines, entry.indent);
        lines.push("");
      }
    }
  }

  /**
   * A run of calls as one summary row: count and names in first-seen order, no timing of its own.
   * It stays on the neutral pending background - a group can mix outcomes, so no single status colour
   * describes it. `state` carries the breakdown when the caller knows it (nested calls).
   */
  private runSummaryText(calls: readonly { name: string }[], state = ""): string {
    const names = plainText([...new Set(calls.map((call) => call.name))].join(", "));
    return this.theme.bold(` ${calls.length} tools (${names})${state ? ` · ${state}` : ""} `);
  }

  /** One eligible call as one status-colored row: no fill bars, no result, no padding of its own. */
  private appendCompactCall(
    call: ToolCall,
    width: number,
    toolResults: Map<string, ToolResultStatus>,
    lines: string[],
    indent = 0,
  ): void {
    const result = resultFor(call, toolResults);
    const timing = this.toolTimingText(call.id, result);
    const inset = Math.min(indent, Math.max(0, width - 8));
    lines.push(
      ...this.insetRows(this.callRows(this.callTitleText(call, timing), callBg(result), width - inset), inset),
    );
  }

  /**
   * A block's body as plain wrapped text (no per-tool renderers): the whole body when expanded, else
   * COLLAPSED_RESULT_LINES plus a hint naming the toggle key. bash keeps the tail (its verdict is at
   * the end), the rest keep the head.
   */
  private bodyLines(text: string, width: number, expanded: boolean, keepTail = false): string[] {
    const all = dropTrailingBlankRows(wrapTextWithAnsi(text, width));
    if (expanded || all.length <= COLLAPSED_RESULT_LINES) return all;
    const hidden = all.length - COLLAPSED_RESULT_LINES;
    if (keepTail) return [this.expandHintLine(`${hidden} earlier lines`), ...all.slice(-COLLAPSED_RESULT_LINES)];
    return [...all.slice(0, COLLAPSED_RESULT_LINES), this.expandHintLine(`${hidden} more lines`)];
  }

  /** Body lines painted on their block's background, inset one cell like a call's result. */
  private bodyRows(lines: string[], bg: ToolBg, width: number): string[] {
    const th = this.theme;
    return lines.map((line) => {
      const padNeeded = Math.max(0, width - 2 - visibleWidth(line));
      return th.bg(bg, ` ${th.fg("toolOutput", line)}${" ".repeat(padNeeded)} `);
    });
  }

  /** "... (N more lines, ctrl+o to expand)" colored like pi's keyHint. */
  private expandHintLine(what: string): string {
    const th = this.theme;
    const key = this.keys.expandHint();
    return (
      th.fg("muted", `... (${what}${key ? "," : ""}`) +
      (key ? ` ${th.fg("dim", key)}${th.fg("muted", " to expand")}` : "") +
      th.fg("muted", ")")
    );
  }

  /** A clicked call's own state, else pi's global flag. */
  private isCallExpanded(id: string | undefined): boolean {
    return (id !== undefined ? this.expandedByCall.get(id) : undefined) ?? this.toolsExpanded;
  }

  /** How many entries each folded header would take off screen, counting its whole subtree. */
  private hiddenCountsOf(
    messages: readonly TranscriptEntry[],
    nodes: ReadonlyMap<string, TranscriptNode>,
  ): Map<string, number> {
    const counts = new Map<string, number>();
    const parents = new Map([...nodes].map(([id, node]) => [id, node.parentId]));
    for (const entry of messages) {
      for (let id = entryOwner(entry); id !== undefined; id = parents.get(id)) {
        if (nodes.has(id)) counts.set(id, (counts.get(id) ?? 0) + 1);
      }
    }
    return counts;
  }

  /** Whether any header on this entry's chain of enclosing nodes is folded. */
  private hiddenByFold(
    entry: TranscriptEntry,
    nodes: Map<string, TranscriptNode>,
    parents: Map<string, string | undefined>,
  ): boolean {
    for (let id = entryOwner(entry); id !== undefined; id = parents.get(id)) {
      if (nodes.has(id) && !this.isNodeExpandedById(id)) return true;
    }
    return false;
  }

  /** Two cells per enclosing fold, so a marker's body visibly belongs to the header above it. */
  private nestingDepth(
    entry: TranscriptEntry,
    nodes: ReadonlyMap<string, TranscriptNode>,
    parents: ReadonlyMap<string, string | undefined>,
  ): number {
    let depth = 0;
    for (let id = entryOwner(entry); id !== undefined; id = parents.get(id)) {
      if (nodes.has(id)) depth += 1;
    }
    return depth * 2;
  }

  private buildHistoryLines(width: number): readonly string[] {
    const messages = this.source.messages;

    if (messages.length === 0) {
      this.cachedHistoryLines = undefined;
      this.toolBlocks = []; // no calls on screen, so nothing to hit
      this.nodeBlocks = [];
      this.nodeStates.clear();
      this.hiddenCounts.clear();
      this.openVisitChain.clear();
      this.expandedTurns.clear();
      return [this.theme.fg("dim", "(waiting for first message...)")];
    }

    // Invalidate cache on array replacement or width change (both require full rebuild)
    if (messages !== this.cacheMeta.messagesRef || width !== this.cacheMeta.width) {
      this.messageCache.clear();
      this.updateCacheMeta(messages, width);
    } else if (messages.length !== this.cacheMeta.count) {
      // Message count changed — only invalidate entries affected by new messages.
      const newMsgs = messages.slice(this.cacheMeta.count);
      this.invalidateCacheForNewMessages(newMsgs, this.cacheMeta.count, messages);
      this.updateCacheMeta(messages, width);
    }

    if (this.cachedHistoryLines) return this.cachedHistoryLines;

    // Only a rebuild needs the call-id lookup for result colors and text.
    const toolResults = new Map<string, ToolResultStatus>();
    for (const msg of messages) {
      if (msg.role === "toolResult" && msg.toolCallId) {
        toolResults.set(msg.toolCallId, msg);
      }
    }

    const nodes = new Map<string, TranscriptNode>();
    for (const entry of messages) {
      if (entry.role === "node") nodes.set(entry.id, entry);
    }
    this.nodeStates = new Map([...nodes].map(([id, node]) => [id, node.state]));
    this.hiddenCounts = this.hiddenCountsOf(messages, nodes);
    const parents = new Map([...nodes].map(([id, node]) => [id, node.parentId]));
    // Keep the newest visit and its ancestor calls open until the next visit starts, not until it ends.
    const newest = [...messages].reverse().find((entry) => entry.role === "node");
    this.openVisitChain = new Set();
    for (let id = newest?.role === "node" ? newest.id : undefined; id !== undefined; id = parents.get(id)) {
      this.openVisitChain.add(id);
    }
    const visible = messages
      .map((entry, index) => ({ entry, index, indent: this.nestingDepth(entry, nodes, parents) }))
      .filter(({ entry }) => !this.hiddenByFold(entry, nodes, parents));

    const lines: string[] = [];
    const toolBlocks: ToolBlock[] = [];

    if (this.compactToolCalls) {
      this.appendCompactRows(visible, width, toolResults, lines, toolBlocks);
    } else {
      for (const { entry, index, indent } of visible) {
        const base = lines.length;
        const cached = this.messageCache.get(index) ?? this.cacheMessage(index, entry, width, toolResults, indent);
        lines.push(...cached.rows);
        for (const b of cached.blocks) {
          toolBlocks.push({ ...b, start: base + b.start, end: base + b.end });
        }
      }
    }
    this.toolBlocks = toolBlocks;
    this.nodeBlocks = toolBlocks.filter((block) => block.node);

    this.cachedHistoryLines = lines;

    return lines;
  }

  private buildStreamingLines(width: number): string[] {
    const lines: string[] = [];

    // Streaming thinking text — rendered before text, matching assistant message order
    if (this.streamingThinking.trim()) {
      if (this.thinkingVisible) {
        lines.push(...this.ensureThinkingMd().render(width));
      } else {
        lines.push(...this.renderHiddenThinkingLabel());
      }
    }

    if (this.streamingText.trim()) {
      lines.push(...this.ensureTextMd().render(width));
    }

    return lines;
  }

  /**
   * Render the "Thinking..." label shown when thinking blocks are hidden.
   * Matches pi's behavior: italic styling with thinkingText color.
   */
  private renderHiddenThinkingLabel(): string[] {
    // Compact mode drops hidden thinking entirely: no indicator, no spacer row.
    if (this.compactToolCalls) return [];
    const th = this.theme;
    const thinkingText = th.fg("thinkingText", "Thinking...");
    const label = th.italic ? th.italic(thinkingText) : thinkingText;
    return [label, ""];
  }
}
