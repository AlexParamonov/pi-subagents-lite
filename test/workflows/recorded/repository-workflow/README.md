# Wave 1 wire fixtures

`requests.json` and `expected-responses.json` are **captures**: both files'
requests were sent, and the bodies recorded, through the authenticated router
(`AnagenX.Web.WorkflowApi.Router` with the host's own `config :anagen_x,
:api_key`) on the host this wave configures, by the tests in
`test/anagen_x/web/workflow_api/repository_workflow_admission_test.exs`.
Only environment-specific values were replaced, by the placeholders below;
statuses and decoded fields are pinned, key order is not. Nothing here carries
credentials, a live request body, a document, or a test's sentinel text.

| Placeholder | Stands for |
| --- | --- |
| `<scratch-path>` | the scratch checkout the request selected (`requests.json`, and the resolved `plan.workspace.path`) |
| `<missing-path>` | a path under the host's allowed root that does not exist |
| `<workflow-id>` | the id the create answered, which is also the task id |

The `pi-subagents-lite` `Workflow` tool vendors these files for its
recorded-capture tests, so a change here is a change to that client's
expectations. Two of its facts are load-bearing: create answers `task_id` and
`workflow_id`, and a refusal answers structured `errors[]` (`code`, `field`,
`message`) beside the human-readable `error` — those routes have no raw-body
fallback on the client side. No capture carries an absolute path: the two host
values above are placeholders, and a refusal names a field path, never a
filesystem one.

The `invalid` refusal body changed on this branch: the node-level `docker_pi`
entry now names the strategies this host accepts, as the graph-level strategy
refusal already did. A vendored copy predating that change no longer matches the
router, so the client has to re-vendor these two files.

`scratch-check.yaml` is the same graph as `requests.json`'s `create`
`workflow_config`, in the YAML spelling the trusted host path reads; the
admission test proves the two resolve identically.

`requests.json` carries five kinds: `create`, `preview`, `invalid` (defects the
graph states correctly but the host cannot run), `malformed` (a graph whose own
shape is wrong) and `missing_prompt` (the `preview` request with its `prompt`
removed). `malformed` pins the structural half of the refusal contract: a graph
with no `name` and an edge object where a list belongs answers one 422 with one
`errors[]` entry per defect, never a transport error. `missing_prompt` pins the
other half: a request-level scalar is refused in that same shape, naming the
request's own `prompt` field, so no refusal a client can meet is prose-only.
