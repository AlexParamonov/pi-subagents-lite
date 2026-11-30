/**
 * workflow-discovery.test.ts — Workflow file discovery: YAML parsing, invalid-file skipping,
 * ancestor folders, whole-file precedence and same-folder duplicate resolution.
 *
 * Drives the real folders on disk: the scan is the seam, so precedence and the warnings a
 * developer sees are the ones the extension's session-start scan produces.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { scanWorkflowFiles, workflowFolders } from "../../src/workflows/workflow-discovery.js";

vi.mock("@earendil-works/pi-coding-agent", () => ({
  getAgentDir: () => join(root, "home", ".pi", "agent"),
}));

/** A graph-schema Workflow file: nested nodes, `{{...}}` interpolation strings, no frontmatter. */
const AUDIT = `name: audit
description: Inspect a repository
nodes:
  - id: analysis
    params:
      task_description: "{{task_description}}"
      working_dir: "{{working_dir}}"
edges:
  - from: analysis
    to: report
entry_node: analysis
`;

let root: string;
let dirs: { global: string; globalPi: string; projects: string[] };
let warnings: string[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "workflow-discovery-"));
  dirs = {
    global: join(root, "home", ".agents", "workflows"),
    globalPi: join(root, "home", ".pi", "agent", "workflows"),
    projects: [
      join(root, "repo", "nested", ".pi", "workflows"),
      join(root, "repo", "nested", ".agents", "workflows"),
      join(root, "repo", ".agents", "workflows"),
    ],
  };
  warnings = [];
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function write(dir: string, fileName: string, content: string): string {
  const filePath = join(dir, fileName);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content);
  return filePath;
}

function writeProject(index: number, fileName: string, content: string): string {
  return write(dirs.projects[index], fileName, content);
}

function scan() {
  return scanWorkflowFiles(dirs, (message) => warnings.push(message));
}

function named(description: string, node: string, name = "audit"): string {
  return `name: ${name}\ndescription: ${description}\nnodes:\n  - id: ${node}\nedges: []\nentry_node: ${node}\n`;
}

describe("Workflow file discovery", () => {
  it("reads the name and description of a graph-schema Workflow file", async () => {
    const file = write(dirs.global, "audit.yaml", AUDIT);

    const listing = await scan();

    expect([...listing.values()]).toEqual([{ name: "audit", description: "Inspect a repository", filePath: file }]);
    expect(warnings).toEqual([]);
  });

  it("replaces a same-named global and ancestor file with the closest project one", async () => {
    write(dirs.global, "audit.yaml", named("Global audit", "global-node"));
    writeProject(2, "audit.yml", named("Ancestor audit", "ancestor-node"));
    const projectFile = writeProject(0, "audit.yaml", named("Project audit", "project-node"));

    const listing = await scan();

    expect([...listing.values()]).toEqual([{ name: "audit", description: "Project audit", filePath: projectFile }]);
    expect(warnings).toEqual([]);
  });

  it("replaces a same-named global file with the ancestor when no closer project declares it", async () => {
    write(dirs.global, "audit.yaml", named("Global audit", "global-node"));
    const ancestorFile = writeProject(2, "audit.yml", named("Ancestor audit", "ancestor-node"));

    const listing = await scan();

    expect([...listing.values()]).toEqual([{ name: "audit", description: "Ancestor audit", filePath: ancestorFile }]);
  });

  it("finds .pi only in cwd, but .agents in cwd and its ancestors up to the repository root, only when trusted", () => {
    mkdirSync(join(root, "repo", ".git"), { recursive: true });
    mkdirSync(join(root, "repo", "nested"));

    expect(workflowFolders(join(root, "repo", "nested"), true).projects).toEqual(dirs.projects);
    expect(workflowFolders(join(root, "repo", "nested"), false).projects).toEqual([]);
  });

  it("derives the global .pi folder from the configured agent dir, not HOME", () => {
    expect(workflowFolders(join(root, "repo"), true).globalPi).toBe(dirs.globalPi);
  });

  it("lets a same-named global .pi workflow win over global .agents", async () => {
    write(dirs.global, "audit.yaml", named("From global .agents", "agents-node"));
    const globalPiFile = write(dirs.globalPi, "audit.yaml", named("From global .pi", "pi-node"));

    const listing = await scan();

    expect(listing.get("audit")).toEqual({ name: "audit", description: "From global .pi", filePath: globalPiFile });
    expect(warnings).toEqual([]);
  });

  it("lets a same-named .pi workflow win over .agents in the same directory", async () => {
    mkdirSync(join(root, "repo", ".git"), { recursive: true });
    mkdirSync(join(root, "repo", "nested"));
    write(dirs.projects[1], "audit.yaml", named("From .agents", "agents-node"));
    const piFile = write(dirs.projects[0], "audit.yaml", named("From .pi", "pi-node"));

    const folders = workflowFolders(join(root, "repo", "nested"), true);
    const listing = await scanWorkflowFiles(folders, (message) => warnings.push(message));

    expect(listing.get("audit")).toEqual({ name: "audit", description: "From .pi", filePath: piFile });
    expect(warnings).toEqual([]);
  });

  it("reads both extensions", async () => {
    const yamlFile = write(dirs.global, "audit.yaml", named("From yaml", "analysis"));
    const ymlFile = write(dirs.global, "release.yml", named("From yml", "release", "release"));

    const listing = await scan();

    expect(listing.get("audit")?.filePath).toBe(yamlFile);
    expect(listing.get("release")?.filePath).toBe(ymlFile);
  });

  it("ignores files that are not Workflow files", async () => {
    write(dirs.global, "README.md", "Notes about the workflows in this folder.\n");
    write(dirs.global, "audit.yaml", named("A workflow", "analysis"));

    const listing = await scan();

    expect([...listing.keys()]).toEqual(["audit"]);
  });

  it("returns nothing when a folder does not exist", async () => {
    const listing = await scan();

    expect([...listing.values()]).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it("skips project folders when the project is untrusted", async () => {
    write(dirs.global, "audit.yaml", named("A workflow", "analysis"));

    const listing = await scanWorkflowFiles({ ...dirs, projects: [] }, (message) => warnings.push(message));

    expect([...listing.keys()]).toEqual(["audit"]);
    expect(warnings).toEqual([]);
  });

  it("warns and skips a file whose YAML cannot be parsed, keeping the valid ones", async () => {
    write(dirs.global, "bad-workflow.yaml", "name: [unterminated\n");
    const valid = write(dirs.global, "valid.yml", named("A workflow", "analysis"));

    const listing = await scan();

    expect([...listing.values()]).toEqual([{ name: "audit", description: "A workflow", filePath: valid }]);
    expect(warnings.join("\n")).toContain("bad-workflow.yaml");
  });

  for (const [label, content] of [
    ["missing name", "description: No name here\nnodes: []\nedges: []\n"],
    ["empty name", 'name: ""\ndescription: Empty name\n'],
    ["non-string name", "name: 42\ndescription: Numeric name\n"],
    ["no YAML document at all", ""],
    ["a YAML list at the top level", "- name: audit\n"],
  ] as const) {
    it(`warns and skips a file with a ${label}`, async () => {
      write(dirs.global, "broken.yaml", content);

      const listing = await scan();

      expect([...listing.values()]).toEqual([]);
      expect(warnings.join("\n")).toContain("broken.yaml");
    });
  }

  it("lists workflows by name whichever folder they came from", async () => {
    write(dirs.global, "zulu.yaml", named("Global zulu", "z", "zulu"));
    writeProject(0, "alpha.yaml", named("Project alpha", "a", "alpha"));

    const listing = await scan();

    expect([...listing.keys()]).toEqual(["alpha", "zulu"]);
  });

  it("warns when a Workflow file cannot be read", async () => {
    mkdirSync(join(dirs.global, "subfolder.yaml"), { recursive: true });

    const listing = await scan();

    expect([...listing.values()]).toEqual([]);
    expect(warnings.join("\n")).toContain("subfolder.yaml");
  });

  it("lets the later alphabetical file win when one folder holds the same name twice", async () => {
    write(dirs.global, "a-audit.yaml", named("Earlier definition", "first-node"));
    const later = write(dirs.global, "z-audit.yml", named("Later definition", "second-node"));

    const listing = await scan();

    expect([...listing.values()]).toEqual([{ name: "audit", description: "Later definition", filePath: later }]);
    expect(warnings.join("\n")).toMatch(/duplicate/i);
    expect(warnings.join("\n")).toContain("audit");
  });
});
