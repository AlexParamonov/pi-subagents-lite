import { describe, expect, it } from "vite-plus/test";
import { getStatusNote, formatStopReason, formatWatchdogSummary } from "../src/status-note.js";
import type { AgentLifecycle } from "../src/types.js";

/** Fixture lifecycle; tests override only the fields they vary. */
function lifecycle(overrides: Partial<AgentLifecycle> = {}): AgentLifecycle {
  return { status: "stopped", startedAt: 0, started: true, ...overrides };
}

describe("getStatusNote", () => {
  it("returns empty string for status without a note", () => {
    expect(getStatusNote(lifecycle({ status: "completed" }))).toBe("");
  });

  it("names the stop initiator, defaulting to the agent", () => {
    expect(getStatusNote(lifecycle({ stoppedBy: "user" }))).toMatch(/STOPPED BY THE USER/);
    expect(getStatusNote(lifecycle({ stoppedBy: "agent" }))).toMatch(/STOPPED BY YOU/);
    expect(getStatusNote(lifecycle())).toMatch(/STOPPED BY YOU/);
  });
});

describe("formatStopReason", () => {
  it("identifies a tool-timeout kill with the tool name and elapsed duration", () => {
    const reason = formatStopReason(
      lifecycle({ stoppedBy: "watchdog", stopDetail: { kind: "tool", toolName: "bash", elapsedMs: 46 * 60_000 } }),
    );
    expect(reason).toBe("STOPPED BY WATCHDOG — tool bash exceeded 46m");
  });

  it("identifies an idle-timeout kill", () => {
    const reason = formatStopReason(
      lifecycle({ stoppedBy: "watchdog", stopDetail: { kind: "idle", elapsedMs: 46 * 60_000 } }),
    );
    expect(reason).toBe("STOPPED BY WATCHDOG — no activity for longer than the idle timeout");
  });

  it("returns undefined for non-watchdog stops and non-stopped statuses", () => {
    expect(formatStopReason(lifecycle({ stoppedBy: "user" }))).toBeUndefined();
    expect(formatStopReason(lifecycle({ stoppedBy: "agent" }))).toBeUndefined();
    expect(formatStopReason(lifecycle({ status: "completed", stoppedBy: "watchdog" }))).toBeUndefined();
  });
});

describe("getStatusNote — watchdog", () => {
  it("surfaces the watchdog reason with tool name for tool kills", () => {
    const note = getStatusNote(
      lifecycle({ stoppedBy: "watchdog", stopDetail: { kind: "tool", toolName: "bash", elapsedMs: 45 * 60_000 } }),
    );
    expect(note).toBe(" (STOPPED BY WATCHDOG — tool bash exceeded 45m)");
  });

  it("falls back to the generic watchdog note when no detail is recorded", () => {
    expect(getStatusNote(lifecycle({ stoppedBy: "watchdog" }))).toBe(
      " (STOPPED BY WATCHDOG — no activity for longer than the idle timeout)",
    );
  });
});

describe("formatWatchdogSummary", () => {
  it("renders a compact tool-kill summary for the widget", () => {
    expect(
      formatWatchdogSummary(
        lifecycle({ stoppedBy: "watchdog", stopDetail: { kind: "tool", toolName: "bash", elapsedMs: 45 * 60_000 } }),
      ),
    ).toBe("watchdog: bash >45m");
  });

  it("renders a compact idle-kill summary for the widget", () => {
    expect(
      formatWatchdogSummary(lifecycle({ stoppedBy: "watchdog", stopDetail: { kind: "idle", elapsedMs: 0 } })),
    ).toBe("watchdog: idle");
  });

  it("returns undefined for non-watchdog stops", () => {
    expect(formatWatchdogSummary(lifecycle({ stoppedBy: "user" }))).toBeUndefined();
  });
});

describe("getStatusNote — never-started stopped records", () => {
  it("reports a never-started stop as not attempted, and a started one as partial output", () => {
    for (const stoppedBy of ["user", "agent", "watchdog"] as const) {
      const note = getStatusNote(lifecycle({ stoppedBy, started: false }));
      expect(note).toContain("before the agent started");
      expect(note).toContain("NOT attempted");
      expect(note).not.toContain("output is partial");
    }

    const started = getStatusNote(lifecycle({ stoppedBy: "user" }));
    expect(started).toContain("before completion");
    expect(started).toContain("output is partial");
  });
});
