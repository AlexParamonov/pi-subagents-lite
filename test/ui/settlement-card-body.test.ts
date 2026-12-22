/**
 * settlement-card-body.test.ts — the settlement card, rendered by the real pi-tui.
 *
 * A settlement message is the surface an Agent or Workflow run's answer reaches the parent through
 * whenever no tool call is left waiting: a background launch, a foreground menu spawn, or a run that
 * handed the call back. Its expanded answer is the run's final reply, so it reads as the Markdown the
 * run wrote, after the terminal controls untrusted text may carry are stripped.
 */

import { describe, it, expect } from "vite-plus/test";
import { defaultTheme } from "../mock-utils.js";
import { renderSubagentResult } from "../../src/ui/renderer.js";

const WIDTH = 60;
const ENVELOPE = '[Subagent "builder" a1b2c3d4 completed. The user did not write it.]';

/** The card's rows for a settlement message, trimmed of their trailing fill. */
function card(body: string): string {
  const component = renderSubagentResult(
    {
      content: `${ENVELOPE}\n\n${body}`,
      details: { type: "builder", status: "completed", description: "audit the diff", turnCount: 3 },
    },
    { expanded: true },
    defaultTheme,
    false,
  );
  return component
    .render(WIDTH)
    .map((line) => line.trimEnd())
    .join("\n");
}

describe("a settlement card's expanded answer", () => {
  it.each([
    ["**Two findings** and a nit.", "Two findings and a nit.", "**"],
    ["## Findings\n\nSecond paragraph.", "Second paragraph.", "##"],
  ])("renders the Markdown the run wrote rather than its source: %s", (body, text, marker) => {
    const rendered = card(body);

    expect(rendered).toContain(text);
    expect(rendered).not.toContain(marker);
  });

  it("strips terminal control sequences before Markdown parses the answer", () => {
    const rendered = card("**bold**\u001b[31m finding");

    expect(rendered).toContain("bold finding");
    expect(rendered).not.toContain("\u001b");
  });
});
