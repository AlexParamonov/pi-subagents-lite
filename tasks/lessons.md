# Lessons Learned

> Keep only reusable lessons that measurably improve future work.

## Ingest

Append new `## <name> (<detail>) - YYYY-MM-DD` entries; triage may regroup them.

## Evidence and tests

- Reproduce the reported input and surface verbatim before scoping a fix; inspect the real dependency/API path when its behaviour matters.
- Test through the public seam that produces the user-visible result. Read raw wire data or painted frames for claims about those surfaces.
- Pin behaviour, not copy, CSS, private methods, or fixture shape. Assert exact complete output when order or state matters.
- A test must distinguish the relevant cases: include boundary and near-miss values, multiple items for plural claims, and inputs that make competing sources disagree.
- Prove a guard is effective by mutating or removing it and checking the expected test fails. Green tests alone do not prove coverage.
- Proving a test redundant needs the same proof as a guard: delete the test, mutate the production rule it covered, and check a surviving test fails. Deleting the last test for a rule can also orphan the only fixture that called it.
- When several tests replay the same event-producing input, assert the exact complete event sequence once, with every channel and payload present; keep separate tests only when they exercise distinct inputs or transitions.
- To prove a trigger, keep competing triggers inactive; to prove a transition, exercise both sides and the actual event order.
- Assert effects at their destination (drained queue, persisted transcript, painted frame), not an intermediate queue or returned value.
- Derive fixtures from production builders and platform behaviour. Handcraft only intentional edge shapes; keep mocks faithful to dependency edge cases.
- Vendor another repository's fixture verbatim and keep it out of the formatter; substitute its placeholders explicitly and pin the shape at load, so a re-vendor fails loudly instead of quietly widening the contract.
- Re-vendor by diffing the whole corpus against the named source commit, not only the field the source note describes: other source commits ride along, and a half-revendored corpus contradicts its own README. Prove byte-identity with `cmp`/hashes of the blobs.
- An assertion whose expected text is read from the same fixture as the rendered text only bites where the client can alter it, so pin the whole rendered item (per-entry bound included), not an id or count.
- A line a renderer builds from optional fields needs an arm per state it renders: a fixture with every field filled leaves the blank-field spelling and the line's own omission unpinned, and deleting the whole line stays green.
- When changing a contract or presentation, grep all callers and committed pins, then update them in the same change. Verify dependency claims against source and declarations.
- Compare base and changed behaviour over the real input set before claiming a path is unchanged. Report mutation runs by their `FAIL` lines.
- For timing tests, await meaningful milestones instead of polling or advancing clocks before work is scheduled. Restore fake timers in `afterEach`.
- A suite's speed floor is the waits it takes on faith, not the code's speed: `vi.waitFor`'s 50ms default interval paced hundreds of polls, and a production pause a test merely observes (the client's reconnect delay) ran for real. Poll through one helper at a 1ms interval, and put a pause the code owns under the test's clock (`clockedLoopback` plus a driver that yields to the real socket before each clock step, because a virtual clock delivers no socket). Measure per test with `--reporter=json`: one 1s test hides inside a fast file, and the same test costs 2x under a full-suite run of parallel workers.
- A file's first test pays its worker's module load (the extension's whole import graph), so the slowest test of a file is often unrelated to what it asserts. Compare per-test times across files before chasing one number.

## Boundaries, data, and lifecycle

- Validate the assembled value at the boundary that acts on it; preserve invalid, omitted, and explicitly declared values until that boundary decides.
- Accept a response only on the status its contract names, and require every field a report reads from it: an optional field degrades into a rendered blank that looks like an answer. Where the counterpart answers absence for a value the request did not select, judge completeness against the request, not the body alone.
- In layered config, invalid values must not collapse into absence and inherit a fallback. Enforce constraints at every entry point and warn only where the validating layer has evidence.
- Put guards on the authoritative state transition, not correlated text, callbacks, or a write that can later be bypassed. Derive context-dependent values at read time.
- Keep one effective guard per invariant and make it probeable. Before adding another guard, check whether an existing one already owns the invariant.
- Redact before truncating, normalize the secret and candidate text consistently, and inspect every output carrier. Keep untrusted text sanitized before terminal painting.
- Where published text crosses a publication rule more than once, make the rule a fixpoint: keep the replacement marker out of the substitution's reach (the secret may be a substring of it), and merge a span you skip rather than stepping over it, because the secret may also start at or inside that span.
- A positional replacement scan must advance on every step: an empty needle matches at every position and opens a span of nothing, which spins until the string limit throws. Resolve "no secret" to one sentinel where the needle is built, not in the scan.
- State a redaction residual as the measured class of secrets the published text can re-spell itself, enumerated exhaustively over a small alphabet, then check what forces that scope. If it is your own constant (a replacement marker spelled in bytes the secret alphabet admits), exclude that class where the secret is admitted, beside the bytes the transport already refuses, instead of shipping the scoped property as a ceiling. A prose absolute ("no key byte survives outside the marker") is what hid this gap, and a doc-comment claim about an untested arm is not a guarantee.
- Decode and render one endpoint payload shape in one module: the transport client frames the status a body arrived with and hands over the publication step, so no wire key name reaches the transport. Declare a publisher's steps as function-typed properties, not method slots, so a caller can hand one over unbound.
- Never index object-literal maps with external keys; use `Object.hasOwn`, `Map`, or explicit comparisons.
- Keep model-hidden data outside model-visible tool results and persisted transcript fields; `details` is persisted and is not private.
- Claim ownership before the first asynchronous operation that can outlive the caller. Release it on every settlement and synchronous setup failure; do not treat read failures as authoritative terminal states.
- Route all lifecycle triggers through one settlement path. Every end-of-connection trigger must resolve pending work, and cancellation tests should verify abort reaches the transport.
- Register teardown-visible state before callbacks or awaits can reach it. Declare callback state before the first `await`.
- A fire-and-forget promise still needs observable failure handling. Catch at event-listener boundaries and remove tracked work on either fulfillment or rejection.

## UI, rendering, and caches

- Derive a hit target from the frame actually painted; unrendered rows have no target. Test real input handlers and the rendered result.
- Treat each surface as its own contract. A sibling surface's test does not cover it; pin each state mapping where it is rendered.
- Carry presentation choices and produced rows through the layout plan instead of reclassifying later. Let the produced rows determine whether a section paints and where spacing belongs.
- Measure available width from the variable row's remaining space, using visible width rather than character count. Test wrapping and truncation at real render widths.
- Preserve platform formatter dispatch, constants, separators, and generic fallbacks from the dependency's actual implementation. Mirror them in one shared path and test both wrapped and untruncated output.
- Cache only stable work, at the grouping boundary that owns it. Cache keys must cover everything painted; pin invalidation and measure expensive calls on an unchanged frame.
- Work in an overlay's `render()` runs per frame; keep O(all text) work behind a correctly keyed cache.
- Identify which component owns row fill and colour before changing rendering. Pin theme roles, not escape bytes; padded rows need a recording theme rather than inline markers.
- Keep list state tied to live item identity when rows can change. Submenus need rebuild callbacks; SettingsList supports toggles, submenus, separators, and static display, not multi-step dialogs.
- A user-visible hint must use the resolved binding and disappear when unbound. Width fallback ladders must include a rung that renders nothing.
- An overlay owns the whole terminal height: hold nothing back for the surface it covers, but still subtract its own chrome, because a frame taller than the terminal loses its last composited line. State a scroll fixture's terminal height in the fixture, so it does not encode a production height rule.
- A shared geometry helper is not the promise; each overlay's own chrome count is. Pin the painted frame's height against the terminal at every consumer of the helper, and pin it below the height where content rows run out: a test that slices the frame by fixed offsets keeps passing when a restyle adds a chrome row and pushes the footer off screen.

## Pi and dependency contracts

- Import `Type`/`TSchema` from host-owned `typebox` and `Check` from `typebox/value`; do not bundle `@sinclair/typebox`.
- Read the implementation behind dependency members, not just their declared type. Model fakes on real behaviour and verify important lifecycle contracts against a real session.
- `AgentSession.dispose()` does not emit `session_shutdown`; pi settles the active turn before shutdown. Pin those events separately to prevent duplicate stop or dead-session publication.
- `deliverAs: "steer"` queues work that Esc can clear and drops silently when idle. For durable busy-session notifications use `sendCustomMessage` with `triggerTurn: false` and no `deliverAs`; test the saved entry and next provider request with a real session.
- `sendMessage` is fire-and-forget: say “submitted” unless delivery is acknowledged. Temporary `turn_end` handlers should be removed after use because pi builds a session projection when handlers are present.
- `appendSystemPrompt` precedes later project context, skills, and cwd sections. Put tool-specific guidance in the tool description/schema, not conditional prompt text.
- `pi.registerTool` replaces by name and refreshes tools; it has no unregister operation. Tool toggles therefore require restart; pin registered names and schema changes.
- Reuse host-owned helpers and dependency exports only when their built declarations publish them. Keep shared mocks aligned with the real module surface (`vi.importActual` plus targeted overrides).
- In this project's tests, `pi.events` is a guarded facade; callbacks that wait on tracked promises must remove entries on both settlement outcomes.
- Resolve resources through the host's resolver rather than a rescanned list of locations. The host carries package contributions, settings filters, and project trust, and a rescan silently drops all three; adopt the host's precedence for name collisions instead of keeping a local order.
- Delete a mechanism's description with the mechanism. Model-facing text that enumerates removed locations sends the model to look where nothing lives, and no test catches stale prose.
- A subagent's account of its own system prompt is not evidence. Read the assembled prompt (`session.systemPrompt`) or spawn a real session: a self-report once claimed a whole prompt section was absent while it was present.
- Pi's `DefaultResourceLoader.reload()` runs `packageManager.resolve()` unconditionally, before `noSkills`, `additionalSkillPaths` and `skillsOverride` act on its output; its `resolve()` installs missing sources while our `loadAllSkills` skips them, and under `noSkills` the pool `skillsOverride` sees is empty. Measure resolution counts by wrapping `DefaultPackageManager.prototype.resolve` in a real spawn, and count the seam, not the call site you were told about.
- When copying Pi's resource-discovery convention: project `.pi` is cwd-only, project `.agents` walks ancestors to the repo root, global `.pi` comes from `getAgentDir()` (so `PI_CODING_AGENT_DIR` applies), global `.agents` comes from home; first loaded wins a name collision. Deriving global `.pi` from `HOME` silently ignores the configured agent dir.

## Project configuration and workflow

- A project file accepts model-family and per-type agent keys only; global-only keys must remain rejected.
- New settings require a full plumbing audit: type, default, resolution/setter/sync, keys, internal defaults, clear/reset behaviour, docs, and tests for absent versus explicit values.
- When adding a spawn entry point, route validation, trust checks, discovery, and warnings through the shared prelude. Accept `unknown` at shared ingress when callers are untrusted.
- A `vi.mock` factory that hand-lists exports duplicates the module contract. Spread the real module and override only needed stubs; search old names on renames. When a stubbed module gains an export a src path already calls, nothing fails until a new test reaches that path: re-audit the list with the export, and pin the call count where the guarantee is "resolved once".
