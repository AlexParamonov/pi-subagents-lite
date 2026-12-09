/**
 * workflow-registry.test.ts — Per-call Workflow resolution: the listing session start builds, the
 * one rescan on an unknown name, and the re-read of the named file from current disk (US-31/US-32),
 * plus the walk of the named dependencies a reached definition calls.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  getWorkflowListing,
  resolveWorkflow,
  scanWorkflows,
  setWorkflowScanDirs,
} from "../../src/workflows/workflow-registry.js";
import type { WorkflowResolution } from "../../src/workflows/workflow-registry.js";
import type { WorkflowFolders, WorkflowWarning } from "../../src/workflows/workflow-discovery.js";

const AUDIT = `name: audit
description: Inspect a repository
nodes:
  - id: analysis
    params:
      task_description: "{{task_description}}"
edges: []
entry_node: analysis
`;

let root: string;
let folders: WorkflowFolders;
let warnings: string[];
const warn: WorkflowWarning = (message) => {
  warnings.push(message);
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "workflow-registry-"));
  warnings = [];
  folders = {
    global: join(root, "home", ".agents", "workflows"),
    globalPi: join(root, "home", ".pi", "agent", "workflows"),
    projects: [join(root, "project", ".agents", "workflows")],
  };
  setWorkflowScanDirs(folders);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function write(folder: "global" | "project", fileName: string, content: string): string {
  const filePath = join(folder === "global" ? folders.global : folders.projects[0], fileName);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content);
  return filePath;
}

function definitionOf(resolution: WorkflowResolution): Record<string, unknown> {
  if (resolution.kind !== "resolved") throw new Error(`expected a resolved workflow, got ${resolution.kind}`);
  return resolution.definition;
}

describe("Workflow resolution", () => {
  it("resolves a listed name to the definition read from its file", async () => {
    write("global", "audit.yaml", AUDIT);
    await scanWorkflows(warn);

    const resolved = await resolveWorkflow("audit", warn);

    expect(resolved).toMatchObject({
      kind: "resolved",
      definition: {
        name: "audit",
        description: "Inspect a repository",
        nodes: [{ id: "analysis", params: { task_description: "{{task_description}}" } }],
        edges: [],
        entry_node: "analysis",
      },
    });
  });

  it("resolves the winning file's nodes when two folders declare the same name", async () => {
    write("global", "audit.yaml", AUDIT);
    write("project", "audit.yaml", AUDIT.replace(/analysis/g, "project-node"));
    await scanWorkflows(warn);

    const resolved = await resolveWorkflow("audit", warn);

    expect(JSON.stringify(definitionOf(resolved).nodes)).toContain("project-node");
    expect(JSON.stringify(definitionOf(resolved).nodes)).not.toContain("analysis");
  });

  it("reads the named file again for the next call", async () => {
    const file = write("global", "audit.yaml", AUDIT);
    await scanWorkflows(warn);

    writeFileSync(file, AUDIT.replace("id: analysis", "id: analysis-v2"));
    const resolved = await resolveWorkflow("audit", warn);

    expect(definitionOf(resolved).entry_node).toBe("analysis");
    expect(JSON.stringify(definitionOf(resolved).nodes)).toContain("analysis-v2");
  });

  it("resolves a Workflow file added after the session started", async () => {
    write("global", "audit.yaml", AUDIT);
    await scanWorkflows(warn);
    write("global", "release.yml", AUDIT.replace(/audit/g, "release-review"));

    const resolved = await resolveWorkflow("release-review", warn);

    expect(resolved).toMatchObject({ kind: "resolved", listingChanged: true });
    expect(getWorkflowListing().map((entry) => entry.name)).toEqual(["audit", "release-review"]);
  });

  it("names the available workflows when a rescan still finds no match", async () => {
    write("global", "audit.yaml", AUDIT);
    write("global", "release.yml", AUDIT.replace(/audit/g, "release-review"));
    await scanWorkflows(warn);

    const resolved = await resolveWorkflow("audti", warn);

    expect(resolved).toMatchObject({
      kind: "not-found",
      available: ["audit", "release-review"],
      listingChanged: false,
    });
  });

  it("drops a name whose file stopped declaring it", async () => {
    const file = write("global", "audit.yaml", AUDIT);
    await scanWorkflows(warn);
    writeFileSync(file, AUDIT.replace("name: audit", "name: renamed-audit"));

    const resolved = await resolveWorkflow("audit", warn);

    expect(resolved).toMatchObject({ kind: "not-found", available: ["renamed-audit"], listingChanged: true });
  });

  it("reads the folders only when the name is unknown, and then once", async () => {
    write("global", "audit.yaml", AUDIT);
    await scanWorkflows(warn);
    const scans = vi.spyOn(fs.promises, "readdir");

    await resolveWorkflow("audit", warn);
    await resolveWorkflow("audit", warn);
    expect(scans).not.toHaveBeenCalled();

    // Three folders (global .agents, global .pi, project), one round: a second round would rebuild the tool schema on every call.
    await resolveWorkflow("audti", warn);
    expect(scans).toHaveBeenCalledTimes(3);
  });
});

/** A root whose nodes only call other definitions, as the composition contract authors them. */
function caller(name: string, calls: readonly string[]): string {
  const nodes = calls.map((called, index) => `  - id: call-${index}\n    workflow: ${called}\n`).join("");
  return `name: ${name}\ndescription: Composed root\nnodes:\n${nodes}edges: []\nentry_node: call-0\n`;
}

/** A leaf definition: nothing it calls, one node named after itself. */
function leaf(name: string): string {
  return `name: ${name}\ndescription: Leaf ${name}\nnodes:\n  - id: ${name}-leaf\nedges: []\nentry_node: ${name}-leaf\n`;
}

function bundleOf(resolution: WorkflowResolution): Record<string, Record<string, unknown>> {
  if (resolution.kind !== "resolved") throw new Error(`expected a resolved workflow, got ${resolution.kind}`);
  return resolution.dependencies;
}

describe("Workflow dependency composition", () => {
  it("resolves a called workflow into the bundle beside the root definition", async () => {
    write("global", "build-issue.yaml", caller("build_issue", ["simple_builder"]));
    write("global", "simple-builder.yaml", leaf("simple_builder"));
    await scanWorkflows(warn);

    const resolution = await resolveWorkflow("build_issue", warn);

    expect(resolution).toMatchObject({
      kind: "resolved",
      definition: { name: "build_issue" },
      dependencies: {
        simple_builder: {
          name: "simple_builder",
          description: "Leaf simple_builder",
          nodes: [{ id: "simple_builder-leaf" }],
          edges: [],
          entry_node: "simple_builder-leaf",
        },
      },
    });
  });

  it("uses a definition bundled in the root when no file declares the call", async () => {
    write(
      "global",
      "merge-issue.yaml",
      "name: merge_issue\ndescription: Merge a branch\nnodes:\n  - id: resolve\n    workflow: resolve_conflicts\nedges: []\nentry_node: resolve\nworkflow_definitions:\n  resolve_conflicts:\n    name: resolve_conflicts\n    description: Resolve conflicts\n    nodes:\n      - id: bundled\n    edges: []\n    entry_node: bundled",
    );
    await scanWorkflows(warn);

    const resolution = await resolveWorkflow("merge_issue", warn);

    expect(resolution.kind).toBe("resolved");
    expect(Object.keys(bundleOf(resolution))).toEqual(["resolve_conflicts"]);
    expect(bundleOf(resolution).resolve_conflicts).toMatchObject({
      name: "resolve_conflicts",
      nodes: [{ id: "bundled" }],
      entry_node: "bundled",
    });
  });
  it("reaches every named dependency and leaves unreferenced definitions off the bundle", async () => {
    write("global", "build-issue.yaml", caller("build_issue", ["simple_review"]));
    write("global", "simple-review.yaml", caller("simple_review", ["judge"]));
    write("global", "judge.yaml", leaf("judge"));
    write("global", "orphan.yaml", leaf("orphan_review"));
    await scanWorkflows(warn);

    const resolution = await resolveWorkflow("build_issue", warn);

    expect(definitionOf(resolution).name).toBe("build_issue");
    expect(Object.keys(bundleOf(resolution)).sort()).toEqual(["judge", "simple_review"]);
  });

  it("reaches a dependency through the folder that wins its name", async () => {
    write("global", "build-issue.yaml", caller("build_issue", ["helper"]));
    write("global", "helper.yaml", leaf("helper"));
    write("project", "helper.yml", leaf("helper").replaceAll("helper-leaf", "project-helper-leaf"));
    await scanWorkflows(warn);

    const reached = bundleOf(await resolveWorkflow("build_issue", warn));

    // Whole-file replacement: the losing folder contributes no node and no entry point.
    expect(reached.helper).toEqual({
      name: "helper",
      description: "Leaf helper",
      nodes: [{ id: "project-helper-leaf" }],
      edges: [],
      entry_node: "project-helper-leaf",
    });
  });

  it("reads the dependency file again for the next call", async () => {
    write("global", "build-issue.yaml", caller("build_issue", ["helper"]));
    const dependency = write("global", "helper.yaml", leaf("helper"));
    await scanWorkflows(warn);
    const first = bundleOf(await resolveWorkflow("build_issue", warn));

    writeFileSync(dependency, leaf("helper").replaceAll("helper-leaf", "helper-leaf-v2"));
    const second = bundleOf(await resolveWorkflow("build_issue", warn));

    expect(JSON.stringify(first.helper)).toContain('helper-leaf"');
    expect(JSON.stringify(second.helper)).toContain("helper-leaf-v2");
  });

  it("rescans once when a called name is new, and says the listing changed", async () => {
    write("global", "build-issue.yaml", caller("build_issue", ["helper"]));
    await scanWorkflows(warn);
    write("global", "helper.yaml", leaf("helper"));
    const scans = vi.spyOn(fs.promises, "readdir");

    const resolution = await resolveWorkflow("build_issue", warn);

    expect(resolution).toMatchObject({ kind: "resolved", listingChanged: true });
    expect(Object.keys(bundleOf(resolution))).toEqual(["helper"]);
    // One rescan round (three folders) covers every name this launch reached.
    expect(scans).toHaveBeenCalledTimes(3);
  });

  it("leaves a dependency no folder declares out of the bundle", async () => {
    write("global", "build-issue.yaml", caller("build_issue", ["simple_builder"]));
    await scanWorkflows(warn);

    const resolution = await resolveWorkflow("build_issue", warn);

    // The endpoint resolves a name the request does not carry from its own
    // folders, so an unknown name is omitted rather than a refused run.
    expect(resolution).toMatchObject({
      kind: "resolved",
      definition: { name: "build_issue" },
      dependencies: {},
      listingChanged: false,
    });
    expect(warnings).toEqual([]);
  });

  it("leaves a dependency whose file stopped declaring its name out of the bundle", async () => {
    write("global", "build-issue.yaml", caller("build_issue", ["helper"]));
    const dependency = write("global", "helper.yaml", leaf("helper"));
    await scanWorkflows(warn);
    writeFileSync(dependency, leaf("renamed-helper"));

    const resolution = await resolveWorkflow("build_issue", warn);

    expect(resolution).toMatchObject({
      kind: "resolved",
      definition: { name: "build_issue" },
      dependencies: {},
      listingChanged: true,
    });
  });

  it("still bundles a dependency that resolves when another is missing", async () => {
    write("global", "build-issue.yaml", caller("build_issue", ["helper", "absent"]));
    write("global", "helper.yaml", leaf("helper"));
    await scanWorkflows(warn);

    const reached = bundleOf(await resolveWorkflow("build_issue", warn));

    expect(Object.keys(reached)).toEqual(["helper"]);
  });

  it("refuses a dependency cycle that comes back to the selected workflow", async () => {
    write("global", "build-issue.yaml", caller("build_issue", ["helper"]));
    write("global", "helper.yaml", caller("helper", ["build_issue"]));
    await scanWorkflows(warn);

    const resolution = await resolveWorkflow("build_issue", warn);

    expect(resolution).toMatchObject({ kind: "cycle", path: ["build_issue", "helper", "build_issue"] });
  });

  it("refuses a workflow that calls itself", async () => {
    write("global", "build-issue.yaml", caller("build_issue", ["build_issue"]));
    await scanWorkflows(warn);

    const resolution = await resolveWorkflow("build_issue", warn);

    expect(resolution).toMatchObject({ kind: "cycle", path: ["build_issue", "build_issue"] });
  });

  it("accepts a definition called twice and resolves it once", async () => {
    write("global", "root.yaml", caller("root", ["left", "right"]));
    write("global", "left.yaml", caller("left", ["shared"]));
    write("global", "right.yaml", caller("right", ["shared"]));
    const shared = write("global", "shared.yaml", leaf("shared"));
    await scanWorkflows(warn);
    const reads = vi.spyOn(fs.promises, "readFile");

    const resolution = await resolveWorkflow("root", warn);

    expect(Object.keys(bundleOf(resolution)).sort()).toEqual(["left", "right", "shared"]);
    const sharedReads = reads.mock.calls.filter(([path]) => path === shared);
    expect(sharedReads).toHaveLength(1);
  });

  it("submits declarations it cannot read as references to the endpoint's own validation", async () => {
    // A `workflow` value that is not a name: a number, a mapping, blank text. None names a
    // dependency, and none stops resolution - graph validity is the endpoint's schema check.
    write(
      "global",
      "a-root.yaml",
      'name: a-root\nnodes:\n  - id: a\n    workflow: 42\n  - id: b\n    workflow:\n      name: helper\n  - id: c\n    workflow: "   "\n',
    );
    // A document whose `nodes` is no list at all is still the root's own shape problem.
    write("global", "b-root.yaml", "name: b-root\nnodes: 3\n");
    await scanWorkflows(warn);

    for (const name of ["a-root", "b-root"]) {
      const resolution = await resolveWorkflow(name, warn);

      expect(resolution.kind).toBe("resolved");
      expect(bundleOf(resolution)).toEqual({});
    }
  });
});
