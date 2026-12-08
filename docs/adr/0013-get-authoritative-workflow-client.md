# GET-authoritative client over the SSE stream

Workflow run state always comes from `GET /api/workflows/:id` (status, result,
error); SSE is a display-only push channel. The client reconciles
from GET after a silence window or any reconnect, never trusts SSE event ids for
run state, and detects terminal state from the polled `status` field, never from
stream quiet.

## Why

Three delivery defects in the SSE path are known: a subscribe gap that can drop
the terminal event (client hangs until the 11-minute max-duration reconnect), a
live event-id counter that restarts at 1 after history replay (breaking
`Last-Event-Id` reconnection), and ephemeral progress chunks that are never
persisted. All three are fixable server-side, and the GET-authoritative
discipline stays anyway: connections still drop for reasons no server fix
covers, and reconciling from the durable event log is strictly safer than
trusting a push channel.

## Trade-off

Two paths (SSE consumer + poll reconcile) instead of one. In exchange,
terminal detection cannot hang, run state needs no id bookkeeping, and the
display can lose every SSE frame without lying about run state.

## Amendment (2026-12-08)

The display view now belongs to the run's monitor wait, not to one SSE connection. Ephemeral
progress (`node_progress` and raw chunks) is not in the journal, so rebuilding the view on every
reconnect dropped earlier progress and left the viewer showing a prefix of a long run. Journal
frames carry an `id:` on both the live and replay paths; the client records the ids it has shown
and skips a replay rather than painting it again. This is display de-duplication only: GET remains
the only source of run state, and the client still sends no `Last-Event-Id`.

## Considered Options

- **Pure SSE (trust the stream)** — rejected: hangs up to the max-duration
  reconnect on a missed terminal event; even after the server fix, disconnects
  make silent gaps possible.
- **Poll-only** — rejected: streamed text chunks
  (`node_progress`) are never persisted, so polling loses the streaming
  display entirely.
