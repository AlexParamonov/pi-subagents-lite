Status: NEEDS_REVISION

## Files reviewed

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
- Related surviving coverage: `test/ui/renderer-result-rows.test.ts`, `test/ui/pi-call-line.test.ts`, and `test/ui/menu/menu-running-agents-navigation.test.ts`
- Related production contracts: `src/ui/overlay.ts`, `src/ui/conversation-viewer.ts`, and `src/ui/menu/menu-running-agents.ts`
- Maintenance commits reviewed: `17177ca`, `730aa3d`, and `3698bd8`; `4cc31ea` was also read as the prior review.

## IMPORTANT

- **Confidence: 94/100** — `test/ui/conversation-viewer.test.ts:483`, `test/ui/menu/menu-running-agents.test.ts:489`
- The trim deletes the only checks that each overlay's painted frame fits the terminal height. The removed ConversationViewer test checked 40, 12, and chrome-only 7 rows; the removed text-viewer test checked 28, short 6, and chrome-only 5 rows. Both components use `overlayViewportRows`, but no surviving test checks their complete rendered frame lengths against `terminal.rows`; the remaining scroll tests inspect sliced content only. An off-by-one chrome count or an accidental reservation for the covered surface could therefore pass the suite while Pi clips the overlay's footer or bottom border. This is the concrete failure documented by `src/ui/overlay.ts` and the overlay guidance in `tasks/lessons.md`.
- Keep small public-render-seam height checks for both consumers, including a chrome-only terminal size. The removed border, color, and exact-copy assertions do not need to return.

## Evidence

`vp check` passed: formatting, lint, and type checks clean. `vp test run` passed: 133 files and 2,954 tests. The maintenance commits change tests and documentation only; `git diff origin/main..HEAD -- src` is empty, so no production behavior or test-only hook was added. The other reviewed deletions retain coverage through combined event-sequence assertions, exact visible-tool results, foreground result-row tests, the shared call-line tests, and menu navigation/action tests. The child-disposal case raised in the prior review is now covered by the explicit created-then-disposed sequence without a bound event.

Missing evidence: no separate issue or acceptance document was supplied; the frame-fit requirement is explicit in the shared overlay helper and `tasks/lessons.md`.

Cuts: The deleted duplicate and dependency-presentation assertions need not return; retain the compact behavior tests and restore only the per-overlay frame-height pins.
