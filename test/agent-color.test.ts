/**
 * agent-color.test.ts — Tests for agent color resolution and ANSI output.
 */

import { describe, it, expect, beforeEach } from "vite-plus/test";
import { resolveAgentColor, hexToAnsi, agentColorAnsi } from "../src/agent-color.js";
import { registerAgents } from "../src/agents/agent-types.js";
import type { AgentConfig } from "../src/agents/types.js";

const HEX_RE = /^#[0-9A-F]{6}$/;

describe("resolveAgentColor", () => {
  // The documented named colors and palette aliases (README) all resolve.
  it.each([
    "red",
    "blue",
    "green",
    "yellow",
    "purple",
    "orange",
    "pink",
    "cyan",
    "amber",
    "teal",
    "indigo",
    "gold",
    "neon-green",
    "neon-cyan",
    "metallic-blue",
    "violet",
    "rose",
    "lime",
    "gray",
    "grey",
    "fuchsia",
    "slate",
    "navy",
  ])("resolves the documented name '%s'", (name) => {
    expect(resolveAgentColor(name)).toMatch(HEX_RE);
  });

  it("resolves names case-insensitively", () => {
    expect(resolveAgentColor("RED")).toBe("#DC2626");
    expect(resolveAgentColor("Red")).toBe("#DC2626");
  });

  it("returns 6-digit hex unchanged", () => {
    expect(resolveAgentColor("#FF5733")).toBe("#FF5733");
    expect(resolveAgentColor("#aabbcc")).toBe("#aabbcc");
  });

  it("returns undefined for missing or invalid values", () => {
    expect(resolveAgentColor(undefined)).toBeUndefined();
    expect(resolveAgentColor("")).toBeUndefined();
    expect(resolveAgentColor("notacolor")).toBeUndefined();
    expect(resolveAgentColor("#fff")).toBeUndefined();
    expect(resolveAgentColor("FF5733")).toBeUndefined();
    expect(resolveAgentColor("#FF573300")).toBeUndefined();
  });
});

describe("hexToAnsi", () => {
  it("converts hex to 24-bit ANSI foreground escape", () => {
    const result = hexToAnsi("#FF5733");
    expect(result).toBe("\x1b[38;2;255;87;51m");
  });

  it("handles lowercase hex", () => {
    const result = hexToAnsi("#00ff00");
    expect(result).toBe("\x1b[38;2;0;255;0m");
  });

  it("returns empty string for missing or invalid hex", () => {
    expect(hexToAnsi(undefined)).toBe("");
    expect(hexToAnsi("")).toBe("");
    expect(hexToAnsi("#xyz")).toBe("");
  });
});

describe("agentColorAnsi", () => {
  beforeEach(() => {
    registerAgents(
      new Map<string, AgentConfig>([
        ["color-agent", { name: "color-agent", description: "Has color", color: "red", systemPrompt: "" }],
        ["hex-agent", { name: "hex-agent", description: "Has hex color", color: "#FF5733", systemPrompt: "" }],
        ["no-color-agent", { name: "no-color-agent", description: "No color", systemPrompt: "" }],
      ]),
    );
  });

  it("returns ANSI escape for agent with named or hex color", () => {
    expect(agentColorAnsi("color-agent")).toMatch(/^\x1b\[38;2;\d+;\d+;\d+m$/);
    expect(agentColorAnsi("hex-agent")).toMatch(/^\x1b\[38;2;\d+;\d+;\d+m$/);
  });

  it("returns empty string for an agent without a color or an unknown type", () => {
    expect(agentColorAnsi("no-color-agent")).toBe("");
    expect(agentColorAnsi("nonexistent")).toBe("");
    expect(agentColorAnsi(undefined)).toBe("");
    expect(agentColorAnsi("")).toBe("");
  });
});
