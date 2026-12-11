/**
 * restart-last-agents.ts — Find and replay Agent tool calls from session history.
 *
 * Reads the current session's entry list, locates the most recent assistant
 * message containing Agent tool calls, and replays them via the coordinator.
 * Running agents are skipped.
 */

import type { ExtensionCommandContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import type { UICtx } from "../ui/agent-widget.ts";
import type { ToolCall } from "@earendil-works/pi-ai";
import { getCoordinator, getManager, getPiInstance, getStore, getWidget } from "../shell.ts";
import { isActiveRecord } from "../types.ts";
import { parseThinkingChoice, findModelInRegistry, firstPromptLine } from "../utils.ts";
import { resolveTypeOrDiscover, getAgentConfig } from "./agent-types.ts";
import { computeSpawnTarget, surfaceSpawnTargetWarnings } from "../spawn/spawn-target.ts";
import { resolveThinkingLevel } from "../models/thinking-resolution.ts";

/** Extracted parameters from a historical Agent tool call. */
export interface AgentCallParams {
  prompt: string;
  description?: string;
  agent?: string;
  worktree_path?: string;
  model?: string;
  thinking?: string;
  run_in_background?: boolean;
  max_turns?: number;
}

/** Result of a restart attempt. */
export interface RestartResult {
  restarted: string[];
  skipped: string[];
}

/**
 * Find Agent tool calls from the most recent assistant message in session entries.
 *
 * Returns the arguments of every `Agent` tool call found in the latest assistant
 * message that contains at least one. Returns an empty array if none exist.
 */
export function findLastAgentCallsFromEntries(entries: SessionEntry[]): AgentCallParams[] {
  // Walk backwards to find the most recent assistant message with Agent tool calls.
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type !== "message") continue;

    const msg = entry.message;
    if (msg.role !== "assistant") continue;
    if (!Array.isArray(msg.content)) continue;

    const agentCalls: AgentCallParams[] = [];
    for (const block of msg.content) {
      if (
        block &&
        typeof block === "object" &&
        (block as ToolCall).type === "toolCall" &&
        (block as ToolCall).name === "Agent"
      ) {
        agentCalls.push((block as ToolCall).arguments as unknown as AgentCallParams);
      }
    }

    if (agentCalls.length > 0) return agentCalls;
  }
  return [];
}

/** The description a replayed call is re-spawned and reported under: its own, else its prompt's
 * first line, capped to one row as the live Agent tool records it. */
function agentCallDescription(call: AgentCallParams): string {
  return call.description || firstPromptLine(call.prompt).slice(0, 80) || call.prompt.slice(0, 80);
}

/** User-facing label for a skipped call: "type: description (reason)". */
function skippedCallLabel(call: AgentCallParams, reason: string): string {
  return `${call.agent || "general-purpose"}: ${agentCallDescription(call)} (${reason})`;
}

/**
 * Resolve and spawn a single agent from historical parameters.
 *
 * Returns a status string for the caller to collect: "restarted: ..." or "skipped: ...".
 */
async function resolveAndSpawn(
  call: AgentCallParams,
  ctx: ExtensionCommandContext,
  running: Set<string>,
  coordinator: Awaited<ReturnType<typeof getCoordinator>>,
  pi: Awaited<ReturnType<typeof getPiInstance>>,
): Promise<{ restarted: string } | { skipped: string }> {
  const type = call.agent || "general-purpose";
  const description = agentCallDescription(call);
  const key = `${type}::${description}`;

  if (running.has(key)) {
    return { skipped: skippedCallLabel(call, "already running") };
  }

  // Same spawn-target computation as a live Agent tool call: path validation
  // plus the project-trust decision, one shared definition. A historical
  // target without a worktree_path is a trusted non-target (no validation,
  // no gate). Invalid targets skip with the self-correctable error; untrusted
  // ones still spawn with their project resources and agent types ignored.
  const target = await computeSpawnTarget(ctx, call.worktree_path);
  surfaceSpawnTargetWarnings(ctx.ui, target);
  if (!target.ok) {
    return { skipped: skippedCallLabel(call, target.error) };
  }

  // The target's .pi/agents/ types load only when trusted, and only when the
  // user has not disabled implicit extension loading — same gate as before,
  // now keyed off the validated path instead of the raw argument.
  const targetAgentsDir =
    target.projectTrusted && target.resolvedPath && getStore().agent.loadExtensionsImplicitly !== false
      ? `${target.resolvedPath}/.pi/agents`
      : undefined;
  const resolution = await resolveTypeOrDiscover(type, targetAgentsDir);
  if (resolution.kind === "not-found" || resolution.kind === "ambiguous") {
    return { skipped: skippedCallLabel(call, "unknown type") };
  }

  const resolvedType = resolution.key;
  const agentConfig = getAgentConfig(resolvedType);
  const maxTurns = call.max_turns ?? agentConfig?.maxTurns ?? getStore().agent.defaultMaxTurns;
  const parentModelId = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
  const effectiveModelStr = getStore().modelFor(resolvedType, parentModelId, agentConfig);
  const model = effectiveModelStr ? findModelInRegistry(effectiveModelStr, ctx.modelRegistry, ctx.model) : undefined;
  const modelKey = model ? `${model.provider}/${model.id}` : undefined;
  // Explicit > frontmatter only: per-model and defaultThinking are owned by
  // the spawn runner, whose chain keeps per-model above defaultThinking. A
  // `parent` value resolves against this session's own level, so a replay
  // follows the session replaying it rather than a frozen historical level.
  const thinkingLevel = resolveThinkingLevel({
    explicit: parseThinkingChoice(call.thinking),
    frontmatter: agentConfig?.thinkingLevel,
    parentLevel: ctx.thinkingLevel,
  });

  await coordinator!.spawn(pi!, ctx, {
    type: resolvedType,
    prompt: call.prompt,
    description,
    model,
    modelKey,
    maxTurns,
    thinkingLevel,
    graceTurns: getStore().agent.graceTurns,
    worktreePath: target.resolvedPath,
    worktreeLabel: target.worktreeLabel,
    projectTrusted: target.projectTrusted,
    invocation: { modelName: model?.id, thinkingLevel, maxTurns },
    runInBackground: true,
  });
  return { restarted: `${resolvedType}: ${description}` };
}

/**
 * Restart agents from the most recent Agent tool calls in session history.
 *
 * Skips agents whose type + description match a currently running agent.
 * Returns what was restarted and what was skipped.
 */
export async function handleRestartLastAgents(ctx: ExtensionCommandContext): Promise<RestartResult> {
  const entries = ctx.sessionManager.getEntries();
  const calls = findLastAgentCallsFromEntries(entries);

  if (calls.length === 0) {
    return { restarted: [], skipped: [] };
  }

  const manager = getManager();
  const coordinator = getCoordinator();
  const pi = getPiInstance();

  if (!manager || !coordinator || !pi) {
    return { restarted: [], skipped: [] };
  }

  // Agent-kind records only: a Workflow run is neither matched by a replayed Agent call nor
  // restartable as one.
  const running = new Set(
    manager
      .listAgents()
      .filter((a) => !a.workflow && isActiveRecord(a))
      .map((a) => `${a.display.type}::${a.display.description}`),
  );

  // Ensure widget is set up so spawned agents appear in the UI.
  const widget = getWidget();
  if (widget) {
    widget.setUICtx(ctx.ui as unknown as UICtx);
    widget.ensureTimer();
  }

  const restarted: string[] = [];
  const skipped: string[] = [];

  for (const call of calls) {
    try {
      const result = await resolveAndSpawn(call, ctx, running, coordinator, pi);
      if ("restarted" in result) restarted.push(result.restarted);
      else skipped.push(result.skipped);
    } catch (err) {
      skipped.push(skippedCallLabel(call, `spawn failed: ${String(err).slice(0, 80)}`));
    }
  }

  return { restarted, skipped };
}
