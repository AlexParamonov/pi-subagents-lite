/**
 * public-text.ts — The one rule for text a Workflow endpoint supplied (US-35).
 *
 * Sanitize, then redact the endpoint's credential as the literal bytes it is, then bound the text -
 * that order, so neither an escape sequence inside the key nor the bound cutting through it can leave
 * a fragment behind. A marker the text already carries is never redacted again, so passing published
 * text through a second surface changes nothing, except where the bound cut a marker in half as it was
 * published, which `redact` names. `respellable` is what keeps that true of every credential
 * `endpoints.ts` admits; `endpoints.ts` why no other form of the key can reach this text. Every surface
 * that publishes endpoint text (errors, progress, results, diagnostics) goes through an instance built
 * from the key of the endpoint that supplied it, and `ui/sanitize.ts` owns the control-character step.
 */

import { truncateWithEllipsis } from "../utils.ts";
import { plainText } from "../ui/sanitize.ts";

/** Longest endpoint text a caller is shown; a proxy's HTML page is not a diagnosis. */
const MAX_REPORTED_CHARS = 300;

/** What the endpoint's key becomes wherever it appears. */
export const REDACTED = "[redacted]";

/**
 * Whether a published marker can be re-spelled from `key` plus the endpoint's own bytes: `key` carries
 * the marker and more, ends with a proper prefix of the marker, or begins with a proper suffix of it -
 * the three ways a copy of the key can cross a span boundary. Refused where a credential is admitted.
 */
export function respellable(key: string): boolean {
  // The key that is exactly the marker can only ever stand as the marker's own spelling.
  if (key.includes(REDACTED)) return key.length > REDACTED.length;
  for (let edge = 1; edge < REDACTED.length; edge++)
    if (key.endsWith(REDACTED.slice(0, edge)) || key.startsWith(REDACTED.slice(REDACTED.length - edge))) return true;
  return false;
}

export interface PublicText {
  // Function-typed properties, not method slots: `createPublicText` hands back closures over the key,
  // so a caller may hand one of these to another function without binding it first.
  /** Endpoint text for a surface that shows all of it. */
  shown: (text: string) => string;
  /** Endpoint text for a surface that bounds it, cut once the key is already gone. */
  bounded: (text: string) => string;
}

export function createPublicText(apiKey?: string): PublicText {
  // Both sides are sanitized before the comparison, so a key that itself carries a control
  // character is still found in text that lost it. A needle of no bytes is no needle: it opens a span of
  // nothing at every position, and the scan below can never advance past one.
  const needle = apiKey === undefined ? "" : plainText(apiKey);
  const sanitized = (text: string): string => {
    const stripped = plainText(text);
    return needle === "" ? stripped : redact(stripped, needle);
  };
  return {
    shown: sanitized,
    bounded: (text) => truncateWithEllipsis(sanitized(text), MAX_REPORTED_CHARS),
  };
}

/**
 * Every copy of the key as the marker, and every marker the text carries copied whole. Spans merge: a
 * copy of the key that overlaps a marker span goes with it as one marker, so a key opening at, or
 * inside, a marker does not publish its own bytes beside it, and a copy wholly inside one (the key
 * `red`, or `[`) leaves the marker as the marker's own spelling instead of being garbled by a second
 * pass. Keys that could re-spell a marker out of their own bytes lying next to a published one
 * (`aa[redacted]bb` for the key `a[redacted]b`) are excluded by `respellable` where the credential is
 * admitted, so no run carries one and the merged spans here are defence in depth. What that leaves is a
 * marker a bound cut in half: half a marker is no marker, so a pass over a bound text may still redact
 * inside the fragment.
 *
 * What that protection costs, measured against the plain `split`/`join` substitution this replaced: the
 * two publish the same text except where the input already carries a literal marker, or where two copies
 * of the key overlap each other. No captured endpoint body differs for any key.
 */
function redact(stripped: string, needle: string): string {
  let out = "";
  for (let at = 0; at < stripped.length;) {
    let end = spanEnd(stripped, at, needle);
    if (end < 0) {
      out += stripped[at];
      at++;
      continue;
    }
    // Every span starting inside the one this position opens joins it, so a span never leaves a key's
    // own tail, or half a marker, standing past its end.
    for (let inside = at + 1; inside < end; inside++) end = Math.max(end, spanEnd(stripped, inside, needle));
    out += REDACTED;
    at = end;
  }
  return out;
}

/** Where the span opening at `at` ends - a copy of the key, or of the marker - or -1 when none opens. */
function spanEnd(text: string, at: number, needle: string): number {
  let end = -1;
  if (text.startsWith(REDACTED, at)) end = at + REDACTED.length;
  if (text.startsWith(needle, at)) end = Math.max(end, at + needle.length);
  return end;
}
