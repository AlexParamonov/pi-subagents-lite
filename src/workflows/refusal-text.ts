/**
 * refusal-text.ts — The one place a refusal body becomes the reason a caller is told.
 *
 * The endpoint explains a refusal in two fields and nowhere else: `errors[]`, each entry with its
 * `code`, `field` and `message`, else the one-line `error`. A body with neither says nothing, and its
 * bytes are never quoted: a route's body carries run data as often as it carries an explanation, and a
 * refusal that had a reason put it in these fields. `null` is exactly that, and the caller decides what
 * an unexplained refusal costs.
 *
 * `bound` is the publication step of the endpoint whose key the caller holds, applied per entry so one
 * long entry cannot push a later one's own message past the cap.
 */

import { field, parseRecord, record } from "./payload.ts";

/** The refusal the body states, in publishable text, or nothing when it states none. */
export function readRefusal(body: string, bound: (text: string) => string): string | null {
  const payload = parseRecord(body);
  const errors = errorsOf(payload);
  if (errors.length > 0) return errors.map((entry) => bound(refusalLine(entry))).join("; ");
  const message = field(payload, "error");
  return message === undefined ? null : bound(message);
}

/** The refusal entries a body carries, in order; a body that sends none is not a structured refusal. */
function errorsOf(payload: Record<string, unknown> | null): Record<string, unknown>[] {
  const errors = payload?.errors;
  if (!Array.isArray(errors)) return [];
  return errors.map((entry) => record(entry)).filter((entry): entry is Record<string, unknown> => entry !== null);
}

/** One refusal entry as the caller reads it: what it failed on, the endpoint's words, and the code. */
function refusalLine(entry: Record<string, unknown>): string {
  const offender = field(entry, "field") ?? "the request";
  const message = field(entry, "message") ?? "was refused";
  const code = field(entry, "code");
  return code === undefined ? `${offender}: ${message}` : `${offender}: ${message} (${code})`;
}
