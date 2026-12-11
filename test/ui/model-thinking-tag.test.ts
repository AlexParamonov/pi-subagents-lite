/**
 * model-thinking-tag.test.ts — the widget model/thinking tag and the card's name label.
 */

import { describe, it, expect } from "vite-plus/test";
import type { Theme } from "../../src/ui/types.js";
import { buildModelThinkingTag } from "../../src/ui/format.js";
import { agentNameLabel } from "../../src/ui/renderer.js";
import { buildAgentDetails } from "../../src/record-result.js";
import { makeAgentRecord } from "../fixtures.js";

const theme: Theme = {
  fg: (_c: string, t: string) => t,
  bg: (_c: string, t: string) => t,
  bold: (t: string) => t,
};

describe("buildModelThinkingTag", () => {
  it.each([
    // Each toggle drops only its own part; the middle dot joins what is left.
    ["haiku", "medium", { showModel: true, showThinking: true }, "(haiku • medium)"],
    ["haiku", "low", { showModel: false, showThinking: true }, "(low)"],
    ["haiku", "low", { showModel: true, showThinking: false }, "(haiku)"],
    ["haiku", "low", { showModel: false, showThinking: false }, ""],
    ["haiku", undefined, { showModel: false, showThinking: true }, ""],
    [undefined, "high", { showModel: true, showThinking: false }, ""],
  ] as const)("tag(%s, %s, %o) is %s", (model, thinking, visible, expected) => {
    expect(buildModelThinkingTag(model, thinking, visible)).toBe(expected);
  });

  it.each([
    [undefined, undefined],
    ["", ""],
    ["   ", undefined],
  ])("treats blank values as absent: %s / %s", (model, thinking) => {
    expect(buildModelThinkingTag(model, thinking, { showModel: true, showThinking: true })).toBe("");
  });

  it("trims whitespace and keeps every thinking level", () => {
    expect(buildModelThinkingTag("  haiku  ", "  low  ", { showModel: true, showThinking: true })).toBe(
      "(haiku • low)",
    );
    for (const level of ["off", "minimal", "low", "medium", "high", "max"] as const) {
      expect(buildModelThinkingTag(undefined, level, { showModel: true, showThinking: true })).toBe(`(${level})`);
    }
  });
});

describe("agentNameLabel", () => {
  it("names the agent type from the registry", () => {
    expect(agentNameLabel({ type: "builder" }, theme)).toBe("Agent");
  });

  it("shows the model in the configured display style", () => {
    const d = { type: "builder", modelName: "Qwen3.6 27B", modelId: "qwen3-27b" };
    expect(agentNameLabel(d, theme, "id")).toBe("Agent (qwen3-27b)");
    expect(agentNameLabel(d, theme, "name")).toBe("Agent (Qwen3.6 27B)");
  });

  it("names a Workflow run's settlement card by the run, through the real registry", () => {
    const record = makeAgentRecord({
      display: { type: "audit", description: "audit the diff" },
      workflow: { name: "audit", prompt: "audit the diff", remoteId: "wf-1", progress: [] },
    });
    const details = buildAgentDetails(record, { includeStatus: true });

    expect(agentNameLabel(details, theme)).toBe("audit workflow");
  });
});
