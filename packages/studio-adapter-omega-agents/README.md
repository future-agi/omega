# Omega Agents in Studio

This source-checkout adapter connects an Omega Agents handle to the local Studio
worker. It does not implement an agent loop or infer a static decision graph.
It consumes only the harness's public `@omega/agent-harness/agents` exports.
No account, provider key or hosted service is required for scripted examples.

## Declare an entry

In a workspace checkout, build the CLI and its dependencies, then export a factory
from your project module. Choose your provider and workspace explicitly. The
factory must recreate the same configuration after a worker restart.

```ts
import { createOmegaAgent } from "@omega/agent-harness/agents";
import { scriptedModel } from "@omega/core/testing";
import { omegaAgentEntry } from "@omega/studio-adapter-omega-agents";

export const helper = omegaAgentEntry({
  id: "helper",
  name: "Local helper",
  create: () => createOmegaAgent({
    workspaceRoot: process.cwd(),
    provider: scriptedModel({ stream: true, turns: ["Hello from the harness."] }),
    durableApprovals: true
  })
});
```

Declare it in `omega.studio.json`:

```json
{
  "name": "My agents",
  "entries": [
    { "id": "helper", "kind": "omega-agent", "module": "./agent.ts", "export": "helper" }
  ]
}
```

Run the built `omega dev` in that project. Chat opens by default. **Observed
execution** shows emitted event identifiers, tool and child activity and todo
updates. These identifiers belong to the public observation envelope; raw
`OmegaAgentEvent` objects do not themselves have ids. Transport lifecycle events
are not labelled harness observations.

## Sessions and decisions

Each entry/thread pair maps to a distinct named harness session. The harness's
session store owns conversation history and todos; Studio's durable run/event
store supplies the chat projection. A thread run must omit `sessionId` (defaulting
to the thread id) or name that same thread id; a different session is refused with
409 `invalid_run`. A stateless `/runs` request cannot use an existing thread's
session id: send through that thread instead. These checks precede scheduling or
multitask side effects. Chat reads exactly the admitted entry/session ledger,
including historical admissions that were not linked to the thread, and excludes
runs of other sessions. Recreating a handle does not reset history. The adapter
closes each handle after its invocation.

Studio admits a new Chat turn only at the recorded conversation tail, against its
own durable run inputs and replies. Each admitted turn's first event also records
the named harness session and its public snapshot revision before execution.
Studio checks the complete before/after revision chain, then the adapter compares
the tail's recorded final revision with the current public harness snapshot before
emitting a start or calling the provider. Missing history (even an empty ledger),
missing revision evidence and out-of-band harness changes fail closed with 409
`invalid_run`; they never silently start a new ledger in an old conversation.
Harness compaction may replace older context with a summary; it does not rewrite
Studio's admission history. A failed provider turn stays visibly failed in Chat,
and the next new message can continue without silently replaying that failed task.
Rewritten history, reused turn ids and stale tails are rejected with 409
`invalid_run`, including requests sent through the raw run endpoint. Admission is
a Studio-server responsibility; calling the adapter's execution bridge directly
is not a substitute for Studio's durable admission and thread controls. A queued
request is not yet an admission: rejected or cancelled requests with no recorded
start remain visible in Runs, but do not change Chat's conversation or its tail.
Within a Studio server/store, the entry/session is reserved before asynchronous
handle creation, through final persistence. Concurrent raw requests cannot both
claim the same tail; the loser gets 409 without starting another handle.

With `durableApprovals: true`, a suspended harness request appears in Studio's
existing DECISION panel, one checkbox per guarded call. Each approved call runs
once, exactly as listed; a denied call does not run and the agent sees the
denial. Arguments cannot be edited. Observed execution shows each call by its
tool and file, the lines it takes out and puts in, every other argument with its
type, and the exact request behind one press. A character that does not show
stands in a box with its name. The normal Studio claim,
receipt and duplicate-resolution behavior applies; a concurrent loser receives
409. Before a resumed approval executes any pending effect, Studio validates the
complete admission ledger, including the waiting run, and the adapter compares
its recorded revision with the current harness snapshot. A mismatch returns 409
without executing the effect, emitting another start or calling the provider.
The adapter requires the bound approval ID for that run, checkpoint and reviewed
calls. A native harness approval ID alone cannot authorize continuation.
This pre-effect refusal releases Studio's continuation claim; failures after
execution begins retain it for explicit recovery. The harness independently
validates and claims its durable suspension. The adapter never supplies an
automatic approval handler.

## Boundaries

- Sessions are append-only. Edit, retry, checkpoint fork and thread copy are not
  supported by the harness's public session API; Studio refuses them with 409
  instead of replaying effects or pretending to branch a conversation. Start a
  new thread instead. Cancel action `rollback` and multitask strategy `rollback`
  are also refused with 409 before cancellation, scheduling or deletion. Plain
  interrupt-cancel remains available and keeps the admitted turn and its events.
  The guards use the stored workflow, even if its manifest entry is removed or
  redeclared. Rerun of any run that named a session is refused: an append is not a
  replay. A stateless run with no named session may rerun in a fresh session.
  A server-default rollback strategy is treated as reject, allowing idle sends
  and refusing busy ones. Explicit rollback remains refused. Interrupt sends
  validate tail, history and predecessor revision evidence, including the live
  tail's admission, before cancelling any live turn. After cancellation the final
  snapshot is checked again before the successor starts.
- Automatic age/size retention never deletes Omega Agents runs or events,
  including cancelled turns. Its report lists `skippedRunIds`, and `bytesAfter`
  can remain above the size cap. Studio cannot prove that a harness session has
  been erased, so it conservatively retains this ledger until explicit deletion.
- Thread deletion is refused while a turn waits at an approval. Otherwise it
  durably tombstones the entry/session pair before deleting Studio history; later
  runs naming it are refused, including stateless requests and after restart.
  For a thread with at least one run whose entry Studio lists as an
  `omega-agent` entry, Studio's Delete dialog offers "Also erase the agent's
  saved transcript", checked by default. Checked, Studio sends
  `DELETE /studio/v1/threads/{threadId}?eraseTranscript=true`: after the
  tombstone and before deleting Studio history, the adapter calls the harness's
  `purgeOmegaAgentSession` for every session the thread used, under the agent
  workspace's `.omega/agents/sessions`. The answer's `transcriptsErased` counts
  the transcripts removed. If an erase is refused (a busy session, an unsafe
  path, or an agent entry that is not loaded) the answer is 409 and Studio
  deletes nothing; the conversation no longer continues in Studio, and Delete
  can be tried again. Unchecked, the transcript stays on disk.
  Memory is opt-in; saved notes belong to a workspace scope that other sessions
  may share, so Delete never erases them. Run
  `omega agents purge --workspace <absolute-dir> --memory <scope>` to erase all
  stored notes in that scope, including those used by other conversations.
  Purge can refuse busy or unsafe paths; it does not disable future memory writes.
- Workflow presets, workflow breakpoints and workflow state editing are not
  configuration mechanisms for this adapter. Configure the handle factory.
- There is no fabricated graph of future model choices. The graph declaration is
  empty; the execution view lists only observations from the selected run.
- `--content-lane=off` removes streamed model and tool content from observations.
  Run state (including final replies and pending approval arguments) remains local,
  as it does for workflow entries. Observation data is bounded by the harness's
  public observation mapper.
- An interrupted side effect is not automatically retried or reconciled. Inspect
  it and use the harness's explicit reconciliation API. Continue cannot grant an
  approval or replay an arbitrary checkpoint.
- Deterministic/scripted-provider tests are not live-provider evidence. The
  browser test drives the built CLI and real worker; it captures raw handle
  emissions independently, compares their mapped ids with the displayed ids,
  restarts at a pending approval and checks a repeat-sensitive file edit.

This package is private in the source workspace. These are checkout coordinates,
not a claim that a registry package is published. Release coordinates are applied
by the repository's distribution tooling under the `@futureagi` scope.
