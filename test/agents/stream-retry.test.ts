/**
 * stream-retry.test.ts — Tests for patching the retry classifier.
 *
 * Verifies that patchRetryClassifier:
 *   - marks transient transport errors as retryable
 *   - marks quota errors as retryable
 *   - preserves non-retryable errors
 *   - is a no-op when _isRetryableError is absent
 */

import { describe, it, expect, vi } from "vite-plus/test";
import { patchRetryClassifier } from "../../src/agents/stream-retry.js";

// --- Helpers ---

/** The duck-typed message surface the retry classifier reads (src-internal shape). */
interface RetryMessage {
  stopReason: string;
  errorMessage?: string;
}

/** The retry-classifier slot patchRetryClassifier patches, when present. */
interface MockRetrySession {
  _isRetryableError?: ((message: RetryMessage) => boolean) | string | null;
}

function makeMockSession(originalRetryable: (msg: RetryMessage) => boolean = () => false) {
  return { _isRetryableError: originalRetryable };
}

function msg(opts: { stopReason?: string; errorMessage?: string } = {}): RetryMessage {
  return {
    stopReason: opts.stopReason ?? "end",
    errorMessage: opts.errorMessage,
  };
}

// --- Tests ---

describe("patchRetryClassifier", () => {
  // ── Transient transport errors become retryable ──

  it.each([
    "stream disconnected before completion",
    "stream closed before response.completed",
    "invalid SSE data JSON",
    "stream_read_error: upstream closed the response",
    'Codex error: Post "https://chatgpt.com/backend-api/codex/responses": EOF',
    "Stream DISCONNECTED Before Completion",
  ])("marks %j as retryable", (errorMessage) => {
    const session = makeMockSession(() => false);
    patchRetryClassifier(session);

    expect(session._isRetryableError(msg({ stopReason: "error", errorMessage }))).toBe(true);
  });

  // ── Quota errors become retryable ──

  it("marks 'Allocated quota exceeded' as retryable", () => {
    const session = makeMockSession(() => false);
    patchRetryClassifier(session);

    const m = msg({
      stopReason: "error",
      errorMessage:
        '429: {"message":"Allocated quota exceeded, please increase your quota limit.","code":"insufficient_quota"}',
    });
    expect(session._isRetryableError(m)).toBe(true);
  });

  // ── Non-retryable errors pass through unchanged ──

  it("does not mark auth failure as retryable", () => {
    const session = makeMockSession(() => false);
    patchRetryClassifier(session);

    const m = msg({ stopReason: "error", errorMessage: "authentication failed" });
    expect(session._isRetryableError(m)).toBe(false);
  });

  it("does not mark model not found as retryable", () => {
    const session = makeMockSession(() => false);
    patchRetryClassifier(session);

    const m = msg({ stopReason: "error", errorMessage: "model not found" });
    expect(session._isRetryableError(m)).toBe(false);
  });

  it("does not mark 'upstream closed the response' as retryable (no transport prefix)", () => {
    const session = makeMockSession(() => false);
    patchRetryClassifier(session);

    const m = msg({ stopReason: "error", errorMessage: "upstream closed the response" });
    expect(session._isRetryableError(m)).toBe(false);
  });

  it("does not mark non-error stop reasons as retryable", () => {
    const session = makeMockSession(() => false);
    patchRetryClassifier(session);

    const m = msg({ stopReason: "end", errorMessage: "stream disconnected before completion" });
    expect(session._isRetryableError(m)).toBe(false);
  });

  it("does not mark messages without errorMessage as retryable", () => {
    const session = makeMockSession(() => false);
    patchRetryClassifier(session);

    const m = msg({ stopReason: "error" });
    expect(session._isRetryableError(m)).toBe(false);
  });

  // ── Chains with original classifier ──

  it("preserves original classifier's retryable errors", () => {
    const original = vi.fn((m: RetryMessage) => m.errorMessage === "rate limit exceeded");
    const session = makeMockSession(original);
    patchRetryClassifier(session);

    const m = msg({ stopReason: "error", errorMessage: "rate limit exceeded" });
    expect(session._isRetryableError(m)).toBe(true);
    expect(original).toHaveBeenCalledWith(m);
  });

  it("handles stream-pattern messages without calling original", () => {
    const original = vi.fn(() => false);
    const session = makeMockSession(original);
    patchRetryClassifier(session);

    const m = msg({ stopReason: "error", errorMessage: "stream disconnected before completion" });
    expect(session._isRetryableError(m)).toBe(true);
    expect(original).not.toHaveBeenCalled();
  });

  it("delegates non-matching messages to original", () => {
    const original = vi.fn(() => false);
    const session = makeMockSession(original);
    patchRetryClassifier(session);

    const m = msg({
      stopReason: "error",
      errorMessage: '429: {"message":"Something else","code":"other_error"}',
    });
    session._isRetryableError(m);
    expect(original).toHaveBeenCalledWith(m);
  });

  // ── Defensive: no _isRetryableError ──

  it("is a no-op when _isRetryableError is absent", () => {
    const session: MockRetrySession = {};
    patchRetryClassifier(session);
    expect(session._isRetryableError).toBeUndefined();
  });

  it("is a no-op when _isRetryableError is not a function", () => {
    const session: MockRetrySession = { _isRetryableError: "not a function" };
    patchRetryClassifier(session);
    expect(session._isRetryableError).toBe("not a function");
  });

  it("is a no-op when _isRetryableError is null", () => {
    const session: MockRetrySession = { _isRetryableError: null };
    patchRetryClassifier(session);
    expect(session._isRetryableError).toBeNull();
  });
});
