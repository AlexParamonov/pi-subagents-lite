# Wave 1 repository-workflow wire fixtures

Vendored verbatim (byte-identical) from the anagen-x repository at

- source path: `apps/anagen_x/test/fixtures/repository_workflow/`
- source commit: `271eb000b635877035d9a5e932b99e9ce63d2e8d` (branch
  `feature/workflow-runs-on-repos`, anagen-x wave 1)
- vendored: 2026-11-27, for slice 1.4 (`path` as request-level `workspace`, `dry_run` preview),
  first from `34a8ca3b469874ff5834cfe77c0f14d2699d8fe5` and then re-vendored at the commit above

Two source commits landed between the two copies, and the source `README.md` says outright that a
vendored copy predating them no longer matches the router:

- `271eb000` re-captured the `invalid` refusal so the node-level `docker_pi` entry names the
  strategies the host accepts (`accepted "docker_command", "echo", "local", "react_docker",
  "react_local"`), both in the aggregate `error` and in that entry's `message`. That text is the
  only difference in the file's `invalid` kind.
- `d2b2a1a9` added a fifth kind, `missing_prompt` (the `preview` request with its `prompt` removed,
  refused in the same structured shape), to both JSON files. No test here drives it yet, so
  `../../repository-workflow.ts` still types only the four kinds it exercises.

`README.md` in this directory is the source's own note and says what these files are: **captures**
taken through the authenticated workflow router on the host this wave configures. `../PROVENANCE.md`
covers the older SSE/read/stop captures and does not apply to these four files.

Only three environment-specific values are placeholders, and this client's loader
(`../../repository-workflow.ts`) replaces them with its own test values: `<scratch-path>`,
`<missing-path>` and `<workflow-id>`. Nothing here carries a credential or a document.

What a green test against these files proves, and what it does not:

- `requests.json` was sent through the server's router, so an emitted request that equals one of
  these bodies is byte-for-byte what that server admitted. It says nothing about the response the
  client should build for a request that is not in this file.
- `expected-responses.json` holds the answer bodies beside those requests: the 200 preview plan, the
  201 create ids, and the three structured 422 refusals (`malformed`, `invalid`, `missing_prompt`). A
  refusal test that replays one shows how this client renders `errors[]`; it does not show that a
  server produced a refusal this client did not send.
- `scratch-check.yaml` is the same graph as `requests.json`'s `create` `workflow_config`, in the YAML
  spelling the client's discovery reads. The test that installs it and compares the emitted request
  with the fixture's create body is the cross-repo contract check.

Re-vendoring: copy the four files from the source path above without editing them, update the commit
hash here, and expect `../../repository-workflow.ts` to fail loudly if a placeholder is renamed or a
kind disappears. The source branch is still moving: if a capture changes shape upstream, re-vendor
rather than patching a copy here.
