# A coding agent that fixes a bug in a sandbox

## What it does

A coding agent with three guards. It works only in a throwaway copy of the project, not in the real one. A policy decides every file write: edits under `src/` are approved, edits to the test are denied, and paths outside the copy are refused. When the agent is done, an independent check runs the project's test in the copy, and only if it passes are the changed source files copied back into the project. The demo shows the agent trying to edit the failing test first, being denied, then fixing the bug in `src/math.mjs`.

## Run it with no key

```bash
omega hub run coding-agent
```

Without the Omega command line, in this folder:

```bash
npm install
node main.ts
```

A scripted model plays the coder. The sandbox copy, the policy, the test run and the promotion are real code, using only Node.

It prints:

```text
denied: write_file test.mjs
approved: write_file src/math.mjs
answer: I changed add() in src/math.mjs to add instead of subtract. The test now prints: PASS add(2, 3) = 5
independent check: passed (PASS add(2, 3) = 5)
project src/math.mjs: export const add = (a, b) => a + b;
```

## Run it with your key

```bash
export OPENAI_API_KEY=...
omega hub run coding-agent --live openai:gpt-6-luna
```

Your model gets the same tools, the same policy and the same check. A live run makes at most ten model calls, billed to your account.

## How it works

- `project.ts` writes the buggy project: `add()` subtracts, so `test.mjs` fails.
- `tools.ts` holds `read_file`, `write_file` and `run_tests`, each confined to the sandbox folder. `write_file` is marked as needing approval.
- `policy` in `main.ts` is the approval handler: `src/` yes, the test no, with a reason the model can read.
- `run` copies the project, runs the agent, then runs the check and promotes the changed files only on a pass.
- Teaching version in five steps: the coding agent tutorial in the Omega docs.

## Make it yours

- Point `createProject` at your own repository and change the test command in `tools.ts`.
- Tighten the policy: a size limit, a deny list, or a person in the loop.

After a change, run the test and record the demo again:

```bash
omega hub check coding-agent --record
```
