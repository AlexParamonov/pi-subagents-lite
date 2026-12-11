# pi-subagents-lite

A lightweight pi extension that lets the LLM spawn autonomous child agents for complex tasks, and run remote workflows through the same selection, update, and result flow. Focused fork of pi-subagents with reduced surface area — no scheduling, no join modes.

Definitions are vocabulary, not configuration: defaults, paths and resolution chains live in `README.md`, the config files and the code. An entry names a concept and the one thing that distinguishes it.

## Language

### Core concepts

**Subagent**:
An autonomous child agent spawned from the parent conversation via the Agent tool.
_Avoid_: Child agent, worker, task agent

**Agent type**:
A named configuration defining a subagent's tool set, skills, system prompt and default model.
_Avoid_: Agent kind, agent class

**Agent id**:
The full key of an agent record, shown and accepted in its short form; an ambiguous prefix resolves to nothing (ADR-0010).
_Avoid_: Short id, agent key

**Agent briefing**:
A user message sent via `/agents` that teaches the LLM about agent types and the Agent tool through conversation context rather than the tool schema.
_Avoid_: Agent documentation, tool description

**Stealth tool**:
A tool registered with a single-dot description and no prompt snippet or guidelines, taught only through the agent briefing.
_Avoid_: Hidden tool, minimal tool

### Configuration

**Global config**:
The personal baseline config and the default write target for menu changes.
_Avoid_: User config, personal config

**Model override**:
A model preference for one agent type or the default, set at session, project or global scope.
_Avoid_: Model injection, model preference

**Project config**:
A trusted project's override layer for model and concurrency keys; a key it sets wins, an absent key inherits, and an empty file is inert.
_Avoid_: Project settings, local config

**Grace turns**:
Extra turns allowed after the soft turn-limit steer, before hard abort.
_Avoid_: Grace period, extra turns

**Resolved model**:
The model an Agent type runs on, from the first source that supplies one: session per-type, session default, config per-type, config default, frontmatter, then the parent session's model.
_Avoid_: Effective model, assigned model

**Thinking level**:
A per-spawn reasoning effort, or `parent` to follow the parent session; resolved from the spawn parameter, frontmatter, per-model and default settings, then clamped to what the model supports.
_Avoid_: Reasoning effort, thinking mode, inherit

**Implicit tool loading**:
What an Agent type gets when its frontmatter omits `tools` and `registeredTools`: pi's normal resolution, or no tools at all. Explicit frontmatter always passes through.
_Avoid_: Default tools inheritance, tool fallback

**Built-in extension**:
A pi-bundled extension a Subagent can select by name in its frontmatter, so settings-level extension choice applies inside the child unchanged.
_Avoid_: Core extension, internal extension, bundled tool

**Compact tool calls**:
The viewer preference that reshapes tool rows: a **Call run** becomes one count-and-names row, other calls one row each, with no result bodies or hidden thinking. A Workflow run's details use it too.
_Avoid_: Compact mode, condensed view

**Ungrouped tools**:
The tool names that keep their normal call block and end a **Call run** around them; names match exactly.
_Avoid_: Excluded tools, tool categories, grouping allowlist

### Workflows

**Workflow**:
A graph pipeline run by a remote API through the `Workflow` tool, tracked with Subagents but never a Pi session.
_Avoid_: Pipeline, flow job, remote agent

**Workflow file**:
A `.yaml` graph definition discovered from user and trusted project folders, with the nearest trusted file winning a name collision.
_Avoid_: Workflow definition, workflow agent

**Workflow endpoint**:
The named address and key that select where a run executes; a project may override the address, never the key.
_Avoid_: Graph connection, provider config

**Push-per-run**:
Each run sends its whole parsed **Workflow file** as the create request; the server keeps no registry.
_Avoid_: Workflow registration, deployment

**Workflow call**:
A graph node that runs another definition inside the same run, whose inner nodes are addressed by a dotted name.
_Avoid_: Child run, sub-workflow, nested workflow

**Workflow card**:
The `Workflow` tool's transcript row, shaped like the Agent card, showing the run's status and task or answer; streamed node output stays in its details view.
_Avoid_: Live workflow row, streaming result card

**Settlement**:
The outcome a run publishes once, which reaches the parent as a **Nudge** when no call is left waiting.
_Avoid_: Completion event, final result

**Call section**:
One **Workflow call**'s section of a run's details view, grouping every **Visit** by address and folding like a **Node fold**.
_Avoid_: Scope box, call group

### Worktrees

**Worktree**:
The resolved `worktree_path` that sets a subagent's working directory; any git repo on disk is accepted. The widget shows a short label derived from it.
_Avoid_: Git worktree, worktree path, worktree name

### Runtime

**Hand-back**:
A call that returns while its run keeps going: the note stands in for an outcome and the **Settlement** reaches the session later as one notification.
_Avoid_: Detached call, returned call

**Nudge**:
A completion notification delivered to the parent when no tool call is left waiting to receive it, whether or not the work started in the background.
_Avoid_: Callback, notification

**Parent interrupt binding**:
The link that makes a foreground Subagent stop or cancel when its parent run is interrupted, detached once it settles; background Subagents are never bound.
_Avoid_: Parent abort signal, interrupt listener, parent signal binding

**Settled**:
An agent no longer in progress: completed, turn_limited, aborted, stopped or error.
_Avoid_: Done agent, finished agent, terminal agent

**MessageAgent**:
The tool that sends input to a Subagent already spawned: a running agent receives it at its next turn boundary, a **Settled** one with a live session restarts. It runs parent-ward, the opposite of a **Nudge**.
_Avoid_: SteerAgent, agent messaging tool, follow-up

**Watchdog**:
Stuck-agent detection that stops a run on a tool call or idle timeout exceeding its threshold, recording a reason distinct from a user stop.
_Avoid_: Stuck-agent detector, idle killer

### Navigation

**Navigation mode**:
Keyboard browsing of agents in the widget: arrows move, `Enter` views, `Esc` returns.
_Avoid_: Nav menu, agent selector

**Roster**:
The ordered entries navigation moves through: `main` plus agents in widget order.
_Avoid_: Agent list, nav list

**Freeze window**:
The brief period after a navigation move during which the roster keeps its order, so a completing agent changes in place.
_Avoid_: Debounce period, nav lock

**Re-rank**:
Rebuilding the roster into live display order once the freeze window ends, carrying the highlight with its agent.
_Avoid_: Re-sort, refresh

**ConversationViewer overlay**:
A live scrollable view of an agent's conversation that owns input while open.
_Avoid_: ResultViewer, snapshot viewer

**Call run**:
Two or more consecutive eligible tool calls, counted across turns and ended by visible text, revealed thinking or an **Ungrouped tools** name; one call is not a run.
_Avoid_: Tool group, tool batch, call cluster, merged calls, assistant turn

**Turn fold**:
The rule that collapses calls above the last model reply into one row, which a click opens again in the viewer that made it.
_Avoid_: Turn boundary, auto-collapse, global fold, per-call fold

**Visit**:
One dispatch of a node in a run's details, keyed by its place in the run; a call's own visit opens a **Call section**.
_Avoid_: Node appearance, dispatch instance

**Node fold**:
The rule that keeps the newest **Visit** open until the next starts, then folds it to one header; a click or Ctrl+O toggles it without changing pi's tool-output flag.
_Avoid_: Collapse all, global tool fold

**Call row**:
One tool call rendered in pi's own form, with no result body; an unrecognized tool shows its name and `key=value` arguments, and long text wraps rather than being cut.
_Avoid_: Tool line, call summary
