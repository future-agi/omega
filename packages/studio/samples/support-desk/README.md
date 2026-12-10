# support-desk: Studio's samples

Four agents to open in Omega Studio, written for `vertex:gemini-3.5-flash`. Acme, its orders, numbers and
policies are fictional sample data.

| Agent | Kind | What it shows |
|---|---|---|
| Support | Workflow | Looks up the order, decides what to do (Draft reply), then acts and answers (Write the reply). `write_file` and `issue_refund` ask you first. |
| Research team | Team | A numbers researcher and a policy researcher run side by side, each calling its own tool; a writer answers from both. |
| Order router | Workflow, no model | Fast or slow lane by amount; a person approves the slow lane (not approved, the order is held); Sync to CRM fails the first sync of each order on purpose, so you can retry it (Retry this step on its failure card). |
| Draft and review | Workflow | A loop and a branch: a writer drafts an announcement, a critic checks it against a house style the writer is not shown, and the draft goes back to the writer until the critic approves it, at most 3 passes. Then it is published, or handed to an editor if the last pass still needs work. The map draws the loop as a loop and says how many times each step ran (Aggregated, or each run when Expanded). Publishing and the editor are pretend. |

## Run it

In the project Studio created this sample in (Home > Start from a sample), run `omega dev` there again; Studio
lists the four agents. From the Omega repository, after building (`pnpm --filter "@omega/cli..." build`):

```sh
omega dev -p packages/studio/samples/support-desk
```

In a terminal, Studio opens in your browser. Support, Research team and Draft and review automatically use whichever
model provider credentials are set in your environment: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_API_KEY` (or
`GEMINI_API_KEY`), `OPENROUTER_API_KEY`, `FUTUREAGI_API_KEY` (or `AGENTCC_API_KEY`), or Google Vertex credentials
(`GOOGLE_APPLICATION_CREDENTIALS` / `OMEGA_VERTEX_CREDS` pointing to a service-account key file). Set
`OMEGA_SAMPLE_MODEL` (e.g. `openai:gpt-4o-mini`) to choose a specific `vendor:model`. Without any credentials, Studio
asks for one (Add a model) before a turn starts; a turn that runs anyway fails with one sentence naming what to set. A
key given in Add a model, also one replacing a key a provider refused, is used from the next model call, for as long as
omega dev runs. The Order router needs no key.

What the tools write (the refund note, the refunds log) goes to this folder's `.omega/outbox/`; omega dev keeps its
conversations and the project's key under the project's own `.omega/`. Nothing leaves this machine except the model calls.
