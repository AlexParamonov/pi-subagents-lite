/**
 * workflow-plan.ts — The one place a preview answer becomes a plan, and a plan becomes what a caller reads.
 *
 * The endpoint resolved the graph; the plan is its answer about that graph: what each node became, and
 * which workspace a run would take. The completeness rule lives here and nowhere else: a plan missing
 * any wiring the caller is shown is no plan at all, because a partial one would report wiring the
 * endpoint never resolved. `null` says exactly that, and the caller decides what it costs - a plan is
 * never completed, defaulted or partly believed. Which fields the report reads, and what a missing one
 * says, is the same decision, so it is made beside them.
 */

import { field, parseRecord, record } from "./payload.ts";

/**
 * One node of the endpoint's plan: the strategy it resolved to and the tools it granted. An empty
 * grant is the answer "no tools", not a missing one.
 */
export interface WorkflowPlanNode {
  id: string;
  strategy: string;
  tools: readonly string[];
}

/** The endpoint's resolved wiring for a submitted graph: what a preview answers with, and no run. */
export interface WorkflowPlan {
  name: string | null;
  entryNode: string | null;
  outputNode: string | null;
  /** The workspace the endpoint resolved, or `null` when the request selected none. */
  workspacePath: string | null;
  nodes: readonly WorkflowPlanNode[];
}

/**
 * The plan a preview answered, or nothing when its body carries no complete plan for this request: a
 * plan missing any wiring the caller is shown - a node's strategy, its tool grant, the selected
 * workspace - would report wiring the endpoint never resolved, so it is an unreadable answer rather
 * than a partial preview.
 *
 * `workspaceSelected` is what makes completeness relative to the request: the endpoint names the
 * workspace it was given and answers `null` when it was given none.
 */
export function readPlan(body: string, workspaceSelected: boolean): WorkflowPlan | null {
  const plan = record(parseRecord(body)?.plan);
  // An admitted graph always has at least one node, so a plan naming none says nothing about wiring.
  if (!plan || !Array.isArray(plan.nodes) || plan.nodes.length === 0) return null;
  const nodes: WorkflowPlanNode[] = [];
  for (const entry of plan.nodes) {
    const node = planNode(entry);
    // A node this reader cannot fully read makes the whole plan unreadable: a partial plan would
    // report the wiring of a graph the endpoint did not answer with.
    if (node === null) return null;
    nodes.push(node);
  }
  const workspacePath = workspaceOf(plan, workspaceSelected);
  if (workspacePath === undefined) return null;
  return {
    name: field(plan, "name") ?? null,
    entryNode: field(plan, "entry_node") ?? null,
    outputNode: field(plan, "output_node") ?? null,
    workspacePath,
    nodes,
  };
}

/**
 * The workspace the plan resolves, or `undefined` when it does not answer this request's: a nameable
 * path where the request selected one, and nothing where it selected none. The path is the endpoint's
 * own canonical spelling, so it is reported and never compared with the value that was sent.
 */
function workspaceOf(plan: Record<string, unknown>, workspaceSelected: boolean): string | null | undefined {
  const selected = plan.workspace;
  if (selected === undefined || selected === null) return workspaceSelected ? undefined : null;
  return field(record(selected), "path");
}

/**
 * One plan node's resolved wiring, or nothing when it leaves any of it unstated: the id the caller
 * reads the node by, the strategy the endpoint resolved, and the tools it granted.
 */
function planNode(value: unknown): WorkflowPlanNode | null {
  const node = record(value);
  if (!node) return null;
  const id = field(node, "id");
  const strategy = field(node, "strategy");
  if (!id || !strategy || !Array.isArray(node.tools)) return null;
  const tools = node.tools.filter((tool): tool is string => typeof tool === "string");
  // A grant naming anything but a tool name is a wiring no caller could report.
  return tools.length === node.tools.length ? { id, strategy, tools } : null;
}

/** What a preview answers its caller: the wiring the endpoint resolved for this graph, and no run. */
export function previewText(name: string, plan: WorkflowPlan): string {
  const graph = [
    plan.name,
    plan.entryNode === null ? null : `entry ${plan.entryNode}`,
    plan.outputNode === null ? null : `output ${plan.outputNode}`,
  ].filter((part): part is string => part !== null);
  const lines = [
    `Workflow "${name}" preview: no run was created.`,
    ...(graph.length === 0 ? [] : [`Graph: ${graph.join(", ")}.`]),
    `Workspace: ${plan.workspacePath ?? "none"}.`,
    ...plan.nodes.map(
      (node) => `Node ${node.id}: strategy ${node.strategy}, tools: ${node.tools.join(", ") || "none"}.`,
    ),
  ];
  return lines.join("\n");
}
