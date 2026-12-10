# Omega examples

## Start here: the cookbook

**[The cookbook](cookbook/README.md)** is where to start. Each recipe is a small, complete agent in its own folder, with a page that explains it, a runnable `index.mjs` and a test. Every recipe runs keyless (a scripted model, a local fake or the CLI's `echo` model), and the ones that call a model can run on a live one when you opt in. Build the repository first (`pnpm install && pnpm build`), then run from the repository root:

<!-- verified-by: examples/cookbook/run-all.mjs -->
```bash
node examples/cookbook/01-first-agent/index.mjs    # one recipe
node examples/cookbook/run-all.mjs                 # every recipe's test, keyless
```

The [Quickstart](../docs/public-docs/get-started/quickstart.md) walks through six of them in order.

## The other examples

Everything else in this folder predates the cookbook. Most of it is useful, but it is not all equal: some runs keyless, some needs a paid model key, some needs Docker, and some is internal tooling that changes your checkout. The tables below say which is which. Unless a row says otherwise, run from the repository root after `pnpm build`. No test runs these examples in CI, except where a row says so.

Model keys are read from the process environment (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, …). To load them from a file, set `OMEGA_ENV_FILE` and use `load-env.sh` (bash) or `load-env.mjs` (node). Neither overrides a variable that is already set.

### Runs keyless

| Example | What it shows | How to run it |
| --- | --- | --- |
| `omega-agents/` | Two complete Omega Agents: research to a checked report, and a coding fix a reviewer approves from a second process. Both use real files, a plan, a specialist, memory, approvals and a check of their own. [Omega Agents](../docs/public-docs/components/omega-agents.md) is the guide. | `node examples/omega-agents/research-report/index.mjs` or `node examples/omega-agents/coding-task/index.mjs`. CI runs both examples' tests through `examples/docs/components/omega-agents/research-example.test.ts` and `coding-example.test.ts`. See its [README](omega-agents/README.md). |
| `harness-os-quickstart/` | A governed harness surviving a hard kill. [Cookbook 44](cookbook/44-crash-recovering-governed-process/README.md) is the tested version. | `node examples/harness-os-quickstart/index.mjs "$ROOT"` twice with the same directory: the first run seeds state, the second recovers it. With no argument it uses a new temporary directory each time. See its [README](harness-os-quickstart/README.md). |
| `harness-os-one-file-agent/` | A governed agent in one file on the `define*` surface | `node examples/harness-os-one-file-agent/index.mjs`. Keep `TMPDIR` set: the sandbox refuses a workspace base reached through the `/tmp` symlink on macOS. |
| `harness-os-tool-skill-memory/` | A governed tool, a signed skill, a memory view and graduation. [Cookbook 20](cookbook/20-measure-before-trust-tools/README.md) is the tested version. | `node examples/harness-os-tool-skill-memory/index.mjs` |
| `multinode/node.mjs`, `multinode/router.mjs` | Tenant leases across processes on one SQLite file (no agent runtime). [Cookbook 73](cookbook/73-multinode-tenant-lease/README.md) is the tested version. | See [`multinode/README.md`](multinode/README.md) |
| `runtime-adapter/` | A neutral runtime adapter and its operator smoke | `pnpm start:runtime-adapter-example` (uses `tsx`). See its [README](runtime-adapter/README.md). |
| `workflow-local-provider/`, `workflow-graph-provider/` | The two workflow providers | `pnpm start:workflow-local-provider-example`, `pnpm start:workflow-graph-provider-example` (use `tsx`) |
| `quickstart.ts` | The old starter: a mock model plus `echo`, ending in a framework-bundle check | `pnpm start:quickstart` (uses `tsx`). It prints about 1,800 lines of JSON; the cookbook is a better first read. |
| `omega.eval.json`, `omega.workflow.json`, `omega.workflow.eval.json`, `omega.approval.workflow.json`, `omega.simulation.json`, `omega.optimize.json`, `omega.workflow.optimize.json` | Portable eval, workflow, simulation and optimization specs for the CLI, on `echo` | From the repository root, because they refer to the root `omega.agent.json`: for example `node packages/cli/dist/index.js eval --spec omega.agent.json --suite examples/omega.eval.json`, or `node packages/cli/dist/index.js workflow run examples/omega.workflow.json` (which writes `.omega/workflow-runs.json` in the current directory). The demo's drafter-to-reviewer route sets `requireApproval`, so that run ends `waiting` on the approval `handoff:draft-review`: `workflow approvals` lists it, and `workflow approve <runId> --approval handoff:draft-review` lets the reviewer run. `omega.workflow.eval.json` carries that approval in its case's `metadata.workflowApprovals`, so `workflow eval examples/omega.workflow.json --suite examples/omega.workflow.eval.json` and `workflow optimize --plan examples/omega.workflow.optimize.json` run straight through; a CLI test (`packages/cli/src/examples-workflow-specs.test.ts`) runs both. [Evals and release gates](../docs/public-docs/production/evals.md) and [Workflows](../docs/public-docs/orchestration/workflows.md) cover the commands. |
| `self-improvement-benchmark/` | Static inputs and an agent spec for a self-improvement benchmark import | See its [README](self-improvement-benchmark/README.md) |
| `knowledge/build-knowledge-memory.mjs`, `knowledge/knowledge-recall.mjs` | Ingesting documents into a `FileMemoryStore`, then recalling from it | `node examples/knowledge/build-knowledge-memory.mjs`. It ingests every `docs/**/*.md`, internal notes included, into `.omega/knowledge/knowledge-memory.json` (`OMEGA_KNOWLEDGE_STORE` moves it). It skips, and names, any page the memory write screen refuses because its excerpt holds a credential-shaped value. For a tested version, see [cookbook 26](cookbook/26-document-qa-rag/README.md). |
| `terminal-bench/omega_tb_agent_selftest.py`, `terminal-bench/tb-diagnose.mjs` | A self-test of the Terminal-Bench agent adapter (CI runs it); a report over a Terminal-Bench jobs directory | `python3 -B examples/terminal-bench/omega_tb_agent_selftest.py` |
| `load-env.sh`, `load-env.mjs` | The `OMEGA_ENV_FILE` loaders described above | `source examples/load-env.sh` |

### Needs a model key

These call a paid model API. None of them reads the cookbook's `OMEGA_LIVE_MODEL` or `OMEGA_LIVE_VERTEX` setting.

| Example | Needs | Notes |
| --- | --- | --- |
| `minimal-agent-runagent.mjs` | `OPENAI_API_KEY` | Exits 2 without it. [Cookbook 02](cookbook/02-tool-calling-agent/README.md) is the keyless version. |
| [`packages/sdk/examples/llm-agent.mjs`](../packages/sdk/examples/llm-agent.mjs) (outside this folder) | `OPENAI_API_KEY`, or `OMEGA_BASE_URL` pointing at another OpenAI-compatible endpoint | `runAgent` and `tool` from `@omega/sdk` on `createOmegaChatModelProvider`. Exits 2 when neither is set. [Cookbook 04](cookbook/04-openai-compatible-endpoint/README.md) is the keyless version. Its sibling `quickstart.mjs` needs no key; see [Governed processes](../docs/public-docs/orchestration/governed-processes.md). |
| `real-speech-smoke.mjs`, `real-voice-runtime.mjs`, `real-voice-turn.mjs` | `OPENAI_API_KEY` | OpenAI speech-to-text and text-to-speech. Exit 2 without the key. [Cookbook 66](cookbook/66-voice-turn/README.md) is a keyless voice turn. |
| `rsi/self-improvement-demo.mjs`, `rsi/memory-archive-restore-demo.mjs` | `OPENAI_API_KEY` | See [`rsi/README.md`](rsi/README.md). The other `rsi/` scripts are internal tooling (below). |
| `society/run-society-live.mjs` | `ANTHROPIC_API_KEY` | Default model `claude-opus-4-8` (`OMEGA_SOCIETY_MODEL` changes it). Exits 2 without the key. |
| `governed-browser-agent-demo.mjs` | `ANTHROPIC_API_KEY`, Playwright with Chromium | A model restricted to the four governed browser tools |
| `chat-evolve.mjs` | `ANTHROPIC_API_KEY`, `tsx` | Imports `packages/core/src`, so plain `node` fails: run it with `npx tsx`. Writes to `OMEGA_MIND_DIR`, or `~/.omega/mind` by default. |
| `voice-evolve.mjs` | `tsx`; `ANTHROPIC_API_KEY` for the live mode | Without a key it runs a deterministic mode. Either way it creates and writes `OMEGA_MIND_DIR`, or `~/.omega/mind` by default. |
| `head-to-head-langgraph/` | `OPENAI_API_KEY` or `ANTHROPIC_API_KEY`; a Python environment with LangGraph and DeepAgents for the `.py` files | The same task in Omega and in LangGraph. There is no README in the folder. |

### Needs Docker

| Example | Needs | Notes |
| --- | --- | --- |
| `multinode/deploy/`, `multinode/prove-two-processes.mjs` | Docker (Compose and a Postgres container); `kind` or Helm for the Kubernetes variants | See [`multinode/README.md`](multinode/README.md) and [Multi-node](../docs/public-docs/deploy/multinode.md) |
| `terminal-bench/` (run scripts), `omega-tb-bridge.mjs`, `omega-tb-bridge2-sv.mjs`, `omega-tb-bridge2.mjs` | Docker, Harbor and a model key | The Terminal-Bench 2 harness and the host-side bridges its adapter spawns. During a run, the scripts' disk guard removes unused Docker networks and dangling images on the host (`examples/terminal-bench/run-tb2.sh:92-99`); `OMEGA_TB_GUARD_NO_PRUNE=1` turns the image prune off. See [`terminal-bench/README.md`](terminal-bench/README.md). |

### Internal tooling

Owner-run research tooling. The `rsi/` scripts change the checkout they run in and need a model key, and most also need Docker and Harbor. Do not run them in a working tree you care about.

| Example | What it does to your machine |
| --- | --- |
| `rsi/bootstrap.mjs` | Spawns `rsi/self-develop.mjs` to propose source changes, attempts reverts (`git checkout`, `git clean`) and git commits, and records spin results as JSON. For reported compiled-source changes it attempts package dist rebuilds with `pnpm`; its child attempts dependency symlinks in worktrees and a `node_modules/.bin/node` symlink write in the target checkout. It refuses a dirty tree (exit 2). Use a throwaway clone; do not invoke this script to avoid these operations. |
| `rsi/framework-rsi.mjs` | Runs a code worker in place and selected Terminal-Bench tasks to compare recorded rewards. It attempts to revert reported paths outside `examples/omega-tb-bridge.mjs`, `examples/terminal-bench/society-roles.json` and `packages/core/src/`, attempts git commits for selected edits and reverts for rejected edits, attempts core dist rebuilds with `pnpm` when core source is touched, and attempts a `node_modules/.bin/node` symlink write in the checkout. Needs `OMEGA_ENV_FILE` with an OpenAI key. Use a throwaway clone; do not invoke this script to avoid these operations. |
| `rsi/society-improve.mjs`, `rsi/society-improve-batch.mjs` | Rewrite `examples/terminal-bench/society-roles.json`, run Terminal-Bench and attempt git commits; commit success is not checked. |
| `rsi/self-develop.mjs` | Runs a coding worker and package tests in a separate git worktree, then may copy selected files back after verification in a second worktree. It attempts dependency-directory symlinks into both worktrees and a `node_modules/.bin/node` symlink write in the target checkout to configure command resolution; dependencies are shared, not isolated. JSON metadata and result-file writes are best-effort. Use a throwaway clone; do not invoke this script to avoid these operations. |
| `rsi/tb2-*.sh` | Call `rsi/society-improve*.mjs` directly or via the sweep to launch Terminal-Bench, rewrite `examples/terminal-bench/society-roles.json` and attempt git commits. Logs go under `/tmp`; the sweep also appends a scorecard there. |
| `fleet-evolve.mjs` | Runs model-backed Terminal-Bench configuration trials over SSH on your own fleet. Before each trial on its assigned node, it attempts `pkill -9 -f 'harbor run'` and `rm -rf` on the remote repository's `jobs/*` and the configured log to clear previous runs; this can kill other Harbor runs and delete their job data. There is no cleanup opt-out: do not invoke this script to avoid these operations. It requires `OMEGA_FLEET_KEY` and nonempty `OMEGA_FLEET_IPS`; no fleet ships with the repository. |
