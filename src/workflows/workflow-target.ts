/**
 * workflow-target.ts — The caller-facing repo/branch pair as the host's workspace path.
 *
 * Pi passes a repository path and a Git branch. The Workflow endpoint only knows an absolute workspace
 * directory, so this module owns the one mapping from those two values to that directory. The branch
 * stays intact in its own field: the host uses it as the real branch name, while the encoded leaf of
 * the path keeps nested names like `feature/x` usable as one directory.
 */

import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { existsSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

/** The workspace the endpoint receives for a repo_path/branch call. */
export interface WorkflowTarget {
  path: string;
  branch: string;
}

export type WorkflowTargetResult = { ok: true; target: WorkflowTarget } | { ok: false; error: string };

/** The default source root is the caller's code directory; tests and deployments can override it. */
export function workflowSourceRoot(): string {
  return process.env.WORKFLOW_SOURCE_ROOT || join(homedir(), "code");
}

/** The default workspace root is the host's daemon-visible workspace directory. */
export function workflowWorkspaceRoot(): string {
  return process.env.WORKFLOW_WORKSPACE_ROOT || "/srv/local-ci/workspace";
}

/** Git's branch rules reduced to the names a path and a ref can both carry. */
export function validBranchName(branch: string): boolean {
  if (branch === "" || branch === "." || branch === "@" || branch.startsWith("-") || branch.endsWith("/")) {
    return false;
  }
  if (branch.includes("..") || branch.includes("@{") || branch.includes("//") || branch.endsWith(".")) {
    return false;
  }
  for (const character of branch) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x20 || code === 0x7f || "~^:?*[\\".includes(character)) return false;
  }
  return branch.split("/").every((part) => part !== "" && !part.startsWith(".") && !part.endsWith(".lock"));
}

/** Resolve an optional repo path against cwd and turn it into the endpoint's workspace. */
export function resolveWorkflowTarget(cwd: string, repoPath: unknown, branch: unknown): WorkflowTargetResult {
  if (branch === undefined || branch === null || branch === "") return { ok: false, error: "branch is required" };
  if (typeof branch !== "string" || !validBranchName(branch.trim())) {
    return { ok: false, error: `invalid branch name: ${JSON.stringify(branch)}` };
  }

  const name = branch.trim();
  const sourceRoot = resolve(workflowSourceRoot());
  const chosen = repoPath === undefined || repoPath === null || repoPath === "" ? cwd : repoPath;
  if (typeof chosen !== "string") return { ok: false, error: "repo_path must be a directory path" };
  const source = isAbsolute(chosen) ? resolve(chosen) : resolve(cwd, chosen);
  const relativePath = relative(sourceRoot, source);

  if (relativePath === "" || relativePath.startsWith("..") || isAbsolute(relativePath)) {
    return { ok: false, error: `repo_path must be inside the source root ${sourceRoot}` };
  }
  if (!existsSync(source)) return { ok: false, error: `repo does not exist: ${source}` };

  const encoded =
    name
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "branch";
  const digest = createHash("sha256").update(name).digest("hex").slice(0, 8);
  const path = join(workflowWorkspaceRoot(), relativePath, `${encoded}-${digest}`);
  return { ok: true, target: { path, branch: name } };
}
