/**
 * stream-view.ts — One SSE connection's display state, and the lines it shows.
 *
 * One run's view survives its connections (ADR-0013): ephemeral progress carries over and replayed
 * journal ids are skipped, so a reconnect does not replace the run with a prefix. Text is tracked
 * per node, visit and turn: one channel of a turn is shown, never concatenated,
 * a full-turn frame closes the turn it arrives on, and a node the run came back to opens a visit of its
 * own rather than rewriting the one it left. `progressLines` spells the state as the run's stored and
 * published snapshot, `displayRows` as the flat rows its tool-result card paints, `detailRows` as the
 * rows its details view paints.
 */

import { plainText } from "../ui/sanitize.ts";
import type { Theme } from "../ui/types.ts";
import { field, parseRecord, record } from "./payload.ts";
import type { SseFrame } from "./sse.ts";

/** Status a node lifecycle frame reports. */
export type WorkflowNodeStatus = "dispatched" | "retry" | "completed" | "failed";

/** What a gated edge's record says: the condition the graph authored, and the verdict the engine reached
 * on that condition. What it decided about the gate node is a further step this record never states. */
export interface WorkflowEdgeCondition {
  /** The predicate as the graph authored it (`gate_passed`, `gate_failed`), whatever its name; null when
   * the frame names a gate but no predicate to attribute the verdict to. */
  predicate: string | null;
  /** The node whose recorded verdict the predicate reads. */
  gate: string;
  /** Whether the authored predicate matched, so the engine took this edge. */
  matched: boolean;
}

/** One graph transition: the edge the engine took, and the condition that decided it when the graph authored one. */
export interface WorkflowEdgeStep {
  from: string;
  to: string;
  condition: WorkflowEdgeCondition | null;
}

/**
 * Where one entry sits in a composed run's tree of calls. Both keys are absent for a flat run and for
 * anything the run placed outside a call: a frame that names no call is root traffic, and this view
 * never guesses a scope the run did not name.
 */
interface WorkflowItemPlacement {
  /** This entry's visit opens a call section, and this is its key. Carried by every entry of that
   * visit, and by no entry that opens nothing. */
  sectionId?: number;
  /** The key of the call section this entry's visit was made inside. */
  section?: number;
}

interface ToolActivity {
  type: "activity";
  activity: string;
  args?: Record<string, unknown>;
  /** Producer details carried with the call, such as a list of nested tool calls. */
  details?: unknown;
  /** The call's own outcome once its result frame arrived; absent while it is still running. */
  status?: "ok" | "failed";
  /** The provider's call id when the producer reports one, so repeated calls pair in order. */
  callId?: string;
}

/** What one connection has to show, in the order the caller should render it. */
export type WorkflowDisplayItem =
  | ({
      type: "node-status";
      node: string | null;
      status: WorkflowNodeStatus;
      /** The server's 1-based attempt for this visit, when the frame declared one. */
      attempt?: number;
      /** The visit this status belongs to, so a view can fold one occurrence of a node. */
      visit?: number;
      /** The server's own elapsed time for this visit, when its lifecycle frame reported one. */
      durationMs?: number;
      /** The last line of this visit's result, for the header of a folded node. */
      summary?: string;
    } & WorkflowItemPlacement)
  | (ToolActivity & { node: string | null } & WorkflowItemPlacement)
  | ({ type: "text"; node: string | null; text: string } & WorkflowItemPlacement)
  /** A metadata-only note the engine recorded, such as one VCC compaction. */
  | ({ type: "note"; node: string | null; text: string } & WorkflowItemPlacement)
  /** One edge the engine traversed: the graph's own step, so it belongs to no node. */
  | ({ type: "edge"; node: null } & WorkflowEdgeStep);

/** What a frame means to the loop: reset the lifecycle silence clock, go read GET, or both. */
export interface FrameEffect {
  lifecycle: boolean;
  reconcile: boolean;
  changed: boolean;
}

const LIFECYCLE = new Map<string, WorkflowNodeStatus>([
  ["node_dispatched", "dispatched"],
  ["node_retry", "retry"],
  ["node_complete", "completed"],
  ["node_failed", "failed"],
]);

/** Frames that mean "this connection has nothing more to say; read GET". */
const RECONCILE = new Set(["workflow_engine_finished", "workflow_failed", "reconnect"]);

/** Whether a frame only closes its connection, so a replay of it must still be honoured. */
export function isReconcileEvent(event: string | null): boolean {
  return event !== null && RECONCILE.has(event);
}

/** The frame the engine records for the one edge it traversed, named by neither end's lifecycle. */
const EDGE = "edge_evaluated";

/** The one named frame whose payload this view reads as text and tool activity. */
const PROGRESS = "node_progress";

/**
 * Every event name whose meaning this view knows. A Map/Set lookup matches no `Object.prototype`
 * member, so a name like `constructor` is an unknown event here and never a known one.
 */
const KNOWN_EVENTS = new Set([...LIFECYCLE.keys(), ...RECONCILE, EDGE, PROGRESS]);

type Channel = "raw" | "relay" | "delta";

/**
 * The text one turn of one node attempt delivered. The unnamed chunk, the marked relay chunk and
 * the coalesced delta batch carry the same text at different granularity, so exactly one channel is
 * shown and none of them is ever joined with another.
 */
class TurnText {
  /** The turn's full text, set by the frame that closes the turn; null while it is still arriving. */
  full: string | null = null;
  private readonly channels: Record<Channel, string> = { raw: "", relay: "", delta: "" };

  append(channel: Channel, text: string): void {
    this.channels[channel] += text;
  }

  get text(): string {
    if (this.full !== null) return this.full;
    return this.channels.raw || this.channels.relay || this.channels.delta;
  }
}

/** One thing a node produced in this visit, in the order it arrived: one model reply, or one tool call. */
type Produced = { type: "text"; text: string } | { type: "note"; text: string } | ToolActivity;

/** One visit to one node: its status and what it produced, one entry per frame that produced it. */
class NodeLines {
  status: WorkflowNodeStatus | undefined;
  attempt: number | undefined;
  durationMs: number | undefined;
  private readonly produced: Produced[] = [];
  private turn = new TurnText();

  /** What this visit has to show: what it sealed, in arrival order, then the turn still arriving. */
  items(): Produced[] {
    const open = this.turn.text;
    return open === "" ? [...this.produced] : [...this.produced, { type: "text", text: open }];
  }

  /** The last line this visit said something on, for the folded header of a run or a node. */
  summary(): string | undefined {
    const lines = this.items().flatMap((item) => (item.type === "text" ? item.text.split("\n") : []));
    const last = lines.reverse().find((line) => line.trim() !== "");
    return last === undefined ? undefined : last.trim().replace(/\s+/g, " ");
  }

  append(channel: Channel, text: string): boolean {
    if (text === "") return false;
    return this.contribute((turn) => turn.append(channel, text));
  }

  /**
   * A full-turn frame is the turn it delivers: its text replaces whatever that turn's chunks
   * contributed, and the frame after it opens the next turn whatever its text says.
   */
  fullTurn(text: string): boolean {
    return this.contribute((turn) => {
      turn.full = text;
    });
  }

  /** A metadata-only step is one note, and a boundary in the node's own traffic. */
  note(text: string): void {
    this.sealTurn();
    this.produced.push({ type: "note", text });
  }

  /** One `tool_call` frame is one entry: a node that calls a tool twice called it twice. */
  showCall(tool: string, args: Record<string, unknown> | null, callId?: string, details?: unknown): void {
    this.sealTurn();
    this.produced.push({
      type: "activity",
      activity: tool,
      ...(args === null ? {} : { args }),
      ...(details === undefined ? {} : { details }),
      ...(callId === undefined ? {} : { callId }),
    });
  }

  /** A `tool_update` frame refreshes the still-running call's details without settling it. */
  updateCall(tool: string, callId: string | undefined, details: unknown): boolean {
    const index = this.produced.findIndex(
      (item) =>
        item.type === "activity" &&
        item.activity === tool &&
        item.status === undefined &&
        (callId === undefined || item.callId === callId),
    );
    if (index === -1) return false;
    const call = this.produced[index] as ToolActivity;
    this.produced[index] = { ...call, details };
    return true;
  }

  /** A result frame settles the first still-running call of that tool, or the one its id names. */
  settleCall(tool: string, callId: string | undefined, failed: boolean, details?: unknown): boolean {
    const index = this.produced.findIndex(
      (item) =>
        item.type === "activity" &&
        item.activity === tool &&
        item.status === undefined &&
        (callId === undefined || item.callId === callId),
    );
    if (index === -1) return false;
    const call = this.produced[index] as ToolActivity;
    this.produced[index] = {
      ...call,
      status: failed ? "failed" : "ok",
      ...(details === undefined ? {} : { details }),
    };
    return true;
  }

  /**
   * The value a node's completion frame carries. A node whose own turns delivered text has delivered
   * this content once already, so the value is shown only when the node has shown none.
   */
  showResult(text: string): void {
    if (text === "" || this.produced.some((item) => item.type === "text") || this.turn.text !== "") return;
    this.fullTurn(text);
  }

  private contribute(update: (turn: TurnText) => void): boolean {
    // Moving a full turn into the sealed traffic doesn't change what's shown; only the open turn can change it.
    this.releaseTurn();
    const before = this.turn.text;
    update(this.turn);
    return before !== this.turn.text;
  }

  /** A tool call is a boundary in a node's own traffic: text that arrived before it is not this turn's prefix. */
  private sealTurn(): void {
    this.releaseTurn();
    const text = this.turn.text;
    if (text === "") return;
    this.turn = new TurnText();
    this.produced.push({ type: "text", text });
  }

  /** Move a turn a boundary frame closed out of the open slot, so the next frame starts a new one. */
  private releaseTurn(): void {
    if (this.turn.full === null) return;
    if (this.turn.full !== "") this.produced.push({ type: "text", text: this.turn.full });
    this.turn = new TurnText();
  }
}

/** One visit to one node: where its frames land, and where the visit sits among the run's calls. */
interface VisitSlot {
  node: string | null;
  lines: NodeLines;
  /** This visit's own key, handed out in the order the visits opened. */
  visit: number;
  /** The key of the call visit this one was made inside; null for a visit at root. */
  section: number | null;
}

/** One entry of a connection's display order: one visit to one node, or one transition the graph recorded. */
type Slot = VisitSlot | { event: WorkflowDisplayItem };

export class StreamView {
  private readonly order: Slot[] = [];
  /** The visit each node's frames route to now. A dispatch replaces it; nothing writes to a past one. */
  private readonly visits = new Map<string | null, VisitSlot>();
  /** The node the run named last at root: a flat run's nameless traffic belongs to it. */
  private source: string | null = null;
  /** Whether a frame naming a node named a call. Once one has, this view shows no traffic it cannot name. */
  private composed = false;
  /** The key the next opened visit gets. */
  private nextVisit = 0;

  apply(frame: SseFrame): FrameEffect {
    const { event, data } = frame;
    const effect: FrameEffect = { lifecycle: false, reconcile: false, changed: false };
    // A name this view does not know means something a newer producer decided, and this view cannot
    // guess what: it resets no silence window, asks for no read, and its payload names no node.
    if (event !== null && !KNOWN_EVENTS.has(event)) return effect;
    // A frame that only ends the connection carries the run's terminal payload. None of it is display
    // state, and the node it names is not the node this connection's unnamed text belongs to.
    if (event !== null && RECONCILE.has(event)) return { ...effect, reconcile: true };
    // Only a named frame carries a payload to read fields from: a raw frame's `data:` is text to
    // show, and a chunk that happens to look like JSON must not name a node.
    const payload = event === null ? null : parseRecord(data);
    // A graph transition names neither end's node as its own source, so it reaches the display order
    // before a node is resolved: it moves no unnamed text channel and produces no node's line.
    if (event === EDGE) {
      const edge = edgeOf(payload);
      if (edge === undefined) return effect;
      this.order.push({ event: { type: "edge", node: null, ...edge } });
      return { ...effect, changed: true };
    }
    const named = field(payload, "node_id");
    // A composed run names the call its frame was made inside, and the node's address says the same
    // thing, so a frame that names no scope explicitly is still read as root or as a call's own traffic.
    // Only a frame naming a node names a scope, which the producer derives from that address, so one
    // naming a scope and no node decides nothing here — including whether this run is composed.
    const scope = named === undefined ? "" : (field(payload, "scope") ?? enclosingScopeOf(named));
    if (scope !== "") this.composed = true;
    // Traffic naming no node is the raw chunk channel, which carries no address and no scope, and every
    // text-bearing scoped frame names its node: a composed run's nameless copy of a turn its nodes also
    // deliver by name is shown nowhere rather than claimed for a node or left to gather in one row.
    if (named === undefined && this.composed) return effect;
    if (named !== undefined) this.source = named;
    let slot = this.visitFor(named ?? this.source, scope);
    const lifecycle = event === null ? undefined : LIFECYCLE.get(event);
    effect.lifecycle = lifecycle !== undefined;

    if (lifecycle !== undefined) {
      // A dispatch or a retry means the run is at this node again, once the node has reported a state:
      // what the last visit streamed is not this one's prefix, and what it produced is its own section of
      // the run's history. Traffic that outran a node's first lifecycle frame is the out-of-order case,
      // not a visit, so that first frame reports its state on the section the traffic arrived in.
      if ((lifecycle === "dispatched" || lifecycle === "retry") && slot.lines.status !== undefined) {
        slot = this.beginVisit(slot.node, scope);
      }
      slot.lines.status = lifecycle;
      slot.lines.attempt = attemptOf(payload);
      slot.lines.durationMs = durationOf(payload) ?? slot.lines.durationMs;
      // The status change is the change; the completion value is taken for the entry it adds, if any.
      if (lifecycle === "completed") slot.lines.showResult(completedText(payload));
      effect.changed = true;
    } else if (event === null) {
      effect.changed = slot.lines.append("raw", data);
    } else if (event === PROGRESS) {
      effect.changed = applyProgress(slot.lines, payload);
    }
    return effect;
  }

  snapshot(): WorkflowDisplayItem[] {
    // A visit opens a call section once a visit has been made inside it, and only the entries of the
    // call's own visit carry its key. A flat run opens no section, so its entries carry no placement key.
    const opened = new Set<number>();
    for (const slot of this.order) {
      if (!("event" in slot) && slot.section !== null) opened.add(slot.section);
    }
    const items: WorkflowDisplayItem[] = [];
    for (const slot of this.order) {
      if ("event" in slot) {
        items.push(slot.event);
        continue;
      }
      const { node, lines } = slot;
      const summary = lines.summary();
      const place = {
        ...(slot.section === null ? {} : { section: slot.section }),
        ...(opened.has(slot.visit) ? { sectionId: slot.visit } : {}),
      };
      if (lines.status)
        items.push({
          type: "node-status",
          node,
          status: lines.status,
          visit: slot.visit,
          ...(lines.attempt === undefined ? {} : { attempt: lines.attempt }),
          ...(lines.durationMs === undefined ? {} : { durationMs: lines.durationMs }),
          ...(summary === undefined ? {} : { summary }),
          ...place,
        });
      for (const produced of lines.items()) items.push({ ...produced, node, ...place });
    }
    return items;
  }

  /** The visit a node's frames go to now: the one already open for it, or a first one. */
  private visitFor(node: string | null, scope: string): VisitSlot {
    return this.visits.get(node) ?? this.beginVisit(node, scope);
  }

  /**
   * A new visit to a node: its own section of the display order, where the frames that follow it land.
   * A visit made inside a call belongs to the visit that call is on now; a call no frame has named yet
   * opens no section, so this visit stays at root rather than under a header nothing dispatched.
   */
  private beginVisit(node: string | null, scope: string): VisitSlot {
    const call = scope === "" ? undefined : this.visits.get(scope);
    const slot: VisitSlot = {
      node,
      lines: new NodeLines(),
      visit: this.nextVisit++,
      section: call?.visit ?? null,
    };
    this.visits.set(node, slot);
    this.order.push(slot);
    return slot;
  }
}

/**
 * The call a node's address sits inside: everything before its last `.`. A newly authored node id holds
 * no `.`, so a bare address is a root node sitting inside no call.
 */
function enclosingScopeOf(address: string): string {
  const separator = address.lastIndexOf(".");
  return separator === -1 ? "" : address.slice(0, separator);
}

/**
 * The producer's steps that carry a whole turn's text: `assistant_turn` for a turn that went on to
 * call a tool, `llm_response` for one that did not. A `llm_response` marked `chunk: true` is one
 * chunk of the turn still arriving, not a boundary.
 */
const FULL_TURN_STEPS = new Set(["assistant_turn", "llm_response"]);

/**
 * The text a `node_complete` frame carries: `result.value.text`, the key path the captured journal and
 * live frames both write (`recorded/replay-completed.sse`, `recorded/live-stream.sse`). This is the
 * node's return value, and it is the only text the endpoint sends for a node that streams no progress
 * frame. A value of any other shape declares no text.
 */
function completedText(payload: Record<string, unknown> | null): string {
  return field(record(record(payload?.result)?.value), "text") ?? "";
}

/** The server's elapsed milliseconds, read only when the frame reports a usable non-negative number. */
function durationOf(payload: Record<string, unknown> | null): number | undefined {
  const value = payload?.duration_ms;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** The server's 1-based attempt, read only when it is a positive whole number it can own. */
function attemptOf(payload: Record<string, unknown> | null): number | undefined {
  const value = payload?.attempt;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/**
 * The transition an `edge_evaluated` frame records. The engine writes only the edge it took, never the
 * ones it passed over, so a frame names a traversal or declares nothing. A condition belongs to the
 * edge as the graph authored it, and a frame that names no gate node says nothing a reader can trace.
 */
function edgeOf(payload: Record<string, unknown> | null): WorkflowEdgeStep | undefined {
  const from = field(payload, "from_node");
  const to = field(payload, "to_node");
  if (from === undefined || to === undefined) return undefined;
  const condition = record(record(payload?.edge)?.condition);
  const gate = field(condition, "gate");
  const matched = payload?.condition_result;
  if (gate === undefined || typeof matched !== "boolean") return { from, to, condition: null };
  return { from, to, condition: { predicate: field(condition, "type") ?? null, gate, matched } };
}

function applyProgress(lines: NodeLines, payload: Record<string, unknown> | null): boolean {
  const step = field(payload, "step");
  const detail = record(payload?.detail);
  if (step === "compaction") {
    const note = compactionNote(detail);
    if (note === undefined) return false;
    lines.note(note);
    return true;
  }
  // Only a `tool_call` frame is a call: its `tool_result` names the same tool, and counts once.
  if (step === "tool_call") {
    const tool = field(detail, "tool");
    if (tool === undefined) return false;
    lines.showCall(tool, record(detail?.args), field(detail, "tool_call_id"), record(detail?.details) ?? undefined);
    return true;
  }
  if (step === "tool_update") {
    const tool = field(detail, "tool");
    const details = record(detail?.details);
    if (tool === undefined || details === null) return false;
    return lines.updateCall(tool, field(detail, "tool_call_id"), details);
  }
  if (step === "tool_result") {
    const tool = field(detail, "tool");
    if (tool === undefined) return false;
    return lines.settleCall(
      tool,
      field(detail, "tool_call_id"),
      failedResult(detail),
      record(detail?.details) ?? undefined,
    );
  }
  const text = field(detail, "text");
  if (step === "llm_delta") {
    const fragment = field(detail, "fragment");
    return field(detail, "kind") === "text" && fragment !== undefined ? lines.append("delta", fragment) : false;
  }
  if (step === "llm_response" && detail?.chunk === true) {
    return text === undefined ? false : lines.append("relay", text);
  }
  return text !== undefined && step !== undefined && FULL_TURN_STEPS.has(step) ? lines.fullTurn(text) : false;
}

/**
 * Whether a tool result reports failure: the endpoint's `status` on the detail, or, in journals written
 * before that field, an error word or the Elixir tuple's `_tag` inside the result.
 */
function failedResult(detail: Record<string, unknown> | null): boolean {
  if (detail?.status === "error") return true;
  const result = record(detail?.result);
  if (!result) return false;
  const status = field(result, "status");
  const error = result.error;
  return (
    status === "error" ||
    status === "failed" ||
    field(result, "type") === "error" ||
    field(result, "_tag") === "error" ||
    (typeof error === "string" && error.trim() !== "")
  );
}

/** A whole number the producer may name, read only from the numeric fields this note owns. */
function whole(value: unknown, positive = false): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && (positive ? value > 0 : value >= 0)
    ? value
    : undefined;
}

/** The note a compaction step earns: its counters, never the summary it produced. */
function compactionNote(detail: Record<string, unknown> | null): string | undefined {
  const compacted = whole(detail?.compacted, true);
  if (compacted === undefined) return undefined;
  const parts: string[] = [];
  const from = whole(detail?.from_seq);
  const bytes = whole(detail?.summary_bytes);
  const max = whole(detail?.max_tokens, true);
  const reason = field(detail, "reason");
  if (from !== undefined) parts.push(`from #${from}`);
  if (bytes !== undefined) parts.push(`${bytes} bytes`);
  if (max !== undefined) parts.push(`max ${max} tokens`);
  if (reason !== undefined) parts.push(reason);
  return `compacted ${compacted} messages${parts.length === 0 ? "" : ` (${parts.join(", ")})`}`;
}

/**
 * The mark and words of each node lifecycle state: a stored line spells the state out, while a header
 * leaves a dispatched or settled state to its mark and colour.
 */
const NODE_STATUS: Record<WorkflowNodeStatus, { mark: string; word: string; header: string }> = {
  dispatched: { mark: "", word: "dispatched", header: "" },
  retry: { mark: "", word: "retrying", header: "retrying" },
  completed: { mark: "\u2713", word: "completed", header: "" },
  failed: { mark: "\u2717", word: "failed", header: "failed" },
};

function headerTitle(node: string, status: WorkflowNodeStatus, attempt?: number): string {
  const { mark, header } = NODE_STATUS[status];
  return `${mark ? `${mark} ` : ""}${plainText(node)}${header ? ` ${header}` : ""}${attemptSuffix(attempt)}`;
}

/** The first visit needs no count; only a visit the run reached again says which retry it was. */
function attemptSuffix(attempt: number | undefined): string {
  return attempt === undefined || attempt <= 1 ? "" : ` (attempt ${attempt})`;
}

function lineFor(item: WorkflowDisplayItem): string {
  const node = item.node === null ? "" : `${item.node} `;
  if (item.type === "node-status") {
    const status = NODE_STATUS[item.status];
    return `${status.mark ? `${status.mark} ` : ""}${node}${status.word}${attemptSuffix(item.attempt)}`;
  }
  if (item.type === "edge") return `  ${edgeLine(item)}`;
  if (item.type === "activity") return `  ${node}tool ${item.activity}`;
  if (item.type === "note") return `  ${node}${item.text}`;
  return `  ${item.text}`;
}

/**
 * The edge as its reader sees it: the traversal, then the condition the graph authored on it and whether
 * that condition matched. The boolean is the predicate's own, never the gate node's verdict, so it is
 * spelled beside the predicate it belongs to and never as `gate = true`: on a `gate_failed` edge a `true`
 * means the gate node's verdict was false. A frame that names no predicate gets no verdict either.
 * No edge that was passed over is ever recorded, so this line never names a condition the run did not
 * take.
 */
function edgeLine(step: WorkflowEdgeStep): string {
  const { from, to, condition } = step;
  if (condition === null) return `${from} \u2192 ${to}`;
  const decided =
    condition.predicate === null
      ? `gate ${condition.gate}`
      : `${condition.predicate}(${condition.gate}) = ${condition.matched}`;
  return `${from} \u2192 ${to} (${decided})`;
}

/** The lines of one connection's display state as the run stores and publishes them (its record's
 * `progress` and the tool payload's), control sequences removed. The display surfaces are
 * `displayRows` (the call's card) and `detailRows` (its details view); this spelling is the fixed
 * wording their text must not change. */
export function progressLines(items: readonly WorkflowDisplayItem[]): string[] {
  return items.map((item) => plainText(lineFor(item))).filter((line) => line !== "");
}

/** The theme roles a run's rows are painted with. */
type RowRole = "accent" | "warning" | "dim" | "error" | "toolOutput";

/** One colour's stretch of a painted row. */
interface RowPart {
  text: string;
  role: RowRole;
}

/** The theme role each node state is painted with, as the widget paints an agent status. */
const NODE_STATE_COLOR: Record<WorkflowNodeStatus, RowRole> = {
  dispatched: "accent",
  retry: "warning",
  completed: "dim",
  failed: "error",
};

/**
 * One entry's parts, each painted in one role: a node's status row and its label carry that node's
 * state colour, and everything the node produced is ordinary tool output.
 */
function partsFor(item: WorkflowDisplayItem, state?: WorkflowNodeStatus): RowPart[] {
  const role = state === undefined ? "toolOutput" : NODE_STATE_COLOR[state];
  if (item.type === "node-status" || item.node === null) return [{ text: lineFor(item), role }];
  const label = item.type === "text" ? `  ${item.node}  ` : `  ${item.node} `;
  return [
    { text: label, role },
    { text: producedFor(item), role: "toolOutput" },
  ];
}

/**
 * What an entry produced, on its own: no node label and no indent. A flat row adds its label, and a
 * node's own row names the node above the lines it holds and insets every one of them.
 */
function producedFor(item: Exclude<WorkflowDisplayItem, { type: "node-status" }>): string {
  if (item.type === "edge") return edgeLine(item);
  return item.type === "activity" ? `tool ${item.activity}` : item.text;
}

/** The entry's row as a display surface spells it: the stored line, its text entry naming its node too. */
function displayLineFor(item: WorkflowDisplayItem): string {
  return partsFor(item)
    .map((part) => part.text)
    .join("");
}

/**
 * The rows one connection's display state is shown as, each naming its node and coloured by that
 * node's state. An entry whose node reported no state, and one naming no node at all, carry no state
 * colour. Colour is applied here, after the text was sanitised, so the stored text is unchanged.
 */
export function displayRows(items: readonly WorkflowDisplayItem[], theme: Theme): string[] {
  const rows: string[] = [];
  const states = new Map<string, WorkflowNodeStatus>();
  // A row carries the state of the visit it belongs to, so the walk carries the state each node last
  // reported: a node that ran twice is not coloured through its first visit by its second one's end.
  for (const item of items) {
    if (item.type === "node-status" && item.node !== null) states.set(item.node, item.status);
    const parts = partsFor(item, item.node === null ? undefined : states.get(item.node));
    rows.push(parts.map((part) => theme.fg(part.role, plainText(part.text))).join(""));
  }
  return rows;
}

/**
 * One row of a run's details view, in the order the run produced it. A reply and a call are the two
 * things a node's own row groups under it; every other row is a line that names its own node, because
 * nothing groups it: a transition the graph made, or traffic from a node that reported no state.
 */
interface WorkflowDetailNodeFields {
  state: WorkflowNodeStatus;
  title: string;
  /** The visit's own key, so a surface can fold one occurrence of a node. */
  id: string;
  /** The call whose section this visit was made inside, when there is one. */
  parentId?: string;
  durationMs?: number;
  summary?: string;
}

export type WorkflowDetailRow =
  | ({ kind: "node" } & WorkflowDetailNodeFields)
  | ({ kind: "call" } & WorkflowDetailNodeFields)
  /** The node whose body this row belongs to, so a folded header can hide it. */
  | ({ kind: "text"; text: string } & { nodeId?: string })
  | ({
      kind: "tool";
      /** The row's own key, so a surface can toggle its expansion. */
      id: string;
      tool: string;
      args?: Record<string, unknown>;
      details?: unknown;
      status?: "ok" | "failed";
    } & { nodeId?: string })
  | ({ kind: "note"; line: string } & { nodeId?: string })
  | ({ kind: "entry"; line: string } & { nodeId?: string });

/** How the surface that paints a run's rows shows its call sections. */
export interface WorkflowDetailOptions {
  /** Show the visits made inside each call. Defaults to shown, so a surface with no way to unfold a
   * section never hides what the run delivered. */
  expanded?: boolean;
}

/** The rows of one entry of the display order, and the sections nested among them. */
type Entry = WorkflowDetailRow | Section;

/** One call visit: its own header and answer, and everything the visits inside it produced. */
interface Section {
  /** The call's own state row, spelled as the header of its section. */
  header?: Extract<WorkflowDetailRow, { kind: "call" }>;
  /** The address the frames named for the call this section opens. */
  callNode?: string;
  /** What the call itself produced: the answer it came back with, which is no part of the child run. */
  readonly own: WorkflowDetailRow[];
  /** The rows of the visits made inside this call, in the order they arrived. */
  readonly inner: Entry[];
  /** The row list holding this section, so an edge aimed at it can be placed ahead of the header. */
  readonly among: Entry[];
}

const isSection = (entry: Entry): entry is Section => "inner" in entry;

/**
 * The rows a run's details view shows: one per visit to a node that reported a state, then the replies
 * and the calls of that visit under it, and a row of its own for every entry nothing groups. A reply and
 * a call keep their own kind, so the surface showing them can render a reply as the Markdown it was
 * written in and a call as the call row it is, grouped like any other call the reader watches. A visit
 * made inside a call is shown inside that call's section, gathered by the address the frames named
 * rather than by where the rows landed, because a composed run may deliver them interleaved; folding the
 * section leaves the call's own two rows and hides the visits inside it. Text is sanitised here, so the
 * surface painting these rows owns colour.
 */
export function detailRows(
  items: readonly WorkflowDisplayItem[],
  options: WorkflowDetailOptions = {},
): WorkflowDetailRow[] {
  const expanded = options.expanded ?? true;
  const headed = new Set<string>();
  const sections = new Map<number, Section>();
  const root: Entry[] = [];
  const edges: { row: WorkflowDetailRow; to: string }[] = [];

  /** The section a visit opens, placed among the rows of the section that encloses it. */
  const sectionFor = (key: number, among: Entry[]): Section => {
    const known = sections.get(key);
    if (known !== undefined) return known;
    const opened: Section = { own: [], inner: [], among };
    sections.set(key, opened);
    among.push(opened);
    return opened;
  };

  /** Where a visit's rows belong: inside its call's section, or at the root of the run. */
  const groupFor = (key: number | undefined): Entry[] => (key === undefined ? root : sectionFor(key, root).inner);

  items.forEach((item, index) => {
    const row = detailRowOf(item, headed, index);
    // A transition the graph made names no node, so it sits in no visit and in no call's section: it shows
    // among the rows it reached this connection between, as it always did.
    if (item.type === "edge") {
      root.push(row);
      edges.push({ row, to: item.to });
      return;
    }
    if (item.sectionId === undefined) {
      groupFor(item.section).push(row);
      return;
    }
    const section = sectionFor(item.sectionId, groupFor(item.section));
    // A call's own state row is the section's header, wherever its frame reached this connection; a call
    // that reported no state still shows what ran inside it and what it answered with, under no header.
    // A later status for the same visit updates its header; only another call's row belongs in the body.
    if (row.kind === "call" && (section.header === undefined || section.header.id === row.id)) {
      section.header = row;
      section.callNode = item.node ?? undefined;
    } else section.own.push(row);
  });

  // A transition can arrive after the call it leads to. Move it just ahead of that call's header,
  // at whatever level the section sits; a transition naming no call stays where it arrived.
  const firstFor = new Map<string, Section>();
  for (const section of sections.values()) {
    if (section.callNode !== undefined && !firstFor.has(section.callNode)) firstFor.set(section.callNode, section);
  }
  for (const edge of edges) {
    const section = firstFor.get(edge.to);
    if (section === undefined) continue;
    root.splice(root.indexOf(edge.row), 1);
    section.among.splice(section.among.indexOf(section), 0, edge.row);
  }

  const rows: WorkflowDetailRow[] = [];
  const emit = (entries: readonly Entry[], owner?: string): void => {
    let current = owner;
    for (const entry of entries) {
      if (!isSection(entry)) {
        if (entry.kind === "node" || entry.kind === "call") {
          rows.push(owner === undefined ? entry : { ...entry, parentId: owner });
          current = entry.id;
        } else {
          // A reply or a call is the node above it; a row nothing groups is nobody's body.
          const nodeId = entry.kind === "text" || entry.kind === "tool" || entry.kind === "note" ? current : undefined;
          rows.push(nodeId === undefined ? entry : { ...entry, nodeId });
        }
        continue;
      }
      // A folded section is pi's default, so its header is the only thing saying what is behind it.
      if (entry.header !== undefined) {
        const hidden = expanded ? 0 : rowCount(entry.inner);
        const note = hidden === 0 ? "" : ` (${hidden} hidden)`;
        rows.push({
          ...entry.header,
          ...(owner === undefined ? {} : { parentId: owner }),
          title: `${entry.header.title}${note}`,
        });
      }
      if (expanded) emit(entry.inner, entry.header?.id);
      emit(entry.own, entry.header?.id);
      current = owner;
    }
  };
  emit(root);
  return rows;
}

/** How many rows folding a section takes away: every row expanding it would have emitted. */
function rowCount(entries: readonly Entry[]): number {
  return entries.reduce(
    (total, entry) =>
      isSection(entry)
        ? total + (entry.header === undefined ? 0 : 1) + rowCount(entry.inner) + entry.own.length
        : total + 1,
    0,
  );
}

/**
 * One entry as the details view spells it. A visit that opens a call section spells its own state row as
 * that section's header: the reader is looking at a call, and the name and state mark say so.
 */
function detailRowOf(item: WorkflowDisplayItem, headed: Set<string>, index: number): WorkflowDetailRow {
  if (item.type === "node-status") {
    if (item.node !== null) headed.add(item.node);
    const id = `visit-${item.visit ?? index}`;
    const fold = {
      id,
      ...(item.durationMs === undefined ? {} : { durationMs: item.durationMs }),
      ...(item.summary === undefined ? {} : { summary: plainText(item.summary) }),
    };
    if (item.sectionId !== undefined && item.node !== null) {
      return {
        kind: "call",
        state: item.status,
        title: headerTitle(item.node, item.status, item.attempt),
        ...fold,
      };
    }
    return {
      kind: "node",
      state: item.status,
      title: item.node === null ? plainText(displayLineFor(item)) : headerTitle(item.node, item.status, item.attempt),
      ...fold,
    };
  }
  const grouped = item.node !== null && headed.has(item.node);
  if (grouped && item.type === "text") return { kind: "text", text: plainText(item.text) };
  if (grouped && item.type === "activity")
    return {
      kind: "tool",
      id: `tool-${index}`,
      tool: plainText(item.activity),
      args: item.args,
      ...(item.details === undefined ? {} : { details: item.details }),
      ...(item.status === undefined ? {} : { status: item.status }),
    };
  if (grouped && item.type === "note") return { kind: "note", line: plainText(displayLineFor(item)) };
  return { kind: "entry", line: plainText(displayLineFor(item)) };
}
