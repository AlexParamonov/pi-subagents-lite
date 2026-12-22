/**
 * renderer.ts — Rendering helpers for the Agent tool and subagent messages.
 *
 * Extracted from index.ts to separate display concerns from extension wiring.
 */

import { Box, Container, Markdown, Spacer, Text, TruncatedText, type Component } from "@earendil-works/pi-tui";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import type { TextContent, ImageContent } from "@earendil-works/pi-ai";
import type { SubagentMessageDetails } from "../agents/parent-message.ts";
import { agentMessageHeader } from "../agents/message-provenance.ts";
import type { Theme, ToolBg } from "./types.ts";
import {
  buildStatsParts,
  formatMs,
  getDisplayName,
  buildModelThinkingTag,
  resolveModelLabel,
  statusColor,
  statusIcon,
} from "./format.ts";
import { plainText } from "./sanitize.ts";
import { makeMarkdownTheme } from "./markdown-theme.ts";
import { getManager } from "../shell.ts";

// --- Stats rendering helpers ---

/** Format agent display name with optional model/thinking level: "Agent (mimo-v2.5-pro · high)" or "Agent". */
export function agentNameLabel(
  d: Record<string, unknown>,
  theme: Theme,
  modelDisplayStyle: "id" | "name" = "id",
): string {
  const typeName = (d.displayName as string) || getDisplayName((d.type as string) || "");
  const tag = modelTag(d, theme, modelDisplayStyle);
  return tag ? `${theme.bold(typeName)} ${theme.fg("dim", tag)}` : theme.bold(typeName);
}

function modelTag(d: Record<string, unknown>, theme: Theme, modelDisplayStyle: "id" | "name" = "id"): string {
  const modelLabel = resolveModelLabel(
    modelDisplayStyle,
    d.modelName as string | undefined,
    d.modelId as string | undefined,
  );
  const thinkingLevel = d.thinkingLevel as string | undefined;
  return buildModelThinkingTag(modelLabel, thinkingLevel);
}

export function buildStatsLine(d: Record<string, unknown>, theme: Theme, showCost: boolean): string {
  const parts = buildStatsParts(
    {
      toolUses: (d.toolUses as number) ?? 0,
      turnCount: d.turnCount as number | undefined,
      maxTurns: d.maxTurns as number | undefined,
      input: (d.input as number) ?? 0,
      output: (d.output as number) ?? 0,
      contextPercent: d.contextPercent as number | null,
      compactions: (d.compactions as number) ?? 0,
      cost: showCost ? (d.cost as number | undefined) : undefined,
    },
    theme,
  );
  parts.push(formatMs(d.durationMs as number));
  return parts.join("·");
}

// --- Agent invalidation map ---

/** Per-session map: agentId → invalidate callback. Wired in registration.ts, triggered by onComplete in events.ts. */
const agentInvalidations = new Map<string, () => void>();

/** Register a row's invalidate function for an agent. Called when rendering a background agent row. */
export function registerAgentInvalidation(agentId: string, invalidate: () => void): void {
  agentInvalidations.set(agentId, invalidate);
}

/** Trigger re-render of a completed/errored agent's tool row. Called by onComplete callback. */
export function invalidateAgentRow(agentId: string): void {
  agentInvalidations.get(agentId)?.();
}

/** Clear all invalidation registrations. Called on session_shutdown. */
export function cleanupInvalidations(): void {
  agentInvalidations.clear();
}

// --- Agent tool renderers ---

/** Final-answer body shared by the Agent and Workflow tool cards and the settlement card. Text is
 * untrusted, so controls are stripped before Markdown; `role` paints a failed card's reason where the
 * host has no error colour. */
export function renderFinalResultBody(text: string, theme: Theme, role?: "error"): Component {
  return new Markdown(
    plainText(text),
    2,
    0,
    makeMarkdownTheme(theme),
    role ? { color: (t) => theme.fg(role, t) } : undefined,
  );
}

/** The collapsed reply-preview row, rendered from the field the producer wrote. Undefined for a message
 * stored before the field existed, and for an agent that said nothing. */
function replyRow(d: Record<string, unknown>, theme: Theme): TruncatedText | undefined {
  const preview = d.replyPreview;
  if (typeof preview !== "string" || !preview) return undefined;
  return new TruncatedText(`  ${theme.fg("toolOutput", preview)}`, 0, 0);
}

/** Render the Agent tool call line (e.g., "▸ Agent (model)"). */
export function renderAgentToolCall(
  args: Record<string, unknown>,
  theme: Theme,
  context?: { state?: Record<string, unknown>; toolCallId?: string },
): Text {
  const type = (args.agent as string) || undefined;
  const label = getDisplayName(type ?? "") || "Agent";
  const state = context?.state;
  const isBackground = args.run_in_background === true || state?.isBackground === true;

  // Once a result identifies the record, look it up by id. Before then, the call id can link it.
  const agentId = state?.agentId as string | undefined;
  let record = agentId ? getManager()?.getRecord(agentId) : undefined;
  const toolCallId = context?.toolCallId;
  if (!agentId && toolCallId) {
    record = getManager()
      ?.listAgents()
      .find((r) => r.display.toolCallId === toolCallId);
    if (record && state) {
      state.agentId = record.id;
      if (isBackground) state.isBackground = true;
    }
  }

  const status = record?.lifecycle.status ?? (isBackground ? "queued" : undefined);
  const icon = statusIcon(status, theme, type);
  const modelOverride = args._modelOverride as string | undefined;
  const model = modelOverride ? ` (${modelOverride})` : "";
  return new Text(`${icon} ${theme.fg("accent", theme.bold(label))}${model}`, 0, 0);
}

export function renderAgentToolResult(
  result: { content: Array<{ type: string; text?: string }>; details?: Record<string, unknown>; isError?: boolean },
  options: { expanded?: boolean },
  theme: Theme,
  showCost: boolean,
  modelDisplayStyle: "id" | "name" = "id",
  context?: { state?: Record<string, unknown>; executionStarted?: boolean; args?: Record<string, unknown> },
): Component {
  const { expanded } = options;
  const text = result.content[0]?.type === "text" ? (result.content[0].text ?? "") : "";
  const d = result.details;
  const desc = (d?.description as string) || "";

  // Foreground agents (stats present) — show model + stats + description (icon + name in call line)
  if (d && d.turnCount != null) {
    const statsLine = buildStatsLine(d, theme, showCost);
    const tag = modelTag(d, theme, modelDisplayStyle);
    const modelPart = tag ? `${theme.fg("dim", tag)}·` : "";
    const rows = new Container();
    rows.addChild(new Text(`  ${modelPart}${statsLine}\n  ${theme.fg("text", desc)}`, 0, 0));
    if (expanded && text) rows.addChild(renderFinalResultBody(text, theme));
    if (!expanded) {
      const reply = replyRow(d, theme);
      if (reply) rows.addChild(reply);
    }
    return rows;
  }

  // Pi turns a thrown call into an error result without agent details.
  if (result.isError) return new Text(`${theme.fg("error", "✗")} ${plainText(text)}`, 0, 0);

  // Background agents — description (icon + status are in the call line, rendered by the call renderer);
  // expanded, also the model, the agent id and the prompt the agent was launched with.
  const lines = desc ? [`  ${theme.fg("text", desc)}`] : [];
  if (expanded && d) {
    const model = [
      resolveModelLabel(modelDisplayStyle, d.modelName as string | undefined, d.modelId as string | undefined),
      d.thinkingLevel as string | undefined,
    ]
      .filter(Boolean)
      .join(" • ");
    if (model) lines.push(`  ${theme.fg("dim", `model: ${model}`)}`);
    if (typeof d.agentId === "string") lines.push(`  ${theme.fg("dim", `agent id: ${d.agentId}`)}`);
    const prompt = context?.args?.prompt;
    if (typeof prompt === "string" && prompt.trim()) {
      lines.push("", ...prompt.split("\n").map((l) => `  ${l}`));
    }
  }
  return new Text(lines.join("\n"), 0, 0);
}

/**
 * Result row for the agent tools that report one status line (StopAgent, MessageAgent):
 * pi's result text with the success/error mark. The mark comes from pi's render context,
 * not the result, because a thrown error reaches here as a failed call.
 */
export function renderStatusLine(
  result: { content: Array<{ type: string; text?: string }> },
  _options: { expanded?: boolean },
  theme: Theme,
  context?: { isError?: boolean },
): Text {
  const text = result.content[0]?.type === "text" ? (result.content[0].text ?? "") : "";
  const icon = context?.isError ? theme.fg("error", "✗") : theme.fg("success", "✓");
  return new Text(`${icon} ${text}`, 0, 0);
}

/** Render parent-directed input using the originating agent's task heading. */
export function renderSubagentMessage(
  message: { content?: string | (TextContent | ImageContent)[]; details?: SubagentMessageDetails },
  theme: Theme,
  modelDisplayStyle: "id" | "name" = "id",
  showCost = false,
): Container {
  const text =
    typeof message.content === "string"
      ? message.content
      : (message.content ?? [])
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n");
  const sender = message.details?.sender;
  const header = sender ? `${agentMessageHeader(`Subagent "${sender}"`)}\n\n` : "";
  const legacyHeader = sender ? `[Subagent "${sender}" message]\n\n` : "";
  const type = message.details?.type ?? "";
  const description = message.details?.description ?? sender ?? "";
  const name = getDisplayName(type, type || "Agent");
  const label = `Message from ${name || "Agent"}`;

  const title = `${statusIcon("running", theme, type)} ${theme.fg("accent", theme.bold(label))}`;
  const tag = modelTag(
    {
      modelName: message.details?.modelName,
      modelId: message.details?.modelId,
      thinkingLevel: message.details?.thinkingLevel,
    },
    theme,
    modelDisplayStyle,
  );
  const body =
    header && text.startsWith(header)
      ? text.slice(header.length)
      : legacyHeader && text.startsWith(legacyHeader)
        ? text.slice(legacyHeader.length)
        : text;
  const stats = message.details?.turnCount != null ? buildStatsLine(message.details, theme, showCost) : "";
  const metadata = [tag && theme.fg("dim", tag), stats].filter(Boolean).join("·");
  const heading = [title, metadata && `  ${metadata}`, description && `  ${theme.fg("text", description)}`]
    .filter(Boolean)
    .join("\n");

  const container = new Container();
  container.addChild(new Text(heading, 0, 0));
  container.addChild(new Spacer(1));
  container.addChild(
    new Markdown(body, 0, 0, getMarkdownTheme(), {
      color: (text) => theme.fg("customMessageText", text),
    }),
  );
  return container;
}

// --- Message renderer — subagent-result ---

/** The card's dim path rows in order, omitting whatever the details don't carry. */
function pathRows(d: Record<string, unknown> | undefined, theme: Theme): string {
  const outputFile = d?.outputFile;
  const worktreePath = d?.worktreePath;
  const rows: string[] = [];
  if (typeof outputFile === "string" && outputFile) rows.push(`  ${theme.fg("dim", `tail -f ${outputFile}`)}`);
  if (typeof worktreePath === "string" && worktreePath) rows.push(`  ${theme.fg("dim", `worktree: ${worktreePath}`)}`);
  return rows.join("\n");
}

/** A Workflow card is already settled. Its fill distinguishes failure, not stopped from completed. */
function workflowCardBackground(status: string | undefined): ToolBg {
  return statusColor(status) === "error" ? "toolErrorBg" : "toolSuccessBg";
}

/** Render a subagent-result message injected after background agent completion. */
export function renderSubagentResult(
  message: { content?: string; details?: Record<string, unknown> },
  options: { expanded?: boolean },
  theme: Theme,
  showCost: boolean,
  modelDisplayStyle: "id" | "name" = "id",
  hide = false,
): Container {
  const { expanded } = options;
  if (hide) return new Container();

  const d = message.details;
  const text = (message.content as string)?.trim() || "";
  const isWorkflow = d?.kind === "workflow";
  const title = isWorkflow
    ? theme.fg("toolTitle", theme.bold("Workflow Result"))
    : theme.fg("customMessageLabel", "Subagent Result");

  const inner = new Container();
  inner.addChild(new Text(title, 0, 0));
  inner.addChild(new Spacer(1));

  // One card for every settlement message. The stats row is the only part a message may not carry:
  // a remote run has no usage accounting, so its details ask for none and its card says nothing about
  // turns, tokens or cost rather than inventing zeros.
  const statsLine = d && d.turnCount != null ? buildStatsLine(d, theme, showCost) : "";
  const status = (d?.status as string | undefined) ?? "completed";
  const icon = statusIcon(status, theme, (d?.type as string) || undefined);
  const namePart = d ? agentNameLabel(d, theme, modelDisplayStyle) : "";
  const description = typeof d?.description === "string" ? d.description : "";
  const head = [
    `${icon}${namePart ? ` ${namePart}` : ""}${statsLine ? `·${statsLine}` : ""}`,
    description === "" ? "" : `  ${theme.fg("text", description)}`,
  ];
  inner.addChild(new Text(head.filter((row) => row !== "").join("\n"), 0, 0));

  if (!expanded) {
    const reply = replyRow(d ?? {}, theme);
    if (reply) inner.addChild(reply);
  }

  const pathLines = pathRows(d, theme);
  if (pathLines) {
    inner.addChild(new Text(pathLines, 0, 0));
  }

  if (expanded && text) {
    inner.addChild(new Spacer(1));
    inner.addChild(renderFinalResultBody(text, theme));
  }

  const background = isWorkflow ? workflowCardBackground(status) : "customMessageBg";
  const box = new Box(1, 1, (t) => theme.bg(background, t));
  box.addChild(inner);

  const outer = new Container();
  outer.addChild(new Spacer(1));
  outer.addChild(box);
  outer.addChild(new Spacer(1));
  return outer;
}
