# Push-per-run workflow delivery

Every Workflow run sends its full parsed Workflow file as `workflow_config` on
the create request (`POST /api/workflows`). The server holds no workflow
registry; the local `workflows/` folders are the single source of truth for
what exists.

## Why

The workflow API accepts a complete workflow config per run but has no
register or list endpoint, its only server-side fallback being one configured
default YAML path. A server-side registry would need a new API surface plus a
deployment/sync story. The extension already parses every local file at
discovery (the `Workflow` tool schema lists each file's `name`/`description`),
so sending the parsed config per run is one HTTP body and makes "what runs"
exactly "what's on disk".

The same reasoning places run context in the request we already own: the
`path` param is the run's `workspace`, sent when and only when the caller chose
a directory, and prompt vars are forwarded exactly as the authored file has
them. Previewing that graph is the same authenticated body with `dry_run` set,
so the create route stays the only dispatcher.

## Amendment (2026-11-27)

`path` first travelled as an injected `prompt_vars.working_dir` entry, with the
session's current directory filling in when the caller named none. Wave 1 of
the anagen-x repository (`tasks/workflow-runs-on-repos`) made the workspace an
admission input: a run takes a lease on the path it names, so a prompt variable
cannot carry it, and an implicit session directory would lease whatever the
session happened to sit in. The carrier is now the request-level `workspace`
field with no default, and `dry_run` previews the same body. What this decision
settled - push the whole parsed file per run, no server-side registry - is
unchanged.

## Amendment (2026-12-07)

A Workflow file may now call other definitions (`nodes[].workflow: <name>`).
Pi resolves the reachable named dependencies through the same listing,
whole-file precedence and trust rules as the root, and sends them on the same
create body as `workflow_definitions`: a map keyed by reference name holding
each reached parsed definition, present only when the graph calls something.
Every definition, root included, travels with its `endpoint` key removed: that
key selects an endpoint on the client at any depth, and the host reads no such
graph key, so a called file keeps its own selection for its own standalone
runs without it reaching the wire. The root still goes as `workflow_config`; no
path, URL or server-side registry follows the wire, and one launch resolves each
name once and answers missing, renamed and cyclic references before anything is
sent.
The same resolution is carried by the preview of that invocation. What this
decision settled is unchanged: what runs is what the local folders hold, and
the server still holds no registry - it receives definitions, it never
fetches them.

## Trade-off

The definition is re-sent on every run — bytes on the wire, irrelevant at
hand-authored YAML scale — and a run keeps the config it started with even if
the file changes mid-run, which is the desired semantics. Do not "optimize"
the re-sending away later without introducing the registry this decision
rejects.

## Considered Options

- **Server-side registry with name-referenced runs** — rejected: no such API
  exists; adds deployment and drift machinery contradicting the stateless
  server.
- **Strategy-only requests** — rejected: the selected
  YAML never reaches the server; a fixed strategy runs regardless of what the
  user picked.
- **YAML text over the wire** — rejected: the API accepts objects only; local
  parsing is required anyway for discovery.
