# A composed run's details view groups visits by call address

> **Status:** accepted. Amended for call-section folding: a call section starts open while its body holds the newest visit and folds once a later visit starts, like any node header, rather than starting folded and waiting for the reader to unfold it.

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
answers with the value its completion frame carries, and the strategies the production registry admits lose
nothing besides that cadence: `WorkflowRunner.invoke_opts/2` passes no `:stream` and no `:stream_to`, so
`Pipeline` runs them non-streaming, they write no raw chunk, and their text is only ever the named frames.
The claim ends there. A strategy that relays its text *only* on the raw channel — the retired `docker_pi`,
which the host keeps out of its production strategy registry, and any runner wired like it — is shown only
when its completion frame carries the value, so a node of that kind that fails or is stopped mid-stream
shows none of the text it streamed.

## Trade-off

`dispatch` — the run's own dispatch counter — is read by nothing here, and not because the wire withholds
it. Every node lifecycle frame carries it: `WorkflowRunner` stamps `dispatch:` on `node_dispatched` and
`node_complete`, and on a failure the dispatch whose journal line it holds evidence for, and
`WorkflowEvent.to_map/1` drops the key only when that is nil. A call's own frames are dispatched the same
way, so the call's number does reach this connection. It keys nothing because the number a frame carries
names *its own* node's visit — a child's progress frames stamp the child's number — and can therefore never
name the call's visit around them, so a section keyed on it would still need the call's address to place a
child's rows. Nothing else in the view has a use for the number. The section is keyed by the call's
*address plus the visit its dispatch frame opened*: one identity that covers the call's lifecycle rows and
its children's rows alike.

The header names the call node only, never the definition it calls. `workflow_started` does carry the run's
`workflow_definitions` bundle, beside the node declarations that hold each call node's `workflow`
reference, so a replayed connection could resolve `build` to the definition it calls; a live connection
never sees that frame, because the SSE loop forwards only node, terminal and chunk traffic. Naming the
definition on both paths means the server stamps it on the call node's own frames, and inventing a key to
read here would pin the client to a contract the server has not agreed to. That one field on the call's
`node_dispatched` is all that stands between this header and `call build → simple_builder`.

A transition the graph recorded (`edge_evaluated`) is never re-parented into a section. Its `from_node` and
`to_node` are addresses, so inside a call they do say which graph was walked, but the frame names no call of
its own and the view keeps no address-to-section lookup for a row that belongs to no visit. The row stays a
root row of the run, but it is placed in front of the call header its `to_node` opens: a step a child's graph
took reads before the call it led to, never underneath that call's section even when the frame arrived after
the call's own frames.

Collapsing a section is local to that visit: clicking its header or pressing the viewer's expansion key
folds it again, and either action opens it once more. The shared viewer keeps one expansion bit per node
header, so a section folds independently of pi's global tool-output flag, which still governs the agent's
own tool rows and a run's tool calls. Opening a call opens the visits nested inside it; folding it hides
their rows and their spacing together. The call's own answer — the value its completion frame carries — is
the call's row, not a row of the child run, so folding hides the visits inside and keeps that answer. A
folded header names how many rows are behind it.

## Considered options

- **Group by adjacency** (a section ends where another node's rows begin) — rejected: a composed run may
  deliver a call's inner traffic on either side of its caller's own node, and interleaving is legal in the
  journal, so adjacency would split one call into as many sections as it was interrupted.
- **Key a section by `scope` + `dispatch`** — rejected: the number a frame stamps names that frame's own
  node visit, never the call's around it, so it would split a visit's progress rows from its lifecycle rows
  and still need the address to place a child (above).
- **Show the child's rows flat, indented only by their dotted address** — smaller still, and rejected: the
  caller's contract asks for one named section per call visit, and a loop revisiting one call reads as one
  run-on list of `build.review` rows with no hint of which round produced them.
