/**
 * usage.test.ts — Tests for usage tracking utilities.
 */

import { describe, it, expect, vi } from "vite-plus/test";
import {
  type LifetimeUsage,
  type SessionLike,
  addUsage,
  getLifetimeTotal,
  getSessionContextPercent,
  formatTokens,
  formatCost,
} from "../../src/agents/usage.js";

/* ------------------------------------------------------------------ */
/*  addUsage — cost accumulation                                       */
/* ------------------------------------------------------------------ */

describe("addUsage", () => {
  it("accumulates cost into target", () => {
    const target: LifetimeUsage = { input: 100, output: 50, cacheWrite: 10, cost: 5 };
    addUsage(target, { input: 10, output: 5, cacheWrite: 1, cost: 2 });
    expect(target).toEqual({ input: 110, output: 55, cacheWrite: 11, cost: 7 });
  });

  it("handles zero cost delta", () => {
    const target: LifetimeUsage = { input: 100, output: 50, cacheWrite: 10, cost: 5 };
    addUsage(target, { input: 10, output: 5, cacheWrite: 1, cost: 0 });
    expect(target.cost).toBe(5);
  });

  it("accumulates multiple deltas", () => {
    const target: LifetimeUsage = { input: 0, output: 0, cacheWrite: 0, cost: 0 };
    addUsage(target, { input: 100, output: 50, cacheWrite: 10, cost: 2.5 });
    addUsage(target, { input: 200, output: 100, cacheWrite: 20, cost: 5.0 });
    addUsage(target, { input: 50, output: 25, cacheWrite: 5, cost: 1.25 });
    expect(target).toEqual({ input: 350, output: 175, cacheWrite: 35, cost: 8.75 });
  });
});

/* ------------------------------------------------------------------ */
/*  getLifetimeTotal — returns input + output only                        */
/* ------------------------------------------------------------------ */

describe("getLifetimeTotal", () => {
  it("returns sum of input + output only (no cacheWrite, no cost)", () => {
    const u: LifetimeUsage = { input: 100, output: 50, cacheWrite: 10, cost: 5 };
    // 100 + 50 = 150
    expect(getLifetimeTotal(u)).toBe(150);
  });

  it("returns 0 for undefined", () => {
    expect(getLifetimeTotal(undefined)).toBe(0);
  });

  it("returns 0 when input and output are 0", () => {
    const u: LifetimeUsage = { input: 0, output: 0, cacheWrite: 99, cost: 99 };
    expect(getLifetimeTotal(u)).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/*  getSessionContextPercent — direct context usage with legacy fallback */
/* ------------------------------------------------------------------ */

describe("getSessionContextPercent", () => {
  const legacyStats: ReturnType<SessionLike["getSessionStats"]> = {
    tokens: { input: 100, output: 50, cacheWrite: 10 },
    contextUsage: { percent: 75 },
  };

  it("prefers the direct getter without computing session stats", () => {
    const getSessionStats = vi.fn<SessionLike["getSessionStats"]>(() => legacyStats);
    const getContextUsage = vi.fn<NonNullable<SessionLike["getContextUsage"]>>(() => ({ percent: 25 }));

    expect(getSessionContextPercent({ getSessionStats, getContextUsage })).toBe(25);
    expect(getContextUsage).toHaveBeenCalledOnce();
    expect(getSessionStats).not.toHaveBeenCalled();
  });

  it("preserves the direct getter's session binding and reads fresh values", () => {
    const session = {
      percent: 0,
      getSessionStats: vi.fn<SessionLike["getSessionStats"]>(() => legacyStats),
      getContextUsage() {
        return { percent: this.percent };
      },
    };

    expect(getSessionContextPercent(session)).toBe(0);
    session.percent = 50;
    expect(getSessionContextPercent(session)).toBe(50);
    expect(session.getSessionStats).not.toHaveBeenCalled();
  });

  it.each([undefined, { percent: null }])(
    "returns null for unavailable direct usage (%j) without falling back",
    (usage) => {
      const getSessionStats = vi.fn<SessionLike["getSessionStats"]>(() => legacyStats);
      const getContextUsage = vi.fn<NonNullable<SessionLike["getContextUsage"]>>(() => usage);

      expect(getSessionContextPercent({ getSessionStats, getContextUsage })).toBeNull();
      expect(getContextUsage).toHaveBeenCalledOnce();
      expect(getSessionStats).not.toHaveBeenCalled();
    },
  );

  it("returns null when the direct getter throws without falling back", () => {
    const getSessionStats = vi.fn<SessionLike["getSessionStats"]>(() => legacyStats);
    const getContextUsage = vi.fn<NonNullable<SessionLike["getContextUsage"]>>(() => {
      throw new Error("Context usage unavailable");
    });

    expect(getSessionContextPercent({ getSessionStats, getContextUsage })).toBeNull();
    expect(getSessionStats).not.toHaveBeenCalled();
  });

  it("falls back to legacy stats with the session binding intact", () => {
    const session = {
      percent: 0,
      getSessionStats() {
        return { ...legacyStats, contextUsage: { percent: this.percent } };
      },
    };

    expect(getSessionContextPercent(session)).toBe(0);
    session.percent = 40;
    expect(getSessionContextPercent(session)).toBe(40);
  });

  it.each([undefined, { percent: null }])("returns null for unavailable legacy usage (%j)", (contextUsage) => {
    const session: SessionLike = {
      getSessionStats: () => ({ ...legacyStats, contextUsage }),
    };

    expect(getSessionContextPercent(session)).toBeNull();
  });

  it("returns null for an undefined session", () => {
    expect(getSessionContextPercent(undefined)).toBeNull();
  });

  it("returns null when legacy stats throw", () => {
    const session: SessionLike = {
      getSessionStats() {
        throw new Error("Session stats unavailable");
      },
    };

    expect(getSessionContextPercent(session)).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/*  formatTokens — compact token formatting                            */
/* ------------------------------------------------------------------ */

describe("formatTokens", () => {
  it.each([
    [0, false, "0"],
    [500, false, "500"],
    [999, false, "999"],
    [1000, false, "1.0k"],
    [12300, false, "12.3k"],
    [100500, false, "100.5k"],
    [1_000_000, false, "1.0M"],
    [1_200_000, false, "1.2M"],
    [12_345_678, false, "12.3M"],
    [1234, false, "1.2k"],
    [999, true, "999"],
    [12300, true, "12k"],
    [12500, true, "13k"],
    [1_200_000, true, "1.2M"],
  ])("formats %i (compact=%s) as %s", (value, compact, expected) => {
    expect(formatTokens(value, compact)).toBe(expected);
  });
});

/* ------------------------------------------------------------------ */
/*  formatCost — dollar formatting                                   */
/* ------------------------------------------------------------------ */

describe("formatCost", () => {
  it.each([
    [0, "$0.00"],
    [0.008, "$0.01"],
    [1.23, "$1.23"],
    [0.01, "$0.01"],
    [12.345, "$12.35"],
    [0.001, "$0.00"],
  ])("formats %d as %s", (cost, expected) => {
    expect(formatCost(cost)).toBe(expected);
  });
});
