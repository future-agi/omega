# Governed coding agent

The code of the tutorial [Build a governed coding agent](../../../../docs/public-docs/tutorials/coding-agent.md). Each numbered file is one step, and each is a complete program:

| File | Step |
| --- | --- |
| `project.ts` | The sample project the agent fixes: `add()` subtracts, so `test.mjs` fails |
| `01-sandbox.ts` | The built-in file and shell tools, acting through a `LocalSandbox` |
| `02-approval.ts` | An approval policy for every write and every shell line |
| `03-governed.ts` | The agent as a governed process: a workspace, a budget, and a check whose exit code decides |
| `04-audit-trail.ts` | The approval decisions, read back from the governed memory log after a restart |
| `05-lessons.ts` | Lessons from denials, handed to the next run |
| `challenges/` | Solutions to the tutorial's challenges |

The rest is the no-key test harness: `recorded.ts` holds the model's recorded replies, `checkpoint.ts` prints each step's Checkpoint, and the `*.test.ts` files check every step. The toolkit, the sandbox, the shell, the approval gate, the harness and the memory store run for real in every test.

## Run it

From the repository root, with no API key:

```bash
pnpm docs:snippets --only tutorials/coding-agent
node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/tutorials/coding-agent/checkpoint.ts 3
```

On a real model (this calls the vendor and bills your account, and the agent runs the commands your policy approves on your machine, inside the sandbox):

```bash
OPENAI_API_KEY=... node --import tsx examples/docs/tutorials/coding-agent/03-governed.ts
```

Pass another `vendor:model` string as the first argument to use another vendor.

## Use it as a template

Copy `project.ts` and the numbered files into a folder of your own, and point `createProject` at your project instead of the sample. The files import only `@omega/core` and Node built-ins. Inside this checkout the name resolves as it is; outside it, import `<checkout>/packages/core/dist/index.js` instead, as [Installation](../../../../docs/public-docs/get-started/installation.md#your-own-agent-file-source-checkout-or-npm) explains. To keep the no-key checks, copy `recorded.ts`, `checkpoint.ts` and the tests with them: they replay the model with `@omega/core/testing`, and take its id from `examples/docs/_shared/models.ts`.
