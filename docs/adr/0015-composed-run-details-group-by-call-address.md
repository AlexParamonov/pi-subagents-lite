# A composed run's details view groups visits by call address

A `Workflow` graph node may call another definition, and the engine runs it inside the same run: one
journal, one stream, one terminal. Every node of that run, inner or root, is named on the wire by its
`.`-joined *address* (`build.review`), and a `node_progress` frame inside a call names its enclosing call
in `scope`. Pi shows such a run as one **call section** per call visit: a header row naming the call node,
with the visits made inside it gathered under it, folded until the reader unfolds it. Grouping is by the
address the frames name, never by where the rows happened to land. Flat runs — every run recorded before
this — keep every row they had, in the same order, with no new element.

## Why

A local node name is not an address: two calls of one definition both have a node named `review`, and a
loop brings a call back with the same address it had. The display already keys a visit by the name its
frames carry, so once `node_id` is an address, address-prefix grouping gives the child's rows to the right
call for free, and the visit that a dispatch frame opened is what separates one call visit from the next.
`scope` states the same enclosing call on the frames that carry it, so the read is one field. Every frame
this view reads text from names its node: the server's `node_progress_payload/1` matches on `node_id` and
`step` and writes `scope` as that address's own prefix, so a frame naming a scope and no node is no frame a
run can send, and there is no per-scope "node this scope named last" to keep.

Traffic that names no node at all (the raw chunk channel) carries no address and no scope. In a flat run it
still goes to the last node seen, as it always did. In a composed run it is not shown: the run's own graph
and a call are both in play, so naming the nearest node would attribute a child's words to its caller, or
the reverse. Nor is it shown as unattributed text of its own: the producer writes that channel as an extra
copy of what the streaming node also delivers by name — coalesced `llm_delta` batches, then one
`llm_response` closing the turn — so an unattributed row is the same reply twice, in the details view, on
the tool's card and in the rows the tool publishes. What a reader loses is the unnamed live copy: a composed
run's text arrives at the batch's cadence rather than the chunk's. A node that streams nothing at all still
answers with the value its completion frame carries, so no content goes missing on any path.

## Trade-off

`node_progress.dispatch` — the visit's own dispatch number — is read by nothing here. A call node runs no
executor and emits no progress frame, so a call's own dispatch number never reaches this connection, and
keying a section by it would need `dispatch` on the lifecycle frames, which the wire does not carry (see
the captured `node_dispatched` in `test/workflows/recorded/replay-completed.sse`). The section is therefore
keyed by the call's *address plus the visit its dispatch frame opened*, which is the same distinction the
number would draw, drawn from the frames that do arrive. If a later revision puts the call's own dispatch
on its lifecycle frames, that becomes the key and nothing else about the grouping changes.

The header names the call node only, never the definition it calls: no documented frame carries a
definition name, and inventing a key to read would pin the client to a contract the server has not agreed
to. A frame key naming it, or the submitted bundle's node-to-definition map, is one field read away from
`call build → simple_builder`.

Collapsing a section reuses pi's tool-output flag (`ctrl+o`), which the run's details view already wires.
Per-section expansion would need the shared `ConversationViewer` to hold expansion state for rows that are
no tool call, and that renderer is the Agent's own; the fold a reader already knows is the smaller machine
for the same question. The call's own answer — the value its completion frame carries — is the call's row,
not a row of the child run, so folding hides the visits inside and keeps that answer.

## Considered options

- **Group by adjacency** (a section ends where another node's rows begin) — rejected: a composed run may
  deliver a call's inner traffic on either side of its caller's own node, and interleaving is legal in the
  journal, so adjacency would split one call into as many sections as it was interrupted.
- **Key a section by `scope` + `dispatch`** — rejected as unsatisfiable from this side (above), and it would
  have put progress frames of a visit in a different section than that visit's lifecycle frames, because
  only one of the two names the number.
- **Show the child's rows flat, indented only by their dotted address** — smaller still, and rejected: the
  caller's contract asks for one named section per call visit, and a loop revisiting one call reads as one
  run-on list of `build.review` rows with no hint of which round produced them.
