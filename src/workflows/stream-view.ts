/**
 * stream-view.ts — One SSE connection's display state, and the lines it shows.
 *
 * Each connection rebuilds this from the frames that connection delivers (ADR-0013: the server
 * replays its whole log per connection and this client never resumes by id), so nothing carries
 * over. Text is tracked per node, visit and turn: one channel of a turn is shown, never concatenated,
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

/** What one connection has to show, in the order the caller should render it. */
export type WorkflowDisplayItem =
  | { type: "node-status"; node: string | null; status: WorkflowNodeStatus }
  | { type: "activity"; node: string | null; activity: string }
  | { type: "text"; node: string | null; text: string }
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
type Produced = { type: "text"; text: string } | { type: "activity"; activity: string };

/** One visit to one node: its status and what it produced, one entry per frame that produced it. */
class NodeLines {
  status: WorkflowNodeStatus | undefined;
  private readonly produced: Produced[] = [];
  private turn = new TurnText();

  /** What this visit has to show: what it sealed, in arrival order, then the turn still arriving. */
  items(): Produced[] {
    const open = this.turn.text;
    return open === "" ? [...this.produced] : [...this.produced, { type: "text", text: open }];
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

  /** One `tool_call` frame is one entry: a node that calls a tool twice called it twice. */
  showCall(tool: string): void {
    this.sealTurn();
    this.produced.push({ type: "activity", activity: tool });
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

/** One entry of a connection's display order: one visit to one node, or one transition the graph recorded. */
type Slot = { node: string | null; lines: NodeLines } | { event: WorkflowDisplayItem };

export class StreamView {
  private readonly order: Slot[] = [];
  /** The visit each node's frames route to now. A dispatch replaces it; nothing writes to a past one. */
  private readonly visits = new Map<string | null, NodeLines>();
  /** The unnamed text channel names no node: it belongs to the node this connection last saw. */
  private source: string | null = null;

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
    if (named !== undefined) this.source = named;
    const node = named ?? this.source;
    let lines = this.visitFor(node);
    const lifecycle = event === null ? undefined : LIFECYCLE.get(event);
    effect.lifecycle = lifecycle !== undefined;

    if (lifecycle !== undefined) {
      // A dispatch or a retry means the run is at this node again, once the node has reported a state:
      // what the last visit streamed is not this one's prefix, and what it produced is its own section of
      // the run's history. Traffic that outran a node's first lifecycle frame is the out-of-order case,
      // not a visit, so that first frame reports its state on the section the traffic arrived in.
      if ((lifecycle === "dispatched" || lifecycle === "retry") && lines.status !== undefined) {
        lines = this.beginVisit(node);
      }
      lines.status = lifecycle;
      // The status change is the change; the completion value is taken for the entry it adds, if any.
      if (lifecycle === "completed") lines.showResult(completedText(payload));
      effect.changed = true;
    } else if (event === null) {
      effect.changed = lines.append("raw", data);
    } else if (event === PROGRESS) {
      effect.changed = applyProgress(lines, payload);
    }
    return effect;
  }

  snapshot(): WorkflowDisplayItem[] {
    const items: WorkflowDisplayItem[] = [];
    for (const slot of this.order) {
      if ("event" in slot) {
        items.push(slot.event);
        continue;
      }
      const { node, lines } = slot;
      if (lines.status) items.push({ type: "node-status", node, status: lines.status });
      for (const produced of lines.items()) {
        items.push(
          produced.type === "text"
            ? { type: "text", node, text: produced.text }
            : { type: "activity", node, activity: produced.activity },
        );
      }
    }
    return items;
  }

  /** The visit a node's frames go to now: the one already open for it, or a first one. */
  private visitFor(node: string | null): NodeLines {
    return this.visits.get(node) ?? this.beginVisit(node);
  }

  /** A new visit to a node: its own section of the display order, where the frames that follow it land. */
  private beginVisit(node: string | null): NodeLines {
    const lines = new NodeLines();
    this.visits.set(node, lines);
    this.order.push({ node, lines });
    return lines;
  }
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
  // Only a `tool_call` frame is a call: its `tool_result` names the same tool, and counts once.
  if (step === "tool_call") {
    const tool = field(detail, "tool");
    if (tool === undefined) return false;
    lines.showCall(tool);
    return true;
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

/** The mark and word each node lifecycle state is shown with. */
const NODE_STATUS: Record<WorkflowNodeStatus, { mark: string; word: string }> = {
  dispatched: { mark: "\u25b6", word: "dispatched" },
  retry: { mark: "\u25b6", word: "retrying" },
  completed: { mark: "\u2713", word: "completed" },
  failed: { mark: "\u2717", word: "failed" },
};

function lineFor(item: WorkflowDisplayItem): string {
  const node = item.node === null ? "" : `${item.node} `;
  if (item.type === "node-status") {
    const status = NODE_STATUS[item.status];
    return `${status.mark} ${node}${status.word}`;
  }
  if (item.type === "edge") return `  ${edgeLine(item)}`;
  return item.type === "activity" ? `  ${node}tool ${item.activity}` : `  ${item.text}`;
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
export type WorkflowDetailRow =
  | { kind: "node"; state: WorkflowNodeStatus; title: string }
  | { kind: "text"; text: string }
  | { kind: "tool"; tool: string }
  | { kind: "entry"; line: string };

/**
 * The rows a run's details view shows: one per visit to a node that reported a state, then the replies
 * and the calls of that visit under it, and a row of its own for every entry nothing groups. A reply and
 * a call keep their own kind, so the surface showing them can render a reply as the Markdown it was
 * written in and a call as the call row it is, grouped like any other call the reader watches. Text is
 * sanitised here, so the surface painting these rows owns colour.
 */
export function detailRows(items: readonly WorkflowDisplayItem[]): WorkflowDetailRow[] {
  const rows: WorkflowDetailRow[] = [];
  const headed = new Set<string>();
  for (const item of items) {
    if (item.type === "node-status") {
      if (item.node !== null) headed.add(item.node);
      rows.push({ kind: "node", state: item.status, title: plainText(displayLineFor(item)) });
      continue;
    }
    const grouped = item.node !== null && headed.has(item.node);
    if (grouped && item.type === "text") rows.push({ kind: "text", text: plainText(item.text) });
    else if (grouped && item.type === "activity") rows.push({ kind: "tool", tool: plainText(item.activity) });
    else rows.push({ kind: "entry", line: plainText(displayLineFor(item)) });
  }
  return rows;
}
