/**
 * status-line.ts — The finished line's theme-painted status text.
 *
 * A status icon plus the words that follow it, shared by the widget's finished line and the viewer's
 * header. status-note.ts keeps the model-visible notes, so this theme-facing composition lives here.
 */

import { formatWatchdogSummary } from "../status-note.ts";
import type { AgentLifecycle } from "../types.ts";
import { statusIcon } from "./format.ts";
import type { Theme } from "./types.ts";

/** Status icon plus any trailing words, shared by the card's finished line and the viewer's header. */
export function finishedIconAndStatus(
  lifecycle: AgentLifecycle,
  error: string | undefined,
  theme: Theme,
  agentType?: string,
): { icon: string; statusText: string } {
  const icon = statusIcon(lifecycle.status, theme, agentType);
  switch (lifecycle.status) {
    case "completed":
    case "running":
    case "queued":
      return { icon, statusText: "" };
    case "turn_limited":
      return { icon, statusText: theme.fg("warning", " (turn limit)") };
    case "stopped": {
      const summary = formatWatchdogSummary(lifecycle);
      return {
        icon,
        statusText: summary ? theme.fg("dim", ` stopped (${summary})`) : theme.fg("dim", " stopped"),
      };
    }
    case "error": {
      const errMsg = error ? `: ${error.slice(0, 60)}` : "";
      return { icon, statusText: theme.fg("error", ` error${errMsg}`) };
    }
    default:
      // aborted
      return { icon, statusText: theme.fg("warning", " aborted") };
  }
}
