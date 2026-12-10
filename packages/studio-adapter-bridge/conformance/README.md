# omega-bridge/1 conformance (C1-C8)

`run.mjs` deploys a sample unchanged with `omega deploy --local-docker` and drives it with the in-repo `connect()`
(`packages/sdk/src/remote/client.ts`). It needs Docker and a built workspace (`pnpm build`). The container gets no
privilege: no `--privileged`, no host namespace, no `cap_add` (the deployer's own `docker run` arguments).

```
node packages/studio-adapter-bridge/conformance/run.mjs --omega packages/cli/dist/index.js --out bridge-conformance.json
```

Options: `--sample <dir>` (default `../fixtures/pydantic-ai`), `--variant <dir>` (default `../fixtures/pydantic-ai-two-agents`),
`--entry` (default `agent`), `--broken` (default `billing_agent`), `--name` (default `bridge-conformance`), `--port` (default
18123), `--secret NAME` (repeatable; a model key by name only), `--keep` (no teardown at the end).

| Check | What must hold |
|---|---|
| C1 | `/studio/v1/entries` are all ready, and `/health` answers 200. |
| C2 | Two turns on one thread; turn 2's output shows turn 1 (`Ada`). |
| C3 | `runs.stream` with streamMode `messages,updates,values` gives at least one message frame with text and one values frame. |
| C4 | A cancel mid-run (a run that takes 8 s) leaves the run cancelled within 5 s. |
| C5 | A second run on a busy thread is queued, then completes; the first completes too. |
| C6 | A background run, then a join. |
| C7 | After a redeploy to revision 2, turn 3 on C2's thread still shows turn 1. |
| C8 | Revision 3 adds an agent whose import fails: the deploy fails, its output names the agent and its import error in one line, revision 3 is removed, revision 2 serves again (entries ready, `/health` 200) and C2's thread still shows turn 1. |

The report also keeps each deploy's exit code and the last 120 lines of its output (`deploys`; a failed revision's
container output is in its stderr), and `runtimeProbe`: read inside the runtime image once revision 1's deploy built it
(`docker run --rm --network none --entrypoint node omega-serve-runtime:local`), where each `@omega` package really is
and whether the protected worker's installed-runtime root holds it, so a bootstrap `POLICY_DENIED` can be traced to
the module it refused.

The report is one JSON object: each check with its detail and duration, `timeToFirstTokenMs` (`cold`: from revision 1's
deploy command to C3's first message frame; `warm`: from revision 2's deploy command to the first message frame after it),
and `unchanged` (the sample's files outside `.omega/`, by sha256, before revision 1 and after revision 2). The run passes
only when all eight checks pass and nothing changed. Exit code 0 means it passed.
