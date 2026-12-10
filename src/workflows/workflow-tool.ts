/**
 * workflow-tool.ts — The `Workflow` tool: schema, execution entry, call rendering.
 *
 * The schema lists the current Workflow listing in the `workflow` parameter, so the main agent
 * selects a workflow without a briefing message (US-5). Re-register after a rescan that changed the
 * listing; registration rebuilds the system prompt, so an unchanged listing re-registers nothing.
 */

import { Type } from "typebox";
import type {
  AgentToolResult,
  AgentToolUpdateCallback,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Text, type Component } from "@earendil-works/pi-tui";
import { getCoordinator, getManager, getPiInstance, getStore } from "../shell.ts";
import { formatResultContent } from "../record-result.ts";
import { notedRow, statusIcon } from "../ui/format.ts";
import { plainText } from "../ui/sanitize.ts";
import type { Theme } from "../ui/types.ts";
import { registerAgentInvalidation, renderFinalResultBody } from "../ui/renderer.ts";
import { resolveWorkflowEndpoint } from "./endpoints.ts";
import { createWorkflowClient } from "./workflow-client.ts";
import { runWorkflow } from "./workflow-run.ts";
import { getWorkflowListing, resolveWorkflow } from "./workflow-registry.ts";
import { formatSelectorDescription, WORKFLOW_SELECTOR_HEADER } from "../selector-descriptions.ts";
import { workflowWarningSink } from "./workflow-notices.ts";
import { resolveWorkflowTarget } from "./workflow-target.ts";

/** The call line shows the parameters other than `workflow`, in schema order, as supplied. */
const SUPPLIED_PARAMETERS = ["prompt", "repo_path", "branch", "run_in_background"] as const;

export function registerWorkflowTool(pi: ExtensionAPI): void {
  // One guard for every caller: load-time registration, session_start, and the rescan re-register below.
  // OFF means the tool never enters pi's registry, and only a pi start can change that - pi has no way to
  // unregister a tool, so this setting is honest only as a restart-required flip.
  if (!getStore().workflows.enabled) return;
  const listing = getWorkflowListing();
  const description =
    listing.length === 0
      ? undefined
      : formatSelectorDescription(listing, WORKFLOW_SELECTOR_HEADER, getStore().agent.exposeDescriptions);
  const workflow = description === undefined ? Type.String() : Type.String({ description });

  pi.registerTool({
    name: "Workflow",
    label: "Workflow",
    description:
      "Run a Workflow file from the local workflow library on its configured Workflow endpoint and wait " +
      "for the result. A workflow that requires a workspace needs a branch; repo_path defaults to cwd. " +
      "Omit both only for workflows that need no workspace.",
    parameters: Type.Object(
      {
        workflow,
        prompt: Type.String({ description: "The task to hand the workflow." }),
        repo_path: Type.Optional(
          Type.String({ description: "Repository to run in; supply branch with it. Omit both for no workspace." }),
        ),
        branch: Type.Optional(
          Type.String({
            description:
              "Branch to check out in repo_path, or in cwd when repo_path is omitted; required for a workflow that declares requires_workspace.",
          }),
        ),
        run_in_background: Type.Optional(
          Type.Boolean({
            description:
              "Return the run's id immediately instead of waiting for the answer. " +
              "The result arrives as a notification when the run settles.",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    execute: executeWorkflowTool,
    renderCall: renderWorkflowCall,
    renderResult: renderWorkflowResult,
  });
}

export async function executeWorkflowTool(
  toolCallId: string,
  params: Record<string, unknown>,
  signal: AbortSignal | undefined,
  onUpdate: AgentToolUpdateCallback<Record<string, unknown>> | undefined,
  ctx: ExtensionContext,
): Promise<AgentToolResult<Record<string, unknown>>> {
  const name = typeof params.workflow === "string" ? params.workflow.trim() : "";
  const resolution = await resolveWorkflow(name, workflowWarningSink(ctx));
  if (resolution.listingChanged) registerWorkflowTool(getPiInstance());
  if (resolution.kind === "not-found") throw new Error(unknownWorkflowMessage(name, resolution.available));
  if (resolution.kind === "cycle") throw new Error(cycleMessage(resolution.path));

  const workflows = getStore().workflows;
  const endpoint = resolveWorkflowEndpoint(workflows, resolution.definition.endpoint);
  if (!endpoint.ok) throw new Error(endpoint.error);

  const targetResult =
    resolution.definition.requires_workspace === true
      ? resolveWorkflowTarget(ctx.cwd, params.repo_path, params.branch)
      : undefined;
  if (targetResult && !targetResult.ok) throw new Error(targetResult.error);

  const manager = getManager();
  if (!manager) throw new Error("Agent manager is unavailable");
  const coordinator = getCoordinator();
  if (!coordinator) throw new Error("Spawn coordinator is unavailable");

  return runWorkflow(
    {
      name,
      endpoint: endpoint.endpoint,
      definition: resolution.definition,
      definitions: resolution.dependencies,
      prompt: typeof params.prompt === "string" ? params.prompt : "",
      workspace: targetResult?.ok ? targetResult.target : undefined,
      toolCallId,
      runInBackground: params.run_in_background === true,
      signal,
      onUpdate,
      ctx,
    },
    {
      manager,
      client: createWorkflowClient(endpoint.endpoint, { endpointNames: Object.keys(workflows.endpoints) }),
      nudges: coordinator,
    },
  );
}

/**
 * The call's result view: collapsed, a background run is its task alone, with status on the call
 * icon as on an Agent card; expanded, it adds the run's status and launch receipt. A settled run
 * starts as a status row and answer preview, and shows the whole answer as Markdown when Pi asks for
 * expanded output. The record decides that status for as long as it lives, so a repaint after the
 * call returned still shows what the run turned out to be.
 */
export function renderWorkflowResult(
  result: { content: Array<{ type: string; text?: string }>; details?: Record<string, unknown> },
  options: { expanded?: boolean },
  theme: Theme,
  context: { isError?: boolean; invalidate?: () => void },
): Component {
  const details = result.details ?? {};
  const agentId = typeof details.agentId === "string" ? details.agentId : undefined;
  if (agentId && context?.invalidate) registerAgentInvalidation(agentId, context.invalidate);
  const record = agentId ? getManager()?.getRecord(agentId) : undefined;
  const content = result.content.find((part) => part.type === "text")?.text ?? "";

  if (!record) {
    const text = plainText(content);
    const mark = context?.isError ? theme.fg("error", "\u2717") : "";
    return new Text(mark === "" ? text : `${mark} ${text}`, 0, 0);
  }
  if (record.lifecycle.status !== "running") {
    const answer = formatResultContent(record);
    if (options?.expanded === true) return renderFinalResultBody(answer, theme);
    // Pi shows tool results collapsed until Ctrl+O. A settled run keeps its status row and one
    // answer line then, the same preview shape the Agent result uses.
    const preview = answer.split("\n").find((line) => line.trim() !== "");
    const rows = [notedRow(record, { oneLine: true }), ...(preview ? [preview.trim()] : [])];
    return new Text(rows.map((row) => `  ${theme.fg("toolOutput", plainText(row))}`).join("\n"), 0, 0);
  }

  const background = record.display.invocation?.runInBackground === true;
  const expanded = options?.expanded === true;
  // A background launch collapses to the task alone: the call icon carries its status, as on an Agent card.
  const rows = background && !expanded ? [] : [notedRow(record, { oneLine: true })];
  if (background) {
    const task = firstLine(record.workflow?.description) ?? firstLine(record.workflow?.prompt);
    if (task) rows.push(task);
  }
  if (background && expanded) rows.push(content);
  return new Text(rows.map((row) => `  ${theme.fg("toolOutput", plainText(row))}`).join("\n"), 0, 0);
}

/** The first non-empty line of a possibly long task text, trimmed for a one-line card row. */
function firstLine(text: string | undefined): string | undefined {
  return text
    ?.split("\n")
    .find((line) => line.trim() !== "")
    ?.trim();
}

/** The call line: the run's status icon, the workflow name, then the parameters the agent supplied. */
export function renderWorkflowCall(
  args: Record<string, unknown>,
  theme: Theme,
  context?: { state?: Record<string, unknown>; toolCallId?: string; expanded?: boolean },
): Text {
  const state = context?.state;
  const agentId = state?.agentId;
  let record = typeof agentId === "string" ? getManager()?.getRecord(agentId) : undefined;
  if (!record && context?.toolCallId) {
    record = getManager()
      ?.listAgents()
      .find((candidate) => candidate.workflow && candidate.display.toolCallId === context.toolCallId);
    if (record && state) state.agentId = record.id;
  }
  const status = record?.lifecycle.status ?? (args.run_in_background === true ? "queued" : undefined);
  const icon = statusIcon(status, theme, typeof args.workflow === "string" ? args.workflow : undefined);
  const name = argText(args.workflow);
  const rows = [`${icon} ${theme.fg("toolTitle", theme.bold(`Workflow${name ? ` ${name}` : ""}`))}`];
  // A background launch is a card like the Agent's: its title while collapsed, its parameters on
  // request. A foreground call is still waiting, so its parameters stay visible as they stream.
  if (args.run_in_background !== true || context?.expanded === true) {
    for (const key of SUPPLIED_PARAMETERS) {
      const value = args[key];
      if (value == null) continue;
      rows.push(`  ${theme.fg("muted", `${key}=${argText(value)}`)}`);
    }
  }
  return new Text(rows.join("\n"), 0, 0);
}

function unknownWorkflowMessage(name: string, available: string[]): string {
  if (available.length === 0) return `Unknown workflow "${name}". ${noWorkflowsHint()}`;
  return `Unknown workflow "${name}". ${availableList(available)}`;
}

function cycleMessage(path: string[]): string {
  return `Workflow "${path[0]}" has a dependency cycle: ${path.join(" -> ")}.`;
}

function availableList(available: string[]): string {
  return `Available workflows: ${available.join(", ")}.`;
}

function noWorkflowsHint(): string {
  return (
    "No workflows are available: add a YAML workflow file to " +
    "~/.agents/workflows, the configured agent dir's workflows, <dir>/.pi/workflows in cwd, or <dir>/.agents/workflows in cwd and its ancestors up to the repository root."
  );
}

/** Pi renders the call while the arguments stream, so an argument that is not there yet shows nothing. */
function argText(value: unknown): string {
  if (typeof value === "string") return plainText(value);
  return typeof value === "boolean" ? String(value) : "";
}
