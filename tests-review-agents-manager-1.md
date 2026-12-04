Status: NEEDS_REVISION

## Files reviewed

- `test/agents/agent-manager-watchdog.test.ts`
- `test/agents/agent-types-resolver.test.ts`
- `test/agents/child-announcements.test.ts`
- `test/agents/package-name-matching.test.ts`
- `tasks/lessons.md`
- Related production paths: `src/agents/agent-runner.ts`, `src/agents/child-announcements.ts`, `src/agents/session-teardown.ts`, `src/agents/agent-manager.ts`, and `src/agents/agent-types.ts`
- Related tests: `test/agents/agent-runner-abort-setup.test.ts`, `test/agents/session-teardown.test.ts`, and `test/contract/child-session.test.ts`

## IMPORTANT

- **Confidence: 91/100** — `test/agents/child-announcements.test.ts:38`
- The merged lifecycle test now always announces `bound` before `disposed`, removing the last pin for disposal after `created` when binding never succeeds. This is a real setup-failure path: `createAndConfigureSession` publishes `created` before `bindExtensions()`, then calls `disposeChildSession()` in its catch path without publishing `bound`. If disposal were gated on a successful bind, the parent subscriber could retain a child registration after setup failed while the current tests still passed. Keep a focused assertion for `created` followed by `disposed` with no `bound` event; this needs no production hook or production change.

## Evidence

The other deduplications preserve the behavior pins: the watchdog case still drives the real automatic interval and asserts the resulting stop detail and aborted signal; the `ext/none` case asserts the exact visible tool list and both suppressed and unsuppressed warnings; package-name fallback remains covered by the no-`package.json` and malformed-manifest cases. The diff changes tests and the lessons file only; it adds no production test seam or hook.

`vp test run`: 133 test files and 3,080 tests passed. `vp check`: formatting, lint, and type checks passed.

Missing evidence: no issue or acceptance document was supplied; the finding is based on the concrete setup-failure caller path above.

Cuts: The duplicate watchdog, `ext/none`, package fallback, and normal lifecycle assertions do not need separate tests; retain only the missing unbound-disposal behavior pin.
