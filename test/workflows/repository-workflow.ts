/**
 * repository-workflow.ts — typed access to the vendored wave 1 wire fixtures.
 *
 * `recorded/repository-workflow/` holds requests that were sent and bodies that were answered
 * through the real workflow router (see its `README.md` and `PROVENANCE.md`), with three
 * environment-specific values left as placeholders. This loader fills those placeholders with the
 * test's own values and refuses a file whose shape or placeholder set no longer matches what slice
 * 1.4 vendored, so a re-vendor cannot quietly widen the contract.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { field, record } from "../../src/workflows/payload.js";

const capturedDir = fileURLToPath(new URL("./recorded/repository-workflow/", import.meta.url));

/** The scratch checkout the capture selected, as this client's test value for `<scratch-path>`. */
export const SCRATCH_PATH = "/srv/scratch-checkout";
/** A path under the server's allowed root that does not exist (`<missing-path>`). */
export const MISSING_PATH = "/srv/scratch-checkout-absent";
/** The id the create answered, which is also its task id (`<workflow-id>`). */
export const CAPTURED_RUN = "wf-1-3-captured";

/** The kinds this client drives; the capture also holds `missing_prompt`, which no test replays yet. */
export type WireKind = "create" | "preview" | "malformed" | "invalid";

/** One create/preview body exactly as the capture sent it. */
export interface WireRequest {
  prompt: string;
  dry_run?: boolean;
  workspace?: { mode: string; path: string };
  workflow_config: Record<string, unknown>;
}

/** The exact status and bytes the captured request was answered with. */
export interface CapturedResponse {
  status: number;
  body: string;
}

/** One entry of a captured refusal's `errors[]`. */
export interface WireRefusal {
  code: string;
  field: string;
  message: string;
}

/** The same graph as the captured create's `workflow_config`, in the YAML the client discovers. */
export const SCRATCH_CHECK_YAML = readFileSync(join(capturedDir, "scratch-check.yaml"), "utf8");

/** Placeholders the source `README.md` documents, filled with this client's test values. */
const PLACEHOLDERS: readonly (readonly [string, string])[] = [
  ["<scratch-path>", SCRATCH_PATH],
  ["<missing-path>", MISSING_PATH],
  ["<workflow-id>", CAPTURED_RUN],
];

function capture(file: string): string {
  const text = readFileSync(join(capturedDir, file), "utf8");
  const filled = PLACEHOLDERS.reduce((body, [token, value]) => body.split(token).join(value), text);
  // Any angle-bracketed token left is a placeholder this loader does not know: treating it as
  // ordinary data would send a literal `<something>` over the wire and assert against it.
  const unfilled = filled.match(/<[a-z][a-z0-9-]*>/);
  if (unfilled) throw new Error(`${file} carries an unknown placeholder ${unfilled[0]}`);
  return filled;
}

const REQUESTS = JSON.parse(capture("requests.json")) as unknown;
const RESPONSES = JSON.parse(capture("expected-responses.json")) as unknown;

/** One captured request body, with the keys the capture is known to carry. */
export function wireRequest(kind: WireKind): WireRequest {
  const entry = record(record(REQUESTS)?.[kind]);
  const prompt = field(entry, "prompt");
  const config = record(entry?.workflow_config);
  if (!entry || prompt === undefined || !config) {
    throw new Error(`the captured ${kind} request is not a {prompt, workflow_config} body`);
  }
  const supplied = entry.workspace;
  const workspace = supplied === undefined ? null : record(supplied);
  const mode = field(workspace, "mode");
  const path = field(workspace, "path");
  if (supplied !== undefined && (!workspace || !mode || !path)) {
    throw new Error(`the captured ${kind} request's workspace is not a {mode, path} pair`);
  }
  return {
    prompt,
    ...(typeof entry.dry_run === "boolean" ? { dry_run: entry.dry_run } : {}),
    ...(mode && path ? { workspace: { mode, path } } : {}),
    workflow_config: config,
  };
}

/** The captured answer to one request: its status plus the bytes the router wrote. */
export function wireResponse(kind: WireKind): CapturedResponse {
  const entry = record(record(RESPONSES)?.[kind]);
  const status = entry?.status;
  const body = record(entry?.body);
  if (typeof status !== "number" || !body) {
    throw new Error(`the captured ${kind} response is not a {status, body} answer`);
  }
  // The capture pins statuses and decoded fields, not key order (its README says so), so the body is
  // re-encoded here rather than replayed as recorded text.
  return { status, body: JSON.stringify(body) };
}

/** The structured half of a captured refusal, so a test can assert on every entry it must render. */
export function wireRefusals(kind: WireKind): WireRefusal[] {
  const entry = record(record(RESPONSES)?.[kind]);
  const list = record(entry?.body)?.errors;
  if (!Array.isArray(list)) throw new Error(`the captured ${kind} response carries no errors[] list`);
  const refusals: WireRefusal[] = [];
  for (const [index, item] of list.entries()) {
    const value = record(item);
    const code = field(value, "code");
    const offender = field(value, "field");
    const message = field(value, "message");
    if (!code || !offender || !message) {
      throw new Error(`the captured ${kind} refusal ${index} is not a {code, field, message} entry`);
    }
    refusals.push({ code, field: offender, message });
  }
  return refusals;
}
