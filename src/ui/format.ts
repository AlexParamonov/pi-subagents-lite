/**
 * format.ts — Consolidated display formatting helpers.
 *
 * Single source of truth for all display-formatting functions used across
 * the UI layer. Previously scattered across agent-widget.ts, output-file.ts,
 * and agent-types.ts by historical accident.
 *
 * Display formatting helpers with minimal runtime dependencies (config store, agent registry).
 *
 * Color-gated functions use applyAgentColor to check the showAgentColors toggle
 * via getStore() and disable agent-specific coloring globally.
 */

import { getAgentConfig } from "../agents/agent-types.ts";
import { agentColorAnsi } from "../agent-color.ts";
import { getStore } from "../shell.ts";
import type { SubagentType } from "../agents/types.ts";
import type { AgentRecord, AgentStatus, WorkflowRunInfo } from "../types.ts";
import { isActiveRecord, SHORT_ID_LENGTH } from "../types.ts";
import type { Theme } from "./types.ts";
import { plainText } from "./sanitize.ts";
import { firstPromptLine } from "../utils.ts";
import { formatTokens, formatCost, getSessionContextPercent } from "../agents/usage.ts";
import type { ModelThinkingPlacement } from "../config/types.ts";

// ---- Agent color toggle ----

/** Wrap text with an agent's ANSI color when showAgentColors is ON and a color is available.
 * @param text the text to wrap
 * @param ansiColor raw ANSI foreground code from agentColorAnsi()
 * @param fallback called when colors are off or no agent color is configured
 */
export function applyAgentColor(text: string, ansiColor: string, fallback: () => string): string {
  if (!getStore().agent.showAgentColors) return fallback();
  return ansiColor ? `${ansiColor}${text}\u001b[39m` : fallback();
}

// ---- Status icons ----

/** The theme color a status is marked with. */
export type StatusColor = "accent" | "success" | "warning" | "error" | "dim";

/** Single source of truth for per-agent status icons, shared by the tool call lines,
 * the subagent status widget, and the conversation viewer. */
const STATUS_ICON: Record<AgentStatus, { icon: string; color: StatusColor }> = {
  queued: { icon: "◆", color: "accent" },
  running: { icon: "◈", color: "accent" },
  completed: { icon: "✓", color: "success" },
  turn_limited: { icon: "✓", color: "warning" },
  error: { icon: "✗", color: "error" },
  aborted: { icon: "✗", color: "error" },
  stopped: { icon: "■", color: "dim" },
};

/** The color a status is marked with, or undefined for a status this table does not know. */
export function statusColor(status: string | undefined): StatusColor | undefined {
  return STATUS_ICON[status as AgentStatus]?.color;
}

/** Colored icon for an agent status, or a plain ▸ when no status is known yet.
 * When agentType has a configured color, the icon is tinted with that color
 * instead of the theme's status color. */
export function statusIcon(status: string | undefined, theme: Theme, agentType?: string): string {
  const entry = STATUS_ICON[status as AgentStatus];
  if (!entry) return "▸";
  return applyAgentColor(entry.icon, agentColorAnsi(agentType), () => theme.fg(entry.color, entry.icon));
}

// ---- Internal helpers (used by buildStatsParts) ----

/**
 * Token count with optional context-fill % and compaction-count annotations.
 * Thresholds for percent: <70% dim, 70–85% warning, ≥85% error.
 * Compaction count rendered as `↻ N` in dim.
 *
 *   "↑12k↓8k"                    — no annotations
 *   "↑12k↓8k 45%"                — percent only
 *   "↑12k↓8k ↻ 2"                 — compactions only (e.g. right after compact)
 *   "↑12k↓8k 45% ↻ 2"             — both
 */
export function formatSessionTokens(
  inputTokens: number,
  outputTokens: number,
  percent: number | null,
  theme: Theme,
  compactions = 0,
): string {
  const tokenParts: string[] = [];
  if (inputTokens > 0) tokenParts.push(`↑${formatTokens(inputTokens, true)}`);
  if (outputTokens > 0) tokenParts.push(`↓${formatTokens(outputTokens, true)}`);
  const tokenStr = tokenParts.join("");
  const annot: string[] = [];
  if (percent !== null) {
    const color = percent >= 85 ? "error" : percent >= 70 ? "warning" : "dim";
    annot.push(theme.fg(color, `${Math.round(percent)}%`));
  }
  if (compactions > 0) {
    annot.push(theme.fg("dim", `↻ ${compactions}`));
  }
  if (annot.length === 0) return tokenStr;
  const annotationStr = annot.join(" ");
  return tokenStr ? `${tokenStr} ${annotationStr}` : annotationStr;
}

/** Format turn count with optional max limit. Shows max when >= 80% of limit. */
function formatTurns(turnCount: number, maxTurns: number | null | undefined, theme: Theme): string {
  if (maxTurns == null) return `${turnCount}⟳ `;
  const ratio = turnCount / maxTurns;
  const text = ratio >= 0.8 ? `${turnCount}≤${maxTurns}⟳ ` : `${turnCount}⟳ `;
  if (ratio >= 1) return theme.fg("error", text);
  if (ratio >= 0.8) return theme.fg("warning", text);
  return text;
}

// ---- Exported formatting functions ----

/** Format milliseconds as a compact human-readable duration: "1h 1m 1s", "5m 37s", "10s", "<1s". */
export function formatMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 1000) return "<1s";

  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  const parts: string[] = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (seconds > 0 || parts.length === 0) parts.push(`${seconds}s`);

  return parts.join(" ");
}

/** Omit durations below 100ms. */
export function formatToolDuration(ms: number): string | undefined {
  if (ms < 100) return undefined;

  const elapsedMs = Math.round(ms);
  const seconds = elapsedMs / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;

  const totalSeconds = Math.floor(seconds);
  const minutes = Math.floor(totalSeconds / 60);
  const remainder = totalSeconds % 60;
  if (minutes < 60) return `${minutes}m ${remainder}s`;

  return `${Math.floor(minutes / 60)}h ${minutes % 60}m ${remainder}s`;
}

/** Visibility flags for stats parts. All default to true. */
export interface StatsVisibility {
  showTools?: boolean;
  showTurns?: boolean;
  showInput?: boolean;
  showOutput?: boolean;
  showContext?: boolean;
  showCost?: boolean;
  showTime?: boolean;
  showModel?: boolean;
  showThinking?: boolean;
}

/**
 * The stats `buildStatsParts` reads, built once for every surface that shows a record's usage. A
 * settled record shows the percent captured at completion, never a live re-read; an active one reads
 * its session. A caller with its own sample (the running card) passes it.
 */
export function recordStatsArgs(a: AgentRecord, contextPercent: number | null = settledOrLivePercent(a)) {
  return {
    toolUses: a.stats.toolUses,
    turnCount: a.stats.turnCount,
    maxTurns: a.stats.maxTurns,
    input: a.stats.lifetimeUsage.input,
    output: a.stats.lifetimeUsage.output,
    contextPercent,
    compactions: a.stats.compactionCount,
    cost: a.stats.lifetimeUsage.cost,
    durationMs: (a.lifecycle.completedAt ?? Date.now()) - a.lifecycle.startedAt,
  };
}

/** The completion sample is an end state; once settled, later session readings cannot change it. */
function settledOrLivePercent(a: AgentRecord): number | null {
  if (!isActiveRecord(a) || !a.execution.session) return a.stats.contextPercent ?? null;
  return getSessionContextPercent(a.execution.session);
}

/**
 * Build common stats parts: toolUses · turns · input↓ output with context % · cost · time.
 * Shared by the widget, viewer, and renderer for consistent stats display.
 */
export function buildStatsParts(
  args: {
    toolUses: number;
    turnCount?: number;
    maxTurns?: number;
    input: number;
    output: number;
    contextPercent: number | null;
    compactions: number;
    cost?: number;
    durationMs?: number;
  },
  theme: Theme,
  visible?: StatsVisibility,
): string[] {
  const parts: string[] = [];
  if (visible?.showTools !== false && args.toolUses > 0) parts.push(`${args.toolUses}⚒ `);
  if (visible?.showTurns !== false && args.turnCount != null)
    parts.push(formatTurns(args.turnCount, args.maxTurns, theme));
  const inputTokens = visible?.showInput !== false ? args.input : 0;
  const outputTokens = visible?.showOutput !== false ? args.output : 0;
  const contextPercent = visible?.showContext !== false ? args.contextPercent : null;
  const compactions = visible?.showContext !== false ? args.compactions : 0;
  if (inputTokens > 0 || outputTokens > 0 || contextPercent !== null || compactions > 0) {
    parts.push(formatSessionTokens(inputTokens, outputTokens, contextPercent, theme, compactions));
  }
  if (visible?.showCost !== false && args.cost != null && args.cost > 0) parts.push(formatCost(args.cost));
  if (visible?.showTime !== false && args.durationMs != null) parts.push(formatMs(args.durationMs));
  return parts;
}

/** Get display name for any agent type (built-in or custom). */
export function getDisplayName(type: SubagentType, fallback = "Agent"): string {
  const config = getAgentConfig(type);
  return config?.displayName ?? config?.name ?? fallback;
}

/** What a Workflow run is called: its workflow's name, and the fact that it is a run of one. */
export function workflowDisplayName(workflow: WorkflowRunInfo): string {
  return `${workflow.name} workflow`;
}

/** The node a run is inside now, named by its own name: a node inside a Workflow call is addressed by
 * its callers (`build.simplify`), and the row shows only the node it names. */
export function workflowCurrentNode(workflow: WorkflowRunInfo): string | undefined {
  let current: string | undefined;
  for (const item of workflow.items ?? []) {
    if (item.type !== "node-status" || item.node === null || item.node === "") continue;
    if (item.status === "dispatched" || item.status === "retry") current = item.node;
    else if (current === item.node) current = undefined;
  }
  return current?.slice(current.lastIndexOf(".") + 1);
}

/**
 * The name a record's row calls it. A Workflow run names its workflow and says what it is: no agent
 * config stands behind it, so the agent naming would call every run "Agent". Every other record
 * keeps the name the surface already used for it, passed in as `name`.
 */
export function recordDisplayName(record: AgentRecord, name: string): string {
  return record.workflow ? workflowDisplayName(record.workflow) : name;
}

/** A record's one-line description: the task it was handed, then the endpoint a Workflow run went to.
 * The Workflow tool hands a run no description, so its task is the first meaningful line of its prompt;
 * its `display.description` is that endpoint, never a description of its task. */
export function recordDescription(record: AgentRecord): string {
  if (!record.workflow) return plainText(record.display.description);
  const task = plainText(firstPromptLine(record.workflow.prompt).trim());
  return [task, plainText(record.display.description)].filter(Boolean).join("  ");
}

/** The row one record paints for itself: its id, what it is, and its lifecycle status. Nothing else
 * may stand where the status is, because a live run's state is the record's, not a surface's guess. */
function recordRow(record: AgentRecord): string {
  const shortId = record.id.slice(0, SHORT_ID_LENGTH);
  return `${shortId} (${recordDisplayName(record, record.display.type)}) ${record.lifecycle.status}`;
}

/** The record's row with its live note riding it, in the one shape every surface joins them in. A
 * surface that budgets one physical row asks for `oneLine`; one with no row budget prints the note
 * exactly as its writer left it. `extras` is text that follows the status, before the note. */
export function notedRow(
  record: AgentRecord,
  { oneLine = false, extras = "" }: { oneLine?: boolean; extras?: string } = {},
): string {
  const row = `${recordRow(record)}${extras}`;
  const note = record.workflow?.note;
  if (!note) return row;
  return `${row} ${oneLine ? oneRowText(note) : note}`;
}

/** Every non-empty line of `text`, folded onto one. */
function oneRowText(text: string): string {
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .join(" ");
}

/** Colored bullet prefix for agent names in pickers/menus.
 * Returns "• " with agent color when showAgentColors is ON and agent has a configured color,
 * or empty string when colors are off or agent has no color. */
export function agentBulletPrefix(agentType: string | undefined): string {
  const bullet = applyAgentColor("•", agentColorAnsi(agentType), () => "");
  return bullet ? `${bullet} ` : "";
}

/** Wrap text with agent color when showAgentColors is ON and agent has a configured color.
 * Returns plain text when colors are off, agent has no color, or agentType is undefined. */
export function agentColoredText(text: string, agentType: string | undefined): string {
  return applyAgentColor(text, agentColorAnsi(agentType), () => text);
}

/** Tool name to human-readable action for activity descriptions. */
const TOOL_DISPLAY: Record<string, string> = {
  read: "reading",
  bash: "running command",
  edit: "editing",
  write: "writing",
  grep: "searching",
  rg: "searching",
  find: "searching",
};

/** Most programs listed for a running bash call; the rest collapse into "+N". */
const MAX_LISTED_PROGRAMS = 4;

/**
 * "sleep ×10, make, tsc +2" — one process per entry in, distinct names out (in first-seen order)
 * with a ×count when more than one runs; the first MAX_LISTED_PROGRAMS names, then how many more names.
 */
export function formatPrograms(programs: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const name of programs) counts.set(name, (counts.get(name) ?? 0) + 1);
  const entries = [...counts].map(([name, count]) => (count > 1 ? `${name} ×${count}` : name));
  const shown = entries.slice(0, MAX_LISTED_PROGRAMS).join(", ");
  const hidden = entries.length - MAX_LISTED_PROGRAMS;
  return hidden > 0 ? `${shown} +${hidden}` : shown;
}

/** What the widget knows about the `bash` calls behind a "running command" activity part. */
export interface BashActivity {
  /** Programs the call has started; absent when unknown, empty when nothing is spawned yet. */
  programs?: readonly string[];
  /** Age of the oldest running call (ms); hidden below a second so it doesn't flicker in. */
  elapsedMs?: number;
}

export function describeActivity(activeTools: Map<string, string>, responseText?: string, bash?: BashActivity): string {
  if (activeTools.size > 0) {
    // Grouped by the translated label, so tools sharing one label ("searching") still count together.
    // Each group remembers whether a `bash` call contributed to it, which is what decides where the
    // sampled programs and the elapsed time go: a label alone cannot tell bash from another tool.
    const groups = new Map<string, { count: number; bash: boolean }>();
    for (const toolName of activeTools.values()) {
      const action = TOOL_DISPLAY[toolName] ?? toolName;
      const group = groups.get(action) ?? { count: 0, bash: false };
      group.count += 1;
      group.bash = group.bash || toolName === "bash";
      groups.set(action, group);
    }

    // Elapsed time of the oldest running bash call; hidden below a second so it doesn't flicker in.
    const elapsed = bash?.elapsedMs !== undefined && bash.elapsedMs >= 1000 ? ` (${formatMs(bash.elapsedMs)})` : "";
    const programs = bash?.programs;
    const parts: string[] = [];
    for (const [action, group] of groups) {
      if (group.bash) {
        parts.push(
          // The programs already say what is running; a count adds nothing.
          programs && programs.length > 0
            ? `running: ${formatPrograms(programs)}${elapsed}`
            : group.count > 1
              ? `running ${group.count} commands${elapsed}`
              : `${action}${elapsed}`,
        );
      } else if (group.count > 1) {
        parts.push(`${action} ${group.count} ${action === "searching" ? "patterns" : "files"}`);
      } else {
        parts.push(action);
      }
    }
    return parts.join(", ") + "\u2026";
  }

  // No tools active — show first line of response text if available
  if (responseText && responseText.trim().length > 0) {
    const firstLine = responseText.trim().split("\n")[0] ?? "";
    return firstLine;
  }

  return "thinking\u2026";
}

/** Apply foreground styling while restoring it after nested ANSI resets. */
export function fgPreservingNestedStyles(theme: Theme, color: string, text: string): string {
  const styledEmpty = theme.fg(color, "");
  const styleStart = styledEmpty.replace(/\u001b\[(?:0|39)m/g, "");
  return theme.fg(
    color,
    text.replace(/\u001b\[(?:0|39)m/g, (reset) => `${reset}${styleStart}`),
  );
}

/** Build the visible model/thinking parts (no parentheses) for widget display.
 *
 * Returns `[modelName, thinkingLevel]` (empty entries dropped), or `[]`
 * when neither is visible or data is undefined. */
export function buildModelThinkingParts(
  modelName: string | undefined,
  thinkingLevel: string | undefined,
  visible?: StatsVisibility,
): string[] {
  const showModel = visible?.showModel !== false;
  const showThinking = visible?.showThinking !== false;
  const model = showModel ? modelName?.trim() : undefined;
  const thinking = showThinking ? thinkingLevel?.trim() : undefined;
  return [model, thinking].filter((p): p is string => p !== undefined && p.length > 0);
}

/** Build a parenthesized model/thinking tag for widget display.
 *
 * Returns `(modelName • thinkingLevel)`, one of them, or empty string
 * when neither is visible or data is undefined. Never returns `()`. */
export function buildModelThinkingTag(
  modelName: string | undefined,
  thinkingLevel: string | undefined,
  visible?: StatsVisibility,
): string {
  const parts = buildModelThinkingParts(modelName, thinkingLevel, visible);
  return parts.length > 0 ? `(${parts.join(" • ")})` : "";
}

/** Pick the model label based on display style, trimming whitespace. Returns undefined for empty. */
export function resolveModelLabel(
  style: "id" | "name",
  labelName: string | undefined,
  labelId: string | undefined,
): string | undefined {
  const label = style === "name" ? labelName : labelId;
  return label?.trim() || undefined;
}

/** Resolve model label from an AgentRecord, preferring session model over invocation fallback. */
export function resolveAgentModelLabel(a: AgentRecord, style: "id" | "name"): string | undefined {
  const model = a.execution.session?.model;
  if (model) return resolveModelLabel(style, model.name, model.id);
  return a.display.invocation?.modelName?.trim() || undefined;
}

export function resolveAgentModelThinking(a: AgentRecord, style: "id" | "name"): { model?: string; thinking?: string } {
  const model = resolveAgentModelLabel(a, style);
  const thinking = a.execution.session?.thinkingLevel ?? a.display.invocation?.thinkingLevel;
  return { model, thinking };
}

/** Where a record lives, as the card's metadata line shows it: worktree, then output file. */
export function buildLocationParts(a: AgentRecord): string[] {
  const parts: string[] = [];
  if (a.display.worktreeLabel) parts.push(`@${a.display.worktreeLabel}`);
  if (a.display.outputFile) parts.push(`tail -f ${a.display.outputFile}`);
  return parts;
}

/** Build metadata line parts for an agent record.
 * Model/thinking is included (bare format, no parentheses) only when
 * modelThinkingPlacement is "metadata". With "header" placement it stays
 * in the widget header line.
 */
export function buildMetadataLineParts(
  a: AgentRecord,
  modelDisplayStyle: "id" | "name",
  statsVisibility?: StatsVisibility,
  modelThinkingPlacement: ModelThinkingPlacement = "header",
): string[] {
  const leading: string[] = [];
  if (modelThinkingPlacement === "metadata") {
    const { model, thinking } = resolveAgentModelThinking(a, modelDisplayStyle);
    const parts = buildModelThinkingParts(model, thinking, statsVisibility);
    if (parts.length > 0) leading.push(parts.join(" • "));
  }
  return [...leading, ...buildLocationParts(a)];
}
