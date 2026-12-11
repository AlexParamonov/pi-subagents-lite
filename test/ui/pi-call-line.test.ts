/**
 * pi-call-line.test.ts — the viewer's mirror of pi's own call-line form, at its real decisions:
 * the collapsed preview limit, curated rows, invalid arguments, and terminal-control stripping.
 */

import { describe, it, expect } from "vite-plus/test";
import type { Theme } from "../../src/ui/types.js";
import { expectNoTerminalControls } from "../fixtures.js";
import { formatCallLine } from "../../src/ui/pi-call-line.js";

const theme: Theme = {
  fg: (color: string, text: string) => `[${color}:${text}]`,
  bg: (_color: string, text: string) => text,
  bold: (text: string) => `*${text}*`,
  italic: (text: string) => text,
};

function line(name: string, args?: Record<string, unknown>, timing?: string): string {
  return formatCallLine(name, args, theme, false, timing);
}

function expandedLine(name: string, args?: Record<string, unknown>): string {
  return formatCallLine(name, args, theme, true);
}

describe("pi call line", () => {
  // pi's COLLAPSED_ARGS_CHARS = 100 counts the joined pairs, so 92 values fill it exactly and 93 pass it.
  const wholePreview = "y".repeat(92);
  const pastPreview = "y".repeat(93);

  it("shows a generic preview of exactly 100 pairs characters whole", () => {
    expect(line("mcp__search", { query: wholePreview })).toBe(
      `[toolTitle:*mcp__search*] [muted:query="${wholePreview}"]`,
    );
  });

  it("cuts a generic preview one pair character past 100 to exactly 100 characters", () => {
    expect(line("mcp__search", { query: pastPreview })).toBe(
      `[toolTitle:*mcp__search*] [muted:query="${"y".repeat(90)}...]`,
    );
  });

  it("shows the whole generic arguments of an expanded call, past the collapsed limit", () => {
    expect(expandedLine("mcp__search", { query: pastPreview })).toBe(
      `[toolTitle:*mcp__search*] [muted:query="${pastPreview}"]`,
    );
  });

  it("never applies the collapsed preview limit to a curated row", () => {
    const long = "d".repeat(300);
    const rows: Array<[string, Record<string, unknown>]> = [
      ["bash", { command: long }],
      ["powershell", { command: long }],
      ["read", { path: long }],
      ["write", { path: long, content: "one" }],
      ["edit", { path: long, oldText: "a", newText: "b" }],
      ["grep", { pattern: long, path: long }],
      ["find", { pattern: long, path: long }],
      ["ls", { path: long }],
    ];

    for (const [name, args] of rows) {
      expect(line(name, args)).toContain(long);
    }
  });

  it("shows pi's markers for a path that is not a string or is empty", () => {
    expect(line("read", { path: 7 })).toBe("[toolTitle:*read*] [error:[invalid arg]]");
    expect(line("read", { path: "" })).toBe("[toolTitle:*read*] [toolOutput:...]");
    expect(line("read", {})).toBe("[toolTitle:*read*] [toolOutput:...]");
  });

  it("shows only the name for a call whose caller declared no arguments at all", () => {
    // A Workflow run names a call and nothing beside it, so nothing stands where an argument would.
    expect(line("read")).toBe("[toolTitle:*read*]");
    expect(line("bash")).toBe("[toolTitle:*bash*]");
    expect(line("grep")).toBe("[toolTitle:*grep*]");
  });

  // Tool arguments are model- and MCP-produced text. Every position a row shows is a carrier, so
  // each one is pinned: the ABC below is what the hostile string is once its sequences are gone.
  it("strips terminal controls from every argument position a row shows", () => {
    const hostile = "A\u009b?1049hB\u001b]0;title\u0007C";
    const counted = "5\u001b]0;t\u00077";

    expect(line("read", { path: hostile })).toBe("[toolTitle:*read*] [accent:ABC]");
    expect(line("write", { path: hostile, content: "one\ntwo" })).toBe(
      "[toolTitle:*write*] [accent:ABC][muted: (2 lines)]",
    );
    expect(line("edit", { path: hostile, oldText: "a", newText: "b" })).toBe(
      "[toolTitle:*edit*] [accent:ABC][muted: (1 edit)]",
    );
    expect(line("ls", { path: hostile, limit: counted })).toBe("[toolTitle:*ls*] [accent:ABC][toolOutput: (limit 57)]");
    expect(line("grep", { pattern: hostile, path: hostile, glob: hostile, limit: counted })).toBe(
      "[toolTitle:*grep*] [accent:/ABC/][toolOutput: in ABC][toolOutput: (ABC)][toolOutput: limit 57]",
    );
    expect(line("find", { pattern: hostile, path: hostile, limit: counted })).toBe(
      "[toolTitle:*find*] [accent:ABC][toolOutput: in ABC][toolOutput: (limit 57)]",
    );
    expect(line("bash", { command: hostile, timeout: counted })).toBe("[toolTitle:*$ ABC*][muted: (timeout 57s)]");
    // JSON.stringify escapes C0 but hands the 8-bit CSI on to plainText untouched, so the generic
    // row is pinned with that form: pi's own `key=${JSON.stringify(value)}` stays visible around it.
    expect(line("uniq\u009b31mtool", { "pa\u009b?1049hth": "A\u009b?1049hB" })).toBe(
      '[toolTitle:*uniqtool*] [muted:path="AB"]',
    );

    expectNoTerminalControls([
      line("bash", { command: hostile, timeout: counted }),
      line("grep", { pattern: hostile, path: hostile, glob: hostile, limit: counted }),
      line("uniq\u009b31mtool", { "pa\u009b?1049hth": hostile }),
    ]);
  });
});
