# Coding task with a reviewer

An agent fixes a bug in `slug-kit`, a one-function project in `workspace/` whose tests fail: `slugify("Hello, World!")` returns `"hello-world-"`. The agent may not touch the tests, and a person reviews every change to the source, from another process if need be. The project's own tests, run by your check in a child process, decide whether the fix is accepted.

## Run it

From the repository root, after `pnpm install && pnpm build`, either in one process:

```bash
node examples/omega-agents/coding-task/index.mjs
```

or with the review in a second process, the way a person would answer later:

```bash
node examples/omega-agents/coding-task/index.mjs --workspace ./coding-ws --until-approval
node examples/omega-agents/coding-task/index.mjs --workspace ./coding-ws --approve    # or --deny
```

Relative `--workspace` paths are resolved from the current working directory in every mode. Run both commands from the same directory (or pass the same absolute workspace path). The first command needs a new or empty directory; `--approve` and `--deny` reopen it without copying the fixture again.

The first command stops with the edit waiting:

```text
before: tests 1 passed, 2 failed
policy memory_remember (onboarding): approved
policy workspace_edit test/slugify-cases.mjs (fix-slugify): denied
policy workspace_edit src/slugify.mjs (fix-slugify): waits for a reviewer
delegation test-reader: completed, CASES: "Q3 2026 plan" -> "q3-2026-plan" | "Hello, World!" -> "hello-world" | "  Release notes " -> "release-notes"
run: suspended after 5 model calls
pending workspace_edit src/slugify.mjs: return title.toLowerCase().replace(/[^a-z0-9]+/g, "-"); => return title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
```

and the second continues it:

```text
review workspace_edit src/slugify.mjs: approved
todo completed: Read the tests and the code
todo completed: Fix src/slugify.mjs
todo completed: Hand the fix to a reviewer
run: completed, 7 model calls in all; answer: Fixed src/slugify.mjs: it now trims the dashes left at both ends. The regression test was not added: test/ is not mine to change. Check it with node --test, as the project notes say.
check: tests 3 passed, 0 failed; test/slugify-cases.mjs unchanged; accepted
```

Run `--approve` once more and it says there is nothing to review: an approval is spent once its turn has run. The exit code is 0 only when the check accepts the fix.

## How it works

1. **Memory.** An `onboarding` session stores how the project is tested. The `fix-slugify` session may read that scope, not write it.
2. **Plan and delegate.** The fix session adds three todos, then in one turn recalls the note, asks the `test-reader` specialist to list the cases in `test/slugify-cases.mjs`, and reads `src/slugify.mjs` itself.
3. **Two edits, two answers.** It proposes a regression test and the fix in one turn. `reviewPolicy` denies anything under `test/` at once and answers `"suspend"` for anything under `src/`. Order matters: once a call is suspended, the later writes of that turn wait for the reviewer too, without the policy being asked.
4. **Durable approvals.** With `durableApprovals: true` a suspended run is saved under the workspace's `.omega/agents/` and the process can exit. `readOmegaAgentSession` shows what waits without taking a claim; `run({ sessionId, resume: { approvalId, decisions } })`, from any process with the same configuration, continues the exact turn: the approved edit runs once, and the model sees it with the earlier denial. A second resume of the same suspension is refused.
5. **Your check.** `checkFix` runs `node --test` in the workspace and hashes the test file. The tests pass only with the fix, and the hash shows the agent did not change what judges it.

The scripted model in `model.mjs` plays both agents and reads where the work stands from the conversation alone, which is what lets a fresh process resume it.

## Files

| File | What it is |
| --- | --- |
| `index.mjs` | The agent, the review policy, the reviewer step, the check and the command line |
| `model.mjs` | The scripted model, the specialist's declaration, and the fix it proposes |
| `workspace/` | The project copied into each new workspace: `src/slugify.mjs`, `test/slugify-cases.mjs` and a README |
| `index.test.mjs` | Proposes in one process, approves in another, refuses a second approval from a third; denies in another run; checks what each step was shown |

## Try this

- Reverse the order of the two edits in `model.mjs`: the test edit then waits for the reviewer instead of being denied at once, and `reviewFix` denies it because the reviewer only approves `src/`.
- Return `true` for `src/` in `reviewPolicy`: no suspension, the fix applies in the first process.
- Run it live with `OMEGA_LIVE_VERTEX=1` and a Vertex AI key in `OMEGA_VERTEX_CREDS`.
