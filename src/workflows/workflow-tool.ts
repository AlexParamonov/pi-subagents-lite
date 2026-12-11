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
import { Container, Text, type Component } from "@earendil-works/pi-tui";
import { getCoordinator, getManager, getPiInstance, getStore } from "../shell.ts";
import { formatResultContent } from "../record-result.ts";
import { isActiveRecord } from "../types.ts";
import { notedRow, recordDescription, statusIcon } from "../ui/format.ts";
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

/** One card row: its text and the theme role it is painted with. */
interface CardRow {
  text: string;
  role: "toolOutput" | "dim" | "error";
}

/**
 * The call's result view, shaped like the Agent card. Collapsed: a settled run is its status row and
 * the answer's first line, a live run its status row and task, and a live background launch its task
 * alone (status on the call icon). Expanded: the task, supplied parameters as dim metadata and, once
 * settled, the answer as Markdown; a live background launch shows its receipt instead. The record owns
 * status for repaints after the call returned; a failed run leads with `✗` in the error role.
 */
export function renderWorkflowResult(
  result: { content: Array<{ type: string; text?: string }>; details?: Record<string, unknown> },
  options: { expanded?: boolean },
  theme: Theme,
  context: { isError?: boolean; invalidate?: () => void; args?: Record<string, unknown> },
): Component {
  const details = result.details ?? {};
  const agentId = typeof details.agentId === "string" ? details.agentId : undefined;
  if (agentId && context?.invalidate) registerAgentInvalidation(agentId, context.invalidate);
  const record = agentId ? getManager()?.getRecord(agentId) : undefined;
  const content = result.content.find((part) => part.type === "text")?.text ?? "";

  // Pi turns a call that threw before naming a run into an error result with no record behind it.
  if (!record) {
    const text = plainText(content);
    if (!context?.isError) return new Text(text, 0, 0);
    return new Text(`${theme.fg("error", "\u2717")} ${theme.fg("error", text)}`, 0, 0);
  }

  const expanded = options?.expanded === true;
  const failed = record.lifecycle.status === "error";
  const running = isActiveRecord(record);
  const background = record.display.invocation?.runInBackground === true;
  const status = notedRow(record, { oneLine: true });
  const task = recordDescription(record);
  const answer = formatResultContent(record);

  const rows: CardRow[] = [];
  if (expanded) {
    rows.push({ text: status, role: "toolOutput" });
    if (task) rows.push({ text: task, role: "toolOutput" });
    rows.push(...parameterRows(context?.args));
    // A live launch's own text is its receipt; a settled run's answer is the body below.
    if (running && background && content) rows.push({ text: content, role: "toolOutput" });
  } else if (running) {
    // A live background launch is its task alone; the call icon carries its status.
    if (!background) rows.push({ text: status, role: "toolOutput" });
    if (task) rows.push({ text: task, role: "toolOutput" });
  } else {
    // Pi shows tool results collapsed until Ctrl+O, so a settled run keeps one answer line.
    rows.push({ text: status, role: "toolOutput" });
    const preview = firstLine(answer);
    if (preview) rows.push({ text: preview, role: failed ? "error" : "toolOutput" });
  }

  const mark = failed ? `${theme.fg("error", "\u2717")} ` : "";
  const painted = rows.map((row, index) => `  ${index === 0 ? mark : ""}${theme.fg(row.role, plainText(row.text))}`);
  const card = new Text(painted.join("\n"), 0, 0);
  if (!expanded || running || answer === "") return card;
  const composed = new Container();
  composed.addChild(card);
  composed.addChild(renderFinalResultBody(answer, theme, failed ? "error" : undefined));
  return composed;
}

/** The schema's supplied parameters, in its own order; the workflow name is the call line's title. */
const PARAMETER_KEYS = ["prompt", "repo_path", "branch", "run_in_background"] as const;

/** Supplied launch parameters as dim metadata, one row each. Streamed args may be absent. */
function parameterRows(args: Record<string, unknown> | undefined): CardRow[] {
  const rows: CardRow[] = [];
  for (const key of PARAMETER_KEYS) {
    const value = argText(args?.[key]).trimEnd();
    if (value !== "") rows.push({ text: `${key}=${value}`, role: "dim" });
  }
  return rows;
}

/** The first non-empty line of a possibly long task text, trimmed for a one-line card row. */
function firstLine(text: string | undefined): string | undefined {
  return text
    ?.split("\n")
    .find((line) => line.trim() !== "")
    ?.trim();
}

/** The call line, as on an Agent card: the run's status icon and the workflow's name only. */
export function renderWorkflowCall(
  args: Record<string, unknown>,
  theme: Theme,
  context?: { state?: Record<string, unknown>; toolCallId?: string },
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
  return new Text(`${icon} ${theme.fg("toolTitle", theme.bold(`Workflow${name ? ` ${name}` : ""}`))}`, 0, 0);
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
