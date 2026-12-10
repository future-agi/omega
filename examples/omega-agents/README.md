# Omega Agents examples

Two complete agents built with `createOmegaAgent` from `@omega/agent-harness/agents`. Each one works on real files in its own workspace and uses the whole harness: a todo plan, a declared specialist it delegates to, long-term memory written by one session and recalled by another, an approval policy on every write, and a check of its own that decides whether the result is accepted. The harness code lives in `packages/agent-harness`; these folders hold only the example agents, their fixture files and their tests.

| Example | What it does | Run it |
| --- | --- | --- |
| [research-report](research-report/README.md) | Answers a research question from three source files, with two specialists working at once, and writes a report your check verifies line by line against the sources | `node examples/omega-agents/research-report/index.mjs` |
| [coding-task](coding-task/README.md) | Fixes a bug in a small project; the source edit waits for a reviewer, who approves it from a second process; the project's own tests decide | `node examples/omega-agents/coding-task/index.mjs` |

Both run with no API key: a scripted model plays every agent, and its replies are computed from what the tools actually returned. Build the repository first (`pnpm install && pnpm build`), then run from the repository root. Each example prints its workspace path and keeps the workspace, so you can open what the agent wrote.

To run one on a real model, set `OMEGA_LIVE_VERTEX=1` with a Vertex AI service-account key in `OMEGA_VERTEX_CREDS` (or `OMEGA_LIVE_MODEL=<vendor>:<model>` with that vendor's key). A real model decides for itself, so it may plan differently, and the example's check may reject what it produces; that is the check doing its job.

Tests, one per example, run each example as a separate process and read the results back from disk:

```bash
node --test examples/omega-agents/research-report/index.test.mjs examples/omega-agents/coding-task/index.test.mjs
```

CI runs both through `examples/docs/components/omega-agents/research-example.test.ts` and `coding-example.test.ts` (`pnpm docs:snippets`). The [Omega Agents guide](../../docs/public-docs/components/omega-agents.md) covers the API, the defaults and what is not built yet.
