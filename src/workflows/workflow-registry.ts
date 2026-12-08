/**
 * workflow-registry.ts — The session's Workflow listing and per-call resolution.
 *
 * Session start scans the folders (trust-gated by the caller); every tool call resolves its name
 * through that listing and re-reads the named file from current disk, with one full rescan when a
 * reached name is unknown. No cached definitions, no watchers (US-31/US-32). The walk follows the
 * `workflow:` calls of each reached definition and bundles them by reference name.
 */

import { readWorkflowFile, scanWorkflowFiles } from "./workflow-discovery.ts";
import type {
  WorkflowDefinitionFile,
  WorkflowFolders,
  WorkflowListingEntry,
  WorkflowWarning,
} from "./workflow-discovery.ts";
import { record } from "./payload.ts";

/** Where a resolution landed. `listingChanged` says whether the tool schema needs re-registering. */
export type WorkflowResolution =
  | {
      kind: "resolved";
      definition: Record<string, unknown>;
      /** Definitions reached through `workflow:` calls, keyed by reference name; empty for a leaf graph. */
      dependencies: Record<string, Record<string, unknown>>;
      listingChanged: boolean;
    }
  | { kind: "not-found"; available: string[]; listingChanged: boolean }
  | {
      kind: "missing-dependency";
      /** The workflow whose node names `dependency`; the caller refuses the run by both names. */
      workflow: string;
      dependency: string;
      available: string[];
      listingChanged: boolean;
    }
  | {
      kind: "cycle";
      /** The call chain that closes on itself; first and last name are equal. */
      path: string[];
      listingChanged: boolean;
    };

/** What a walk reports instead of a definition: a refusal that ends the whole resolution. */
type WorkflowFailure = Exclude<WorkflowResolution, { kind: "resolved" }>;

let folders: WorkflowFolders = { global: "", globalPi: "", projects: [] };
let listing = new Map<string, WorkflowListingEntry>();

/** Set the Workflow folders to scan; an empty path is a folder the caller has gated off. */
export function setWorkflowScanDirs(next: WorkflowFolders): void {
  folders = next;
}

/** Scan the Workflow folders and make the result the session's listing. */
export async function scanWorkflows(warn: WorkflowWarning): Promise<void> {
  listing = await scanWorkflowFiles(folders, warn);
}

/** The current listing, ordered by name. */
export function getWorkflowListing(): WorkflowListingEntry[] {
  return [...listing.values()];
}

/**
 * The listing as the `workflow` parameter describes it: a header plus one `name: description` line
 * per workflow. Callers with an empty listing must not reach for this (the schema keeps that case
 * description-free).
 */
export function formatWorkflowListing(entries: WorkflowListingEntry[]): string {
  const lines = entries.map(({ name, description }) => {
    const trimmed = description.trim();
    return trimmed ? `${name}: ${trimmed}` : name;
  });
  return ["Available workflows:", ...lines].join("\n");
}

/** One step of the walk: the definition it reached, or the refusal that ends the resolution. */
type Walked = { failure: WorkflowFailure } | { definition: Record<string, unknown> };

/**
 * Resolve a workflow name against the listing, re-reading each reached file from current disk, and
 * collect the definitions its nodes call. A name already resolved this launch is never re-read, so
 * a repeated call is legal and one rescan (when any reached name is unknown) refreshes every name.
 */
export async function resolveWorkflow(name: string, warn: WorkflowWarning): Promise<WorkflowResolution> {
  const before = formatWorkflowListing(getWorkflowListing());
  let listingChanged = false;
  let rescanned = false;
  const resolved = new Map<string, Record<string, unknown>>();
  const chain: string[] = [];

  async function walk(
    called: string,
    referrer: string | undefined,
    bundledDefinition?: Record<string, unknown>,
  ): Promise<Walked> {
    const cycleAt = chain.indexOf(called);
    if (cycleAt >= 0)
      return { failure: { kind: "cycle", path: [...chain.slice(cycleAt), called], listingChanged: false } };
    const settled = resolved.get(called);
    if (settled) return { definition: settled };

    const listed = bundledDefinition ? undefined : await readListedFile(called);
    let definition = bundledDefinition ?? listed?.definition;
    if (!definition && !bundledDefinition && !rescanned) {
      // Exactly one rescan per launch, taken by the first unknown name, never a per-name or
      // per-call scan: registering the tool with a changed listing rebuilds the system prompt, so
      // a rescan that changed nothing re-registers nothing.
      rescanned = true;
      listing = await scanWorkflowFiles(folders, warn);
      listingChanged = formatWorkflowListing(getWorkflowListing()) !== before;
      definition = (await readListedFile(called))?.definition;
    }
    if (!definition) {
      // The listing this launch ends on answers either way: the rescan, not the session-start
      // snapshot, knows which names a replaced or renamed file left.
      const available = [...listing.keys()];
      const failure: WorkflowFailure =
        referrer === undefined
          ? { kind: "not-found", available, listingChanged: false }
          : { kind: "missing-dependency", workflow: referrer, dependency: called, available, listingChanged: false };
      return { failure };
    }

    resolved.set(called, definition);
    chain.push(called);
    const bundled = bundledDefinitions(definition);
    for (const next of calledWorkflows(definition)) {
      const walked = await walk(next, called, bundled[next]);
      if ("failure" in walked) return walked;
    }
    chain.pop();
    return { definition };
  }

  const walked = await walk(name, undefined);
  // The rescan that found or lost a name is the same signal the tool schema refresh reads, whoever
  // the resolution answers.
  if ("failure" in walked) return { ...walked.failure, listingChanged };
  // The root is what `workflow_config` carries; the bundle holds only what calls reached, each still
  // as parsed here: what the wire drops belongs to the client.
  const dependencies = Object.fromEntries([...resolved].filter(([called]) => called !== name));
  return { kind: "resolved", definition: walked.definition, dependencies, listingChanged };
}

/**
 * The definitions this one calls: each node's non-empty string `workflow` value, in node order. A
 * `workflow` value that is not a usable name is not a reference; graph validity belongs to the
 * endpoint's schema check, which refuses the declarations this walk declines to follow.
 */
function bundledDefinitions(definition: Record<string, unknown>): Record<string, Record<string, unknown>> {
  const bundled = record(definition.workflow_definitions);
  if (!bundled) return {};
  return Object.fromEntries(
    Object.entries(bundled).filter((entry): entry is [string, Record<string, unknown>] => record(entry[1]) !== null),
  );
}

function calledWorkflows(definition: Record<string, unknown>): string[] {
  const nodes = definition.nodes;
  if (!Array.isArray(nodes)) return [];
  const names: string[] = [];
  for (const node of nodes) {
    const called = record(node)?.workflow;
    if (typeof called === "string" && called.trim() !== "") names.push(called.trim());
  }
  return names;
}

/** The definition of a listed name, re-read now; folder precedence itself is recomputed only by a scan. */
async function readListedFile(name: string): Promise<WorkflowDefinitionFile | undefined> {
  const entry = listing.get(name);
  if (!entry) return undefined;
  // A stale entry (deleted or renamed file) is answered by the rescan, not by a warning.
  const file = await readWorkflowFile(entry.filePath, () => {});
  return file && file.name === name ? file : undefined;
}
