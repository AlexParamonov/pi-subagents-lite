/**
 * record-details.ts — The one "open this record's details" entry point every surface calls.
 *
 * Both surfaces reach the same viewer, shown the same way: a wide overlay over whatever opened it. A
 * session's own transcript, or a Workflow run's replies and calls as the conversation they are, with a
 * marker row for each visit to a node, each call's own visits gathered under the call, and a row for each
 * transition its graph made. A run cannot be steered, but an active one can be stopped with the same
 * shortcut as an agent; it never gets a session, so no session-keyed capability switches on for it.
 */

import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { getManager, getStore } from "../shell.ts";
import { isActiveRecord, SHORT_ID_LENGTH, type AgentRecord } from "../types.ts";
import { detailRows, type WorkflowDetailRow, type WorkflowNodeStatus } from "../workflows/stream-view.ts";
import {
  ConversationViewer,
  type ConversationViewerOptions,
  type TranscriptEntry,
  type TranscriptNodeState,
  type TranscriptRow,
  type TranscriptSource,
} from "./conversation-viewer.ts";
import { viewerExpandFlag, viewerPresentation, viewerToolDisplay } from "./tool-display.ts";
import { DETAILS_OVERLAY_COLUMNS } from "./overlay.ts";
import type { Theme } from "./types.ts";

/** Show this record's details over the surface that opened them, and answer when the reader closes them. */
export async function openRecordDetails(ui: ExtensionUIContext, record: AgentRecord): Promise<void> {
  const session = record.execution.session;
  if (record.workflow || (!session && !!record.error)) {
    // A run has no session; neither does a record that failed before one was created. Both are shown
    // from the record's own rows; a run's calls fold locally, while pi's flag folds tool output.
    const expand = viewerExpandFlag({ ui });
    const manager = getManager();
    const wiring: ConversationViewerOptions = record.workflow
      ? {
          // A run's calls are always a run: its reader gets the compact group, while pi's global flag
          // still decides whether that group is summarized or shown as individual calls.
          compactToolCalls: true,
          toolDisplay: expand,
          ...(isActiveRecord(record) && manager ? { onStop: () => manager.abort(record.id, "user") } : {}),
        }
      : {};
    return showTranscript(ui, record, (theme) => recordTranscript(record, theme), wiring);
  }
  if (!session) {
    throw new Error(`agent ${record.id.slice(0, SHORT_ID_LENGTH)} has nothing to show`);
  }
  return showTranscript(ui, record, () => session, sessionWiring(ui, record));
}

/** Hand the viewer this record's transcript source, with the presentation both surfaces share. */
function showTranscript(
  ui: ExtensionUIContext,
  record: AgentRecord,
  makeSource: (theme: Theme) => TranscriptSource,
  wiring: ConversationViewerOptions,
): Promise<void> {
  const store = getStore();
  return ui.custom(
    (tui, theme, keybindings, done) => {
      const viewer = new ConversationViewer(tui, makeSource(theme), record, theme, done, {
        keybindings,
        ...viewerPresentation(store),
        ...wiring,
      });
      viewer.setModelDisplayStyle(store.agent.modelDisplayStyle);
      return viewer;
    },
    { overlay: true, overlayOptions: { width: DETAILS_OVERLAY_COLUMNS } },
  );
}

/** The record's own agent is this session's to steer and to stop; the workflow wiring does the run's stop. */
function sessionWiring(ui: ExtensionUIContext, record: AgentRecord): ConversationViewerOptions {
  const manager = getManager();
  return {
    onStop: () => manager?.abort(record.id, "user"),
    onSteer: (message: string) => manager?.steer(record.id, message),
    toolDisplay: viewerToolDisplay({ ui }, manager, record.id),
  };
}

/**
 * The record's own rows as a transcript: one row per visit to a node, its entries folded under it, and
 * its failure reason last. A new snapshot replaces the rows whole, so a reconnect replaces what is shown
 * rather than appending to it; the run's publish path is what says a snapshot arrived, and what the
 * record holds now is what is rebuilt then. Call sections stay present so the viewer can fold and open
 * them locally, independently of pi's flag for compacting tool output.
 */
function recordTranscript(record: AgentRecord, theme: Theme): TranscriptSource {
  let rows = rowsOf(record, theme);
  return {
    get messages() {
      return rows;
    },
    // A record left by a session that ended has no run left to watch it.
    subscribe: (listener) =>
      record.execution.watchSnapshot?.(() => {
        rows = rowsOf(record, theme);
        listener();
      }) ?? (() => {}),
  };
}

/** How a node's own row is coloured: the state it reports, in the three the viewer paints. */
const NODE_STATE: Record<WorkflowNodeStatus, TranscriptNodeState> = {
  dispatched: "running",
  retry: "running",
  completed: "done",
  failed: "failed",
};

/** What the record has to show: the prompt the run was launched with as its first user message, the
 * run's rows as the conversation they are, and its failure reason last. */
function rowsOf(record: AgentRecord, theme: Theme): TranscriptEntry[] {
  const entries = detailRows(record.workflow?.items ?? []).map((row) => entryOf(row, theme));
  const prompt = record.workflow?.prompt;
  // The run has no session, so the frozen prompt is its first user message, painted as a session's is.
  // A blank one is no message: an entry that paints nothing would still silence the waiting line.
  const rows: TranscriptEntry[] = [];
  if (prompt?.trim()) rows.push({ role: "user", content: prompt, timestamp: 0 });
  rows.push(...withBreathingRoom(entries, rows.length > 0));
  // A node table stops at the last dispatch, so the reason a run settled badly has no other row here.
  if (record.error) {
    for (const line of record.error.split("\n").filter((one) => one !== "")) {
      rows.push({ role: "row", text: theme.fg("error", line) });
    }
  }
  if (rows.length > 0 || isActiveRecord(record)) return rows;
  // A settled run is waiting for nothing, so its empty view says so in the record's own words.
  return [{ role: "row", text: theme.fg("dim", "(this run delivered no entries)") }];
}

/**
 * A node or tool row that cannot fold gets a blank row on each side; two of them share the one between.
 * A call header already paints its own full-width bar, and the prompt already ends in a blank row, so
 * neither gets another. The blanks carry their row's owner, so folding a call hides them with its body.
 */
function withBreathingRoom(entries: readonly TranscriptEntry[], hasPrompt: boolean): TranscriptEntry[] {
  const rows: TranscriptEntry[] = [];
  for (const [index, entry] of entries.entries()) {
    if (!needsRoom(entry)) {
      rows.push(entry);
      continue;
    }
    const owner = entryOwner(entry);
    const afterTool = index > 0 && isToolRow(entries[index - 1]!);
    const leading = !(hasPrompt && index === 0) && !isBlank(rows.at(-1)) && !afterTool;
    if (leading) rows.push(blankRow(owner));
    rows.push(entry);
    // The viewer already ends every call block in a blank row; a node header does not.
    if (!isToolRow(entry)) rows.push(blankRow(owner));
  }
  return rows;
}

function isToolRow(entry: TranscriptEntry): boolean {
  return (
    entry.role === "turn" && Array.isArray(entry.content) && entry.content.some((part) => part.type === "toolCall")
  );
}

function needsRoom(entry: TranscriptEntry): boolean {
  return entry.role === "node" ? entry.foldable !== true : isToolRow(entry);
}

function entryOwner(entry: TranscriptEntry): string | undefined {
  if (entry.role === "node") return entry.parentId;
  if (entry.role === "row" || entry.role === "turn") return entry.nodeId;
  return undefined;
}

function isBlank(entry: TranscriptEntry | undefined): boolean {
  return entry?.role === "row" && entry.text === "";
}

function blankRow(nodeId?: string): TranscriptRow {
  return { role: "row", text: "", nodeId };
}

/**
 * One row as the viewer shows its kind: the node as the marker of the state it reported, the call whose
 * section follows it as the same marker of the same state, and its reply and its call as the turn that
 * delivered them. A tool call carries the name and any arguments the run reported, so the viewer can
 * render it with the same conversation settings as a session call.
 */
function entryOf(row: WorkflowDetailRow, theme: Theme): TranscriptEntry {
  switch (row.kind) {
    case "node":
      return {
        role: "node",
        id: row.id,
        ...(row.parentId === undefined ? {} : { parentId: row.parentId }),
        title: row.title,
        state: NODE_STATE[row.state],
        ...(row.durationMs === undefined ? {} : { durationMs: row.durationMs }),
        ...(row.summary === undefined ? {} : { summary: row.summary }),
      };
    case "call":
      return {
        role: "node",
        id: row.id,
        ...(row.parentId === undefined ? {} : { parentId: row.parentId }),
        title: row.title,
        state: NODE_STATE[row.state],
        foldable: true,
        ...(row.durationMs === undefined ? {} : { durationMs: row.durationMs }),
        ...(row.summary === undefined ? {} : { summary: row.summary }),
      };
    case "text":
      return {
        role: "turn",
        ...(row.nodeId === undefined ? {} : { nodeId: row.nodeId }),
        content: [{ type: "text", text: row.text }],
      };
    case "tool":
      return {
        role: "turn",
        ...(row.nodeId === undefined ? {} : { nodeId: row.nodeId }),
        content: [{ type: "toolCall", name: row.tool, arguments: row.args }],
      };
    default:
      return {
        role: "row",
        ...(row.nodeId === undefined ? {} : { nodeId: row.nodeId }),
        text: theme.fg("toolOutput", row.line),
      };
  }
}
