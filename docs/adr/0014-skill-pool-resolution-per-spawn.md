# Skill pool resolution per Subagent spawn

A spawn whose agent sets `preload_skills` resolves the skill pool twice: once in
`buildPrompt` → `loadAllSkills`, once inside `DefaultResourceLoader.reload()`. That is
measured, not inferred. The decision is to keep it: removing the second resolution costs
one of three invariants. Numbers below are from `@earendil-works/pi-coding-agent` 1.6.0
(the installed version); `resource-loader.js` and `package-manager.js` are unchanged in 1.7.0.

## What was measured

Method: inside a contract-style `createChildSession` run against the real SDK, wrap
`DefaultPackageManager.prototype.resolve`, `DefaultResourceLoader.prototype.reload` and
`updateSkillsFromPaths`, and stub `installNpm` to record install attempts without network.

- `resolve()` calls per spawn: 2 with `preload_skills`, 2 with a `skills` whitelist plus
  `preload_skills`, 1 with neither (`skills: true`, or `skills: false`). The second call comes
  from `resource-loader.js:385` inside `reloadAndMap` — stack-captured, not assumed.
- One resolution costs (median of 15, warm filesystem): 2.0 ms for a 13-skill pool
  (resolve 0.7 + `loadSkills` 1.3), 4.8 ms for a 73-skill pool (1.9 + 2.9). The whole measured
  `createChildSession` is 8-19 ms, so the duplicate is a few ms per spawn, once per spawn.
- `reload()` calls `packageManager.resolve()` before and independently of every skill option:
  `noSkills`, `additionalSkillPaths` and `skillsOverride` all act on its output. Measured: a
  whitelist spawn resolves fully and then reads nothing (`updateSkillsFromPaths(paths=0)`, 0.00 ms).
- Order inside one `reload()`: `updateSkillsFromPaths` → `skillsOverride(base)` →
  `systemPromptOverride(base)`. A lazy prompt could therefore read a pool captured in
  `skillsOverride` — the premise of option 2 below holds mechanically.
- With `noSkills` (our `skills: false` or whitelist path) `skillsOverride` receives
  `base.skills = 0`: the loader never reads the paths it resolved.
- Install policy differs per caller: `resolve()` with no `onMissing` installs a missing
  configured source, `resolve(async () => "skip")` does not. Measured with
  `packages: ["npm:<absent>"]` and `installNpm` stubbed: 1 attempt versus 0.

## Decision: keep the loader's resolution

Rejected, in the order tried:

1. **Hand the loader our resolved paths.** No such option exists.
   `additionalSkillPaths` is appended to what Pi resolved, `noSkills` hides it,
   `skillsOverride` post-filters it — all after the unconditional `resolve()`. Resolution
   cannot be supplied or skipped, so two resolutions cannot become one from this side.
2. **Assemble the prompt after the loader exists, from the loader's pool.** It breaks at least
   one invariant in every variant:
   - The prompt would come from the install-capable resolution. A prompt build must never
     install a package; the loader's `resolve()` installs (measured), so a missing configured
     source would newly change prompt content.
   - For a `skills` whitelist the loader's pool is empty by design, so preloaded skill content
     would become `(Skill "x" not found)` and whitelist metadata empty. That is a prompt change.
   - Making that case work means `noSkills: false` plus a `skillsOverride` filter, which gives
     the child Pi's skill registry where it now has none: `/skill:<name>` expansion and pi's
     skill command list gain entries. Model-visible.
   It also depends on `reload()`'s internal call order, which Pi documents as an interface but
   not as an order.

## Trade-off

Kept: one extra `resolve()` plus `loadSkills` per spawn where names are configured — about
2 ms at a typical pool, about 5 ms at a very large one, against model latency of seconds. The
two resolutions also happen at different instants, so a skill file written between the prompt
build and `reload()` lands in Pi's listing but not in the prompt. Both facts are accepted
rather than engineered away.

## Revisit when

Pi offers either a way to hand `DefaultResourceLoader` an already-resolved pool (or a
missing-source policy), or a documented lazy-prompt seam. Then the prompt-side resolution
drops, and the pin belongs at the `DefaultPackageManager.resolve` call count for one
`createChildSession` — the seam where the two resolutions are distinguishable. The existing
pin in `test/agents/agent-runner-context-prompt.test.ts` covers only once-per-`buildPrompt`.
