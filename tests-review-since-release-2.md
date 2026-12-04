Status: APPROVED

## Files reviewed

Changed tests:

- `test/agents/agent-manager-watchdog.test.ts`
- `test/agents/agent-types-resolver.test.ts`
- `test/agents/build-agent-details.test.ts`
- `test/agents/child-announcements.test.ts`
- `test/agents/package-name-matching.test.ts`
- `test/agents/tool-execution.test.ts`
- `test/ui/conversation-viewer-compact.test.ts`
- `test/ui/conversation-viewer.test.ts`
- `test/ui/menu/menu-running-agents.test.ts`
- `test/ui/renderer.test.ts`
- `tasks/lessons.md`

Related surviving coverage and contracts:

- `test/ui/renderer-result-rows.test.ts`
- `test/ui/pi-call-line.test.ts`
- `test/ui/menu/menu-running-agents-navigation.test.ts`
- `src/ui/overlay.ts`
- `src/ui/conversation-viewer.ts`
- `src/ui/menu/menu-running-agents.ts`
- `src/record-result.ts`
- `src/agents/child-announcements.ts`
- `src/agents/agent-manager.ts`
- `src/agents/agent-types.ts`
- `src/agents/agent-runner.ts`

Maintenance commits reviewed: `17177ca`, `730aa3d`, `3698bd8`, and the follow-up `14cb4c9`.

## Findings

None.

## Evidence

The prior review's overlay-height coverage gap is fixed by `14cb4c9`. The `ConversationViewer` now asserts frame height at 40, 12, and chrome-only 7 rows; the text viewer asserts 28, 6, and chrome-only 5 rows, and verifies its footer remains in-frame at 6 rows. These exercise the shared overlay-height contract on both consumers.

The other trims preserve the relevant behavior pins in combined or consumer-level tests: child lifecycle payloads are asserted as exact ordered sequences both with and without a bound event; the watchdog test still reaches the automatic interval and checks the stopped state, reason, and abort signal; background launch details are asserted from the tool result; renderer result rows and call-line formatting retain terminal-width, expansion, and untrusted-text coverage. The remaining menu navigation test still checks separator skipping and selecting the bulk action.

The reviewed maintenance commits change tests and a reusable lesson only. `git diff $(git merge-base HEAD origin/main)..HEAD -- src` is empty, so this group introduces neither production behavior changes nor test-only production hooks. `vp check` passed formatting, lint, and type checks; `vp test run` passed all 133 files and 2,956 tests.

Missing evidence: no separate issue or acceptance document was supplied; the review used the caller's stated preservation, testability, and scope criteria.

Cuts: The deleted duplicate, implementation-coupled, and presentation-only assertions do not need to return; retain the compact behavior tests and the restored per-overlay frame-height pins.
