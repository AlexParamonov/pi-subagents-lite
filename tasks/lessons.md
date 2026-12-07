# Lessons Learned

> Keep only reusable lessons that measurably improve future work.

## Ingest

Append new `## <name> (<detail>) - YYYY-MM-DD` entries; triage may regroup them.

## Evidence and tests

- Reproduce the reported input and surface verbatim before scoping a fix; when a dependency's behaviour matters, read its implementation.
- Test through the public seam that produces the user-visible result, and assert effects at their destination (raw wire data, drained queue, persisted transcript, painted frame), not an intermediate queue or returned value.
- Pin behaviour, not copy, CSS, private methods, or fixture shape. Assert exact complete output when order or state matters.
- A test must distinguish the relevant cases: include boundary and near-miss values, multiple items for plural claims, and inputs that make competing sources disagree. To prove a trigger, keep competing triggers inactive; to prove a transition, exercise both sides in the real event order.
- Prove a guard by mutating or removing it and checking the expected test fails; green tests alone prove nothing. Proving a test redundant needs the same proof: delete it, mutate the rule it covered, check a surviving test fails. Deleting the last test for a rule can orphan the only fixture that called it.
- When several tests replay the same event-producing input, assert the exact complete event sequence once, with every channel and payload present; keep separate tests only when they exercise distinct inputs or transitions.
- Derive fixtures from production builders and platform behaviour. Handcraft only intentional edge shapes; keep mocks faithful to dependency edge cases.
- Vendor another repository's fixture verbatim, keep it out of the formatter, substitute its placeholders explicitly and pin the shape at load, so a re-vendor fails loudly. Re-vendor by diffing the whole corpus against the named source commit, not only the field its note mentions, and prove byte-identity with `cmp`/hashes: a half-revendored corpus contradicts its own README.
- An assertion whose expected text is read from the same fixture as the rendered text only bites where the client can alter it, so pin the whole rendered item (per-entry bound included), not an id or count.
- A line a renderer builds from optional fields needs an arm per state it renders: a fixture with every field filled leaves the blank-field spelling and the line's own omission unpinned, and deleting the whole line stays green.
- When changing a contract or presentation, grep all callers and committed pins, then update them in the same change.
- `vp test run` transpiles without typechecking, so a test that hands a seam the wrong shape (a fixture's frame *string* where a parsed object is expected) fails as a silent no-op that reads like a missing feature. Feed test input through the seam's own parser and run `vp check` after editing tests.
- Compare base and changed behaviour over the real input set before claiming a path is unchanged. Report mutation runs by their `FAIL` lines.
- For timing tests, await meaningful milestones instead of polling or advancing clocks before work is scheduled. Restore fake timers in `afterEach`.
- A suite's speed floor is the waits it takes on faith, not the code's speed: `vi.waitFor`'s 50ms default interval paces every poll, and a production pause a test merely observes (the client's `RECONNECT_DELAY_MS`) runs for real. Poll through one helper at a 1ms interval, and put a pause the code owns under the test's clock (`clockedLoopback` plus a driver that yields to the real socket before each clock step, because a virtual clock delivers no socket).
- Measure per test with `--reporter=json`: one 1s test hides inside a fast file, and the same test costs 2x under parallel workers. A file's first test pays its worker's module load (the extension's whole import graph), so the slowest test of a file is often unrelated to what it asserts; compare per-test times across files before chasing one number.
- Never report a timing from one run: background load moves a vitest number more than most optimisations do. Take three-plus runs alternating baseline and changed (`A B A B A B`) so drift hits both sides, quote the median or best, name what else was running, and build a baseline copy (`git archive <commit> | tar -x`, symlink `node_modules`) when the comparison commit is not the working tree.
- `isolate: false` in `vite.config.ts` is a dead end here: workers share module state and 245-288 tests fail, a count that moves between runs. Its better wall time comes from ~9% of tests aborting early, so judge it by the failures, not the timing.

## Boundaries, data, and lifecycle

- Validate the assembled value at the boundary that acts on it; preserve invalid, omitted, and explicitly declared values until that boundary decides.
- Accept a response only on the status its contract names, and require every field a report reads from it: an optional field degrades into a rendered blank that looks like an answer. Where the counterpart answers absence for a value the request did not select, judge completeness against the request, not the body alone.
- In layered config, invalid values must not collapse into absence and inherit a fallback. Enforce constraints at every entry point and warn only where the validating layer has evidence.
- Put guards on the authoritative state transition, not correlated text, callbacks, or a write that can later be bypassed; derive context-dependent values at read time. Keep one effective guard per invariant and make it probeable: before adding another, check whether an existing one already owns it.
- Sanitize untrusted text before terminal painting; for text that can carry a secret, redact before truncating, normalize the secret and the candidate text the same way, and inspect every output carrier.
- Where published text can cross a redaction rule more than once, make the rule a fixpoint and keep the replacement marker out of the substitution's reach: the secret may be a substring of the marker, may start inside a span the scan skips, and an empty needle matches at every position, so the scan must advance on every step.
- State a redaction residual as the measured class of secrets the published text can re-spell itself, enumerated exhaustively over a small alphabet, then check what forces that scope. If it is your own constant (a marker spelled in bytes the secret alphabet admits), exclude that class where the secret is admitted instead of shipping the scoped property as a ceiling. A prose absolute ("no key byte survives outside the marker") is what hid this gap, and a doc-comment claim about an untested arm is not a guarantee.
- Never index object-literal maps with external keys; use `Object.hasOwn`, `Map`, or explicit comparisons.
- Keep model-hidden data outside model-visible tool results and persisted transcript fields; `details` is persisted and is not private.
- Claim ownership before the first asynchronous operation that can outlive the caller. Release it on every settlement and synchronous setup failure; do not treat read failures as authoritative terminal states.
- Route all lifecycle triggers through one settlement path. Every end-of-connection trigger must resolve pending work, and cancellation tests should verify abort reaches the transport.
- Register teardown-visible state, callback state included, before the first callback or `await` that can reach it.
- A fire-and-forget promise still needs observable failure handling. Catch at event-listener boundaries and remove tracked work on either fulfillment or rejection.
- Render a producer's value as the subject its own record names it about. An engine's edge `condition_result` is the authored predicate's boolean, so spelling it `gate = true` claims a verdict about the gate node the frame never carried: on a `gate_failed` edge it is true *because* that verdict was false. Carry the predicate beside the boolean and attribute it to the predicate; where a frame names no predicate, state no verdict.
- A key one request body strips as client-owned must be stripped at every depth that body carries the same shape, because a nested copy is neither validated nor routed by the code that owns the root's copy. Extract the strip into one helper that each depth calls, and let the fixture declare the key in every file it writes so an exact-body assertion proves absence at each depth rather than at the root alone.

## UI, rendering, and caches

- Derive a hit target from the frame actually painted; unrendered rows have no target. Test real input handlers and the rendered result.
- Treat each surface as its own contract. A sibling surface's test does not cover it; pin each state mapping where it is rendered.
- Carry presentation choices and produced rows through the layout plan instead of reclassifying later. Let the produced rows determine whether a section paints and where spacing belongs.
- Measure available width from the variable row's remaining space, using visible width rather than character count. Test wrapping and truncation at real render widths.
- Preserve platform formatter dispatch, constants, separators, and generic fallbacks from the dependency's actual implementation. Mirror them in one shared path and test both wrapped and untruncated output.
- Cache only stable work, at the grouping boundary that owns it: an overlay's `render()` runs per frame, so O(all text) work belongs behind a correctly keyed cache. Cache keys must cover everything painted; pin invalidation and measure expensive calls on an unchanged frame.
- Identify which component owns row fill and colour before changing rendering. Pin theme roles, not escape bytes; padded rows need a recording theme rather than inline markers.
- Tell model text from tool activity until the row is painted, and render each model reply as a Markdown document of its own: a body joined into one document lets an open fence or list swallow the tool line beside it. A source with no session behind it contributes the conversation's own entry shapes (a turn's text and call blocks, a marker row) rather than a parallel body renderer, so the reader's grouping, fold and Markdown rules apply once; a renderer that only *looks* like the shared one drifts the first time the shared rules grow.
- Keep list state tied to live item identity when rows can change. Submenus need rebuild callbacks; SettingsList supports toggles, submenus, separators, and static display, not multi-step dialogs.
- A user-visible hint must use the resolved binding and disappear when unbound. Width fallback ladders must include a rung that renders nothing.
- An overlay owns the whole terminal height: hold nothing back for the surface it covers, but still subtract its own chrome, because a frame taller than the terminal loses its last composited line. A shared geometry helper is not the promise, each consumer's own chrome count is, so pin the painted frame's height against the terminal at every consumer of the helper and below the height where content rows run out: a test that slices the frame by fixed offsets keeps passing when a restyle adds a chrome row and pushes the footer off screen. State a scroll fixture's terminal height in the fixture, so it does not encode a production height rule.
- When an event legitimately recurs, the display unit is the occurrence, not the subject's identity: resetting state keyed by the subject erases the earlier occurrence's rows and re-parents the new ones above the marker that sits between them. Give every occurrence its own ordered slot, and let only what an occurrence itself reports decide "this is a new one", so traffic that outran the first still folds into it. Colour and grouping then follow the slot walked in order, never the subject's latest state.
- Group a composed run's rows by the address its frames carry, never by adjacency, and leave a row naming no node unattributed when more than one scope could own it: guessing from the nearest row labels a child's words as its caller's. A section forms only from the frames carrying that identity, so a fixture needs the enclosing call's own frame and each inner node's dispatch frame, or the test quietly asserts against flat rows.

## Pi and dependency contracts

- Import `Type`/`TSchema` from host-owned `typebox` and `Check` from `typebox/value`; do not bundle `@sinclair/typebox`.
- Read the implementation behind dependency members, not just their declared type. Model fakes on real behaviour and verify important lifecycle contracts against a real session.
- `AgentSession.dispose()` does not emit `session_shutdown`; pi settles the active turn before shutdown. Pin those events separately to prevent duplicate stop or dead-session publication.
- `deliverAs: "steer"` only applies while the session is streaming, and lands in pi's Esc-clearable queue; while idle the same call starts nothing unless `triggerTurn: true`. For durable busy-session notifications use `sendCustomMessage` with `triggerTurn: false` and no `deliverAs` (pi appends it at the turn's end); test the saved entry and the next provider request with a real session.
- `sendMessage` is fire-and-forget: say “submitted” unless delivery is acknowledged. Remove temporary `turn_end` handlers after use: pi only dispatches that boundary, and builds its context, while a handler is registered.
- `appendSystemPrompt` precedes later project context, skills, and cwd sections. Put tool-specific guidance in the tool description/schema, not conditional prompt text.
- `pi.registerTool` replaces by name and refreshes tools; it has no unregister operation. Tool toggles therefore require restart; pin registered names and schema changes.
- Reuse host-owned helpers and dependency exports only when their built declarations publish them. Keep shared mocks aligned with the real module surface (`vi.importActual` plus targeted overrides).
- In this project's tests, `pi.events` is a guarded facade; callbacks that wait on tracked promises must remove entries on both settlement outcomes.
- Resolve resources through the host's resolver rather than a rescanned list of locations. The host carries package contributions, settings filters, and project trust, and a rescan silently drops all three; adopt the host's precedence for name collisions instead of keeping a local order.
- Delete a mechanism's description with the mechanism. Model-facing text that enumerates removed locations sends the model to look where nothing lives, and no test catches stale prose.
- A subagent's account of its own system prompt is not evidence. Read the assembled prompt (`session.systemPrompt`) or spawn a real session: a self-report once claimed a whole prompt section was absent while it was present.
- Pi's `DefaultResourceLoader.reload()` runs `packageManager.resolve()` before `noSkills`, `additionalSkillPaths` and `skillsOverride` act on its output, and its `resolve()` installs missing sources while our `loadAllSkills` skips them. Measure resolution counts by wrapping `DefaultPackageManager.prototype.resolve` in a real spawn, and count the seam, not the call site you were told about.
- Pi's `Markdown` probes `defaultTextStyle.color` with a `\u0000` sentinel to learn its escape prefix, and colours a paragraph before wrapping it. A test theme that records colour calls must ignore calls painting no character, and expect one call per text run rather than per painted row.
- Pi's `ToolCall.arguments` is a required object, so a fixture that omits it invents a state no session produces, and the code cannot tell that omission from a caller that genuinely declares no arguments (a Workflow run names a call and nothing else). Model the required field in session fixtures, and give the no-arguments state its own arm and its own test.
- A frame's arrival channel, not just its payload, is part of the contract: a durable journaled event is proven on a connection by its replay bytes, and whether the server also broadcasts it live is a separate claim. Say which of the two a capture supports before treating a display as live evidence.
- Copy Pi's resource-discovery convention as `workflow-discovery.ts` does: project `.pi` is cwd-only, project `.agents` walks ancestors to the repository root, global `.pi` comes from `getAgentDir()` (deriving it from `HOME` silently ignores `PI_CODING_AGENT_DIR`), global `.agents` comes from home; first loaded wins a name collision.

## Project configuration and workflow

- New settings require a full plumbing audit: type, default, resolution/setter/sync, keys, internal defaults, clear/reset behaviour, docs, and tests for absent versus explicit values.
- When adding a spawn entry point, route validation, trust checks, discovery, and warnings through the shared prelude. Accept `unknown` at shared ingress when callers are untrusted.
- A `vi.mock` factory that hand-lists exports duplicates the module contract and silently misses an export a src path already calls, until a new test reaches that path. Spread the real module (`vi.importActual`) and override only the needed stubs; search old names on renames; where the guarantee is "resolved once", pin the call count.
