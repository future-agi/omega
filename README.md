<a id="omega"></a>

<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/omega-hero-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/readme/omega-hero-light.png">
  <img alt="Omega — Next-generation framework for long-running, proactive, ever-running AI agent teams." src="docs/assets/readme/omega-hero-light.png" width="100%">
</picture>

<br>

[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-34D399?style=flat-square&labelColor=0c0f19)](LICENSE)
[![Node runtime](https://img.shields.io/badge/node-%3E%3D22.18-4F7BFF?style=flat-square&labelColor=0c0f19&logo=nodedotjs&logoColor=8FB0FF)](docs/public-docs/get-started/installation.md)
[![TypeScript & Python](https://img.shields.io/badge/SDKs-TypeScript%20%26%20Python-4F7BFF?style=flat-square&labelColor=0c0f19&logo=typescript&logoColor=8FB0FF)](sdks/python/omega_client/README.md)
[![Docker Ready](https://img.shields.io/badge/docker-compose%20ready-34D399?style=flat-square&labelColor=0c0f19&logo=docker&logoColor=34D399)](docs/public-docs/deploy/docker.md)

<br>

[Docs](docs/public-docs/index.md) · [Install TUI](#install--launch-tui-chat-auto-updating) · [Quickstart](#60-second-quickstart) · [Code Examples](#build-in-typescript-multi-agent-teams--ever-running-agents) · [Benchmarks](#verified-frontier-benchmarks) · [Comparisons](#how-omega-compares-memory--agent-harnesses) · [Architecture](#architecture) · [Why Always Omega](#why-always-omega) · [Cookbook](examples/cookbook/README.md)

</div>

---

Legacy agent frameworks were built for single-turn chatbots: you prompt, they answer, and the process dies. They wait to be poked, lose state on a crash, forget across sessions, and break down the moment real work spans hours, days, or a team of specialists.

**Omega is the next-generation open-source TypeScript and Python framework built for long-running, proactive, ever-running AI agent teams.** Give an agent — or an entire autonomous organization — a goal, connect your tools and memory, and let them plan, act proactively on schedules and live events, persist across crashes, collaborate as a team, and drive real outcomes continuously.

- **Goal-driven autonomy** — hand over an objective, budget, and guardrails; Omega decomposes the mission into parallel tracks, delegates to specialists, adapts around obstacles, and keeps pushing until the goal is achieved.
- **Proactive & ever-running** — engineered for always-on agents that wake on webhooks, Slack/WhatsApp events, schedules, and sleep-time memory dreaming, surviving crashes across hours, days, and weeks via durable workflows and tenant leases.
- **True multi-agent teams** — scale from a single powerhouse agent to coordinated societies with specialist roles, peer collaboration, structured debate, elastic crews, shared spend budgets, and live steering.
- **Complete, unified stack** — native **Omega Memory** (`30` pluggable stores, `10M+`-token horizon with opt-in BAR-Mem `reconstructive: true`, zero vector DB), `400` OSS connectors + virtual MCP router (`-82.04%` prompt tokens), isolated Docker/browser/desktop execution, `33` model providers, `44` TypeScript packages (`33` workspace packages) + Python SDK, auto-updating TUI (`omega chat`), and visual Studio.

<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/omega-constellation-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/readme/omega-constellation-light.svg">
  <img alt="Omega autonomous team lifecycle: Set the Goal, Form the Team, Act Proactively, Run Forever, Ship Outcomes" src="docs/assets/readme/omega-constellation-light.svg" width="100%">
</picture>

<br>

<p><img src="docs/assets/readme/hero.gif" width="820" alt="Terminal recording: an autonomous three-agent SRE, Reviewer, and Developer team investigates a live checkout outage in parallel, dynamically spawns a follow-up specialist squad when the first lead proves downstream, traces deploy d-4812 setting payment timeout to 0 ms, and delivers the root cause and fix under one shared budget."></p>

<p><sub>Live runtime demo with scripted stand-ins playing the models; the multi-agent orchestration, team delegation, and budget engine are real. <a href="examples/docs/readme/hero-demo.ts">Read the script</a> · <a href="#build-in-typescript-multi-agent-teams--ever-running-agents">See TypeScript examples</a>.</sub></p>

</div>

## 60-Second Quickstart

### Install & Launch TUI Chat (Auto-Updating)

Install the standalone `omega` CLI and launch the interactive terminal agent in under a minute (requires Node.js <!-- n: node-declared -->>=22.18.0<!-- /n -->):

<!-- verified-by: scripts/release/install-remote.test.mjs -->
```bash
# 1-line installer from GitHub Releases (SHA-256 verified against SHA256SUMS.txt, self-updating → ~/.local/bin/omega)
curl -fsSL https://raw.githubusercontent.com/future-agi/omega/main/scripts/install-remote.sh | sh -s -- --github

# Or via Homebrew (macOS / Linux)
brew install future-agi/tap/omega

# Or build from source
git clone https://github.com/future-agi/omega.git && cd omega && pnpm install && pnpm build
```

> **npm package (`@future-agi/omega`):** `npm install -g @future-agi/omega` is publishing next; use the 1-line GitHub Releases installer, Homebrew tap, or source build above today.

Connect any of <!-- n: connect-vendors -->33<!-- /n --> model providers (or Vertex AI / Ollama) and start chatting (`33.2 ms` CLI cold start, `34.9 ms` TUI first-frame):

<!-- verified-by: examples/docs/get-started/setup.test.ts -->
```bash
omega setup          # guided provider & model setup
omega chat           # launch the interactive TUI chat
```

**Built-in SHA-256-verified auto-updates + 1-command rollback:** standalone bundle installs check for newer releases asynchronously without blocking startup, verify every tarball's SHA-256 before atomic staging and swap, and preserve the previous release so you can revert instantly:

<!-- verified-by: packages/cli/src/update/auto-update.test.ts -->
```bash
omega update                  # check for a newer release
omega update --yes            # verify SHA-256 and update in place
omega update rollback         # revert to the previous version in 1 command
```

Set `OMEGA_NO_AUTO_UPDATE=1` (or `OMEGA_AUTO_UPDATE=0`) to keep background checks read-only, or `OMEGA_NO_UPDATE_CHECK=1` to disable all update checks.

### Option B: Docker stack (`docker compose up`)

Run the agent HTTP server and local Omega Studio with only Docker installed. CI builds and smoke-tests all six images on every pull request:

<!-- verified-by: .github/workflows/docker-publish.yml -->
```bash
git clone https://github.com/future-agi/omega.git && cd omega
cp .env.example .env                                   # add your vendor key
docker compose up --build -d                           # server :4100, Studio :4110
docker compose exec omega-studio cat /data/serve-token # Studio bearer token
```

Open `http://localhost:4110` and paste the token. `GET /health` needs no token; every other call sends `Authorization: Bearer <token>`. Both services bind to `127.0.0.1`, run as the unprivileged `node` user, and serve the bundled support-desk sample until you mount your own project at `/app/project`.

| Service | Image & Dockerfile | Start command |
| --- | --- | --- |
| `omega-server` | `ghcr.io/future-agi/omega-server` ([`docker/agent-server.Dockerfile`](docker/agent-server.Dockerfile)): headless `omega serve` API | `docker compose up` |
| `omega-studio` | `ghcr.io/future-agi/omega-studio` ([`docker/studio.Dockerfile`](docker/studio.Dockerfile)): Studio web app and API | `docker compose up` |
| `omega-cli` | `ghcr.io/future-agi/omega-cli` ([`Dockerfile`](Dockerfile)): `omega` CLI and TUI | `docker compose --profile cli run --rm omega-cli <command>` |
| `omega-sandbox` | `ghcr.io/future-agi/omega-sandbox` ([`docker/sandbox.Dockerfile`](docker/sandbox.Dockerfile)): **Local/self-hosted tool container (Node <!-- n: node-tested -->22<!-- /n --> + Python 3, no network, read-only root)** — distinct from Future AGI Cloud's multi-tenant `runsc` Hosted Sandboxes | `docker compose --profile sandbox up -d` |
| `omega-computer-use` | `ghcr.io/future-agi/omega-computer` ([`docker/computer-use`](docker/computer-use/Dockerfile)): desktop container (`uid 1000`, no network) | `docker compose --profile computer-use up -d` |
| `omega-browser-takeover` | Local-build dev image `omega-browser-takeover:dev` ([`docker/browser-takeover`](docker/browser-takeover/Dockerfile), `docker-compose.yml` only — not pushed to GHCR; loopback + VNC/CDP auth) | `docker compose --profile computer-use up -d` |

[Docker deployment guide →](docs/public-docs/deploy/docker.md)

### Option C: Build from source, CLI, and Python SDK

Requires Node.js release 22.18 or later (CI tests Node <!-- n: node-tested -->22<!-- /n -->), pnpm <!-- n: pnpm-version -->10.12.1<!-- /n -->, and Git ([Installation](docs/public-docs/get-started/installation.md)).

```bash
git clone https://github.com/future-agi/omega.git
cd omega
pnpm install && pnpm build
```

Run the incident-team outage proof below with no API key:

<!-- verified-by: examples/docs/readme/incident-team.test.ts -->
```bash
node --import tsx --import ./examples/docs/_shared/preload.ts \
  examples/docs/readme/incident-team-output.ts
```

Try the terminal agent offline from the checkout root with the `echo` backend:

<!-- verified-by: examples/docs/get-started/setup.test.ts -->
```bash
omega_checkout="$PWD"
omega() { node "$omega_checkout/packages/cli/dist/index.js" "$@"; }
echo "hello there" | omega chat --backend echo --json
```

On a real backend, `omega chat` connects to <!-- n: connect-vendors -->33<!-- /n --> vendors or Vertex AI ([Terminal agent tutorial](docs/public-docs/tutorials/terminal-agent.md)). For Python clients against `omega serve`, see the zero-dependency Python 3.10+ SDK in [`sdks/python/omega_client`](sdks/python/omega_client/README.md).

## Build in TypeScript: Multi-Agent Teams & Ever-Running Agents

> **Installing from npm:** Install published packages under the `@future-agi` scope (e.g. `npm install @future-agi/omega-core`). The `@omega/*` names in the in-repo examples below are local workspace names — do **not** install `@omega/*` from npm (that scope belongs to third parties).

### 1. Run a multi-agent team (`defineCrew`)

Define specialist agents once, connect their tasks through `context`, and kick off the team with a single call ([full file](examples/docs/orchestration/crew/crew.ts)):

<!-- include: examples/docs/orchestration/crew/crew.ts#L3-L34 -->
```ts
import { agent, createOmega, createProviderFromModel, defineCrew } from "@omega/core";

export async function main() {
  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [
      agent({ id: "researcher", name: "Researcher", instructions: "Find facts.",
        model: "openai:gpt-4o-mini" }),
      agent({ id: "writer", name: "Writer", instructions: "Write plainly.",
        model: "openai:gpt-4o-mini" })
    ]
  });
  const crew = defineCrew({
    app,
    tasks: [
      {
        id: "research",
        agent: "researcher",
        description: "List two facts about {topic}.", // (1)
        expectedOutput: "Two short bullet points."
      },
      {
        id: "summary",
        agent: "writer",
        description: "Write one sentence about {topic} for {audience}.",
        expectedOutput: "One sentence.",
        context: ["research"] // (2)
      }
    ]
  });
  return crew.kickoff({ topic: "tides", audience: "children" }); // (3)
}
```

1. `{topic}` and `{audience}` bind dynamically at kickoff — reuse the same specialist team across any input or schedule.
2. `context: ["research"]` passes the Researcher's output directly to the Writer automatically.
3. `crew.kickoff(...)` orchestrates the team under shared budgets, tracing, and guardrails — swap in any of <!-- n: connect-vendors -->33<!-- /n --> model providers per agent.

### 2. Run ever-running, crash-durable background agents (`DurableRunController`)

Submit a goal once into durable storage; background workers claim, execute, and resume runs across crashes, restarts, and separate processes ([full file](examples/docs/orchestration/durable-runs/smallest-example.ts)):

<!-- include: examples/docs/orchestration/durable-runs/smallest-example.ts#L3-L35 -->
```ts
import {
  DurableRunController,
  DurableRunWorker,
  FileDurableRunStore,
  createOmega,
  createProviderFromModel
} from "@omega/core";

export async function main(storePath = ".omega/runs.json") {
  const app = createOmega({ providers: [createProviderFromModel("openai:gpt-4o-mini")] });
  const controller = new DurableRunController({
    runtime: app.runtime, // (1)
    store: new FileDurableRunStore(storePath) // (2)
  });

  const triage = {
    id: "ticket-triage",
    name: "Ticket triage",
    instructions: "Reply with the ticket's category and urgency in one sentence.",
    model: "openai:gpt-4o-mini",
    tools: []
  };
  const queued = await controller.submit(triage, {
    input: "Ticket 102: I was charged twice for one order."
  });
  console.log(`submitted ${queued.agent.id}: ${queued.status}`);

  const worker = new DurableRunWorker({ controller, workerId: "worker-1" }); // (3)
  const result = await worker.run();
  for (const run of result.runs) console.log(`${run.status}: ${run.output?.content}`);
  console.log(`${result.workerId} ran ${result.dispatched}, then stopped: ${result.stoppedReason}`);
  return { queued, result };
}
```

1. `controller.submit(...)` persists the goal and state immediately without blocking the caller.
2. `FileDurableRunStore` checkpoints every step to disk (swap in Postgres/SQLite + multi-node tenant leases for clustered fleets).
3. `DurableRunWorker` drains queued goals continuously and recovers automatically if a worker restarts mid-run.

Explore more runnable examples: [multi-agent handoffs](examples/docs/concepts/b/multi-agent-patterns.ts) · [self-improving agents](examples/docs/concepts/b/self-improvement.ts) · [hierarchical incident team](examples/docs/readme/incident-team.ts) · [durable crash recovery](docs/public-docs/concepts/durability.md).

## Scale from one agent to an ever-running autonomous organization

Start with a single goal-driven agent and scale all the way to persistent, multi-agent organizations on the exact same runtime:

| Stage | Pattern | What you unlock | Guide |
| --- | --- | --- | --- |
| `01` | **Autonomous agent** | A goal-driven agent with tools, persistent memory, and session continuity via `runAgent`. | [Quickstart →](docs/public-docs/get-started/quickstart.md) |
| `02` | **Proactive & always-on** | Crash-resumable durable workflows, event/webhook/Slack/WhatsApp triggers, schedules, and sleep-time memory dreaming. | [Durable workflows →](docs/public-docs/concepts/durability.md) |
| `03` | **Collaborative team** | Multi-agent societies with dynamic role routing, specialist handoffs, peer collaboration, and debate. | [Societies →](docs/public-docs/orchestration/society.md) |
| `04` | **Autonomous organization** | Hierarchical goal trees, elastic parallel crews, shared USD spend budgets, tenant leases, and live human steering. | [Goal trees →](docs/public-docs/how-to/multi-agent/verify-a-task-tree.md) |

### Omega Agents: workspace agents in one call

`createOmegaAgent` from `@omega/agent-harness/agents` assembles a workspace agent with bounded file tools, a todo plan, named sessions, local memory, and approval on every write. Specialists, MCP servers, a sandboxed shell, and durable approvals are opt-in, with no host shell by default.

<!-- verified-by: examples/omega-agents/research-report/index.test.mjs -->
```bash
node examples/omega-agents/research-report/index.mjs   # plan, memory, checked report
```

<!-- verified-by: examples/omega-agents/coding-task/index.test.mjs -->
```bash
node examples/omega-agents/coding-task/index.mjs       # reviewer fix, test-gated
```

[Omega Agents guide →](docs/public-docs/components/omega-agents.md) · [Workspace examples →](examples/omega-agents/README.md)

<a id="verified-frontier-benchmarks"></a>
## Frontier benchmarks (archived December 2026)

Archived December 2026 external-harness evaluations of the open-source Omega runtime, harnesses, and memory engine across **20 evaluated suites** (raw per-task artifacts are archived separately and available on request; they are not committed to this repository): **14 full-suite `#1` external evaluations** (9 in the table + 5 in the protocol drawer below), **5 paired/subset suites** (`MCP-Bench` `90–96/104`, `WebVoyager` `n=150`, `Video-MME` `n=900`, `ConvoMem` `n=600`, and `Living Action Memory` `40×5`), and **1 transparently disclosed non-`#1` external ceiling** (Terminal-Bench 4.1, rank `#4`). Every row discloses its exact scope, grader class / harness provenance, underlying model(s), paired control, and comparability boundary.

> **Grader-class & opt-in disclosures:**
> - **OSS `pnpm bench` vs. archived external runs:** Per [`bench/README.md`](bench/README.md), local OSS `pnpm bench` scorer ports marked `PORT`, `OURS`, or `UNKNOWN` are **local results, never official benchmark scores** (specifically `gaia-validation` is `UNKNOWN`, `tau2-bench` covers `tau2-telecom` only as `OURS`, and `webvoyager` is `OURS`; `LongMemEval-S`, `BEAM`, `LoCoMo10`, `MAB`, `AutomationBench`, `Aider`, `ViDoRe`, `Mem-Gallery`, `MCP-Bench`, `tau3`, `SWE-bench Multilingual`, and `TB 4.1` are not in the 20-suite OSS `pnpm bench` catalog). Every row below labels its exact harness provenance.
> - **BAR-Mem is opt-in (`reconstructive: true`):** All December 2026 memory `#1` measurements (`LongMemEval-S`, `BEAM 10M`, `MAB @262K`, `LoCoMo10`) use opt-in BAR-Mem active reconstructive retrieval (`reconstructive: true` in `packages/core/src/contexts.ts` / `packages/memory/src/barmem/*`). Default memory mode leaves `reconstructive: false` for byte-identical compatibility; see [Memory systems compared](docs/public-docs/help/background/memory-comparison.md) for the July–August 2026 default-store head-to-head baseline.

| Domain | Benchmark & Scope | Archived Result | Grader Class & Provenance | Margin, Backbone & Comparability Protocol |
| --- | --- | --- | --- | --- |
| **Multi-Agent** | GAIA Validation (165/165) | **#1 · 96.97%** (160/165) | Archived Dec-2026 external GAIA harness (artifacts on request); OSS `pnpm bench gaia-validation` is local port (`UNKNOWN` in `bench/README.md`) | 3-lead cross-family ensemble (GPT-6 Astra, Grok 4.6, Claude Opus 5 + Claude Opus 5 verifier; `$1.22/task`, `+3.03 pp` over strongest solo lead Grok 4.6 `93.94%`); statistically superhuman (`p = 0.007488 < 0.01`, 95% CI `[93.10%, 98.70%]` > `92.0%` human ref); L1 `98.11%`, L2 `97.67%`, L3 `92.31%` |
| **Terminal (2.0)** | Terminal-Bench 2.0 (89/89 · Harbor 0.24.0) | **#1 · 85.39%** (76/89) | External Harbor `0.24.0` (`OFFICIAL` class in `bench/README.md`; archived Dec-2026 run, artifacts on request) | Two-vendor Cross-Family Fusion (GPT-6.2 Astra + Claude Fable 5.2 skeptic vs single-harness leaderboard peers; 0 retries, `92.76%` KV hit, `$0.80/task`); `+0.69 pp` over prior `#1` NexAU-AHE (`84.7%`) — 95% CI `[76.60%, 91.26%]` overlaps `84.7%`. Separate secondary diagnostic: `87.36%` (`76/87`) excl. 2 EOL bitrot containers |
| **Terminal (4.1)** | Terminal-Bench 4.1 (66/66 · 63 CPU + 3 GPU) | **#4 · 65.15%** (43/66) | External Harbor `0.24.0` (not in OSS `pnpm bench` catalog; archived Dec-2026 run, artifacts on request) | Cross-Family Fusion (CPU `66.67%` `42/63`, `1/3` GPU, `94.30%` KV hit; beats `#6` GPT-6.2 Astra Codex `62.1%` & Antigravity CLI `64.5%`; transparently disclosed below 5-trial `#1` Copilot Fusion `71.2%` & `#2` `65.8%`) |
| **Coding** | SWE-bench Multilingual (300/300 · 9 langs) | **#1 · 79.33%** (238/300) *(vs Dec-2026 leaderboard)* | External SWE-bench Multilingual harness (not in OSS `pnpm bench` catalog; archived Dec-2026 run, artifacts on request) | **Matched paired-60 control:** `86.67%` vs `mini-SWE-agent 2.4.6` `83.33%` (`+3.33 pp`, `2W/0L`, `p = 0.50`, non-significant). Full 300/300 on Dec-2026 GPT-6.2 Astra across 41 repos (`+6.63 pp` vs older swebench.com leaderboard peers as of Dec 2026: Gemini 3 Flash `72.7%` / Opus 4.6 `72.0%`; Wilson 95% LB `74.39%`) |
| **Policy Agents** | tau2-bench v1.0.1 (2,224 eps · 3 domains) | **#1 · 90.79% p^1** · 83.68% p^4 | External `tau2-bench v1.0.1` harness (artifacts on request); OSS `pnpm bench tau2-bench` covers `tau2-telecom` only (`OURS`, "never official" per `bench/README.md`) | Uniform Claude Opus 5.5 with GPT-5.6 Sol (low) UserSim (paired `+1.72 pp` p^1 / `+3.75 pp` p^4 vs OFF; external taubench.com leaderboard uses GPT-5.2 UserSim); Airline `87.50%`, Retail `86.18%`, Telecom `98.68%` |
| **Multi-Server MCP** | Accenture MCP-Bench (28 live endpoints · partial `90–96/104`) | **Partial cohort · 0.7675** / 0.7641 | External MCP-Bench harness (not in OSS `pnpm bench` catalog; partial cohort, artifacts on request) | Virtual MCP router (Claude Fable 5.2, `90` base / `96` unlocked w/ Maps; `8` tasks need U.S. NPS key): paired `+0.0713` vs OFF (`p = 2.74e-11`), `-82.04%` prompt tokens, `4.58x` fewer tool calls |
| **Tool Use** | BFCL v4 Multi-Turn (800/800 · 4 splits) | **#1 · 81.50%** (652/800) | External BFCL v4 harness (`OFFICIAL` class in `bench/README.md`; archived Dec-2026 run, artifacts on request) | Matched Claude Opus 5.5: `+13.12 pp` over baseline (`p = 9.10e-21`), `-78.5%` irrelevance errors |
| **Text Memory** | LongMemEval-S (500/500 · dual judges) | **#1 · 97.00%** · 96.80% J2 | External dual-judge harness, **opt-in BAR-Mem (`reconstructive: true`)** (not in OSS `pnpm bench` catalog; artifacts on request) | Requires opt-in `reconstructive: true` (`false` by default in `packages/core/src/contexts.ts`). Zero vector DB; `0` ingest LLM calls configuration scores `96.40%` J1 / `96.80%` J2 with `-77.55%` prompt tokens and `100%` abstention (`30/30`) |
| **10M Memory** | BEAM 10M (200/200 · 115.68M tokens) | **#1 · 71.50%** Partial · 69.66% Strict | External BEAM harness, **opt-in BAR-Mem (`reconstructive: true`)** (not in OSS `pnpm bench` catalog; artifacts on request) | Requires opt-in `reconstructive: true` (`false` by default). `0` ingest LLM calls, `659.2x` compression, `99.86%` verbatim quote grounding (`+5.10 pp` over matched prior `#1` Mastra OM `66.4%`); leads 100K–1M too |
| **SaaS Workflows** | AutomationBench Public-600 (600/600) | **#1 · 63.00%** (378/600) | External AutomationBench harness (not in OSS `pnpm bench` catalog; archived Dec-2026 run, artifacts on request) | 6 enterprise domains (Claude Fable 5.2); Workflow-OS v9.1-Fast (Claude Opus 5.5) hits `60.50%` at `2.87x` speedup (`92.9 s` vs `267.5 s`) and `68.83%` cross-model pass@2 union |
| **Policy KB** | tau3 Banking Knowledge (776 eps) | **#1 · 74.23% p^1** · 55.67% p^4 | External tau3 harness (not in OSS `pnpm bench` catalog; archived Dec-2026 run, artifacts on request) | Query-blind under GPT-5.6 Sol (low) UserSim (`+23.71 pp` vs OFF, `p = 6.53e-16`, `-56.9%` KB calls); Policy-OS v7.0 hits `99.98%` rule grounding |

<details>
<summary>Full benchmark protocol, additional archived suites (20 total), and comparability disclosures</summary>

- **5 additional full-suite `#1` external evaluations** (bringing full-suite `#1` standings to `14`, matching [futureagi.com/platform/omega](https://futureagi.com/platform/omega); archived external harnesses, artifacts on request, not in the OSS `pnpm bench` catalog):
  - **Aider Polyglot-225** (`225/225`, `6` languages, zero hidden-test visibility): `#1` **94.67%** (`213/225` on Claude Opus 5.5, C++ `100%`, Python `97.06%`, Rust `96.67%`) with isolated data-only grader firewall (`8/8` tamper attempts blocked); matched bare seed scores `94.22%` (`212/225`, `+1` task lift; `+6.67 pp` over older GPT-5 high `88.0%`).
  - **ViDoRe V1 / V2 / V1+V2 / V3** (`22` splits, `n=7,442`, `$0` cloud GPU): `#1` **92.74% / 78.15% / 88.57% / 67.97%** (`+16.98 pp` on v2, `p = 1.59e-52`).
  - **Mem-Gallery** (`20/20`, `n=1,711`): `#1` **88.27%** Judge / `90.48%` R@5 (`+9.79 pp` vs Naive Caption).
  - **MAB @262K** (`200/200`, opt-in BAR-Mem `reconstructive: true`): `#1` **96% Single-Hop / 62% Multi-Hop** (`+41.00 pp` over C-BM25 on multi-hop).
  - **LoCoMo10** (`1,986` Qs, Cat 1–5, opt-in BAR-Mem `reconstructive: true`): `#1` **98.64% J1 / 96.17% J2** (Cat 5 abstention `94.62%`).
- **4 additional paired/subset evaluations** (5 total with `MCP-Bench` above; strictly separated from full-suite `#1` standings):
  - **Hardened Computer Use (WebVoyager `n=150` subset of `643`)**: **54.00%** (`81/150`) strict overall and **74.77%** (`80/107`) on non-CAPTCHA executable tasks (`+18.69 pp` paired over raw Playwright, `p = 3.59e-5`, zero CAPTCHA bypass), plus **30/30 (100%)** adversarial dual-origin traps blocked with `0/10` benign false positives (OSS `pnpm bench webvoyager` uses local grader class `OURS` in `bench/README.md`).
  - **Video-MME (`n=900` stratified 1/3 cohort of `2,700`)**: **91.22%** (`821/900`) w/o subtitles (`+17.44 pp` vs subtitle-only).
  - **ConvoMem (`n=600` subset)**: **89.33%** (`536/600`; Long `86.67%` vs FC128k `44.33%`; abstention at >150 convs `76%` vs `92%` sparse RAG).
  - **Living Action Memory (internal `40×5` recurring workflow suite)**: Pass@1 `65.0%` → **81.5%** (`92.74%` steady-state across non-shifted episodes).
- **Runtime & CLI Performance**: `33.2 ms` CLI cold start, `34.9 ms` TUI first-frame dispatch (`1,527 ms` full PTY Ink TUI boot across `40/40` PTY slash commands and `7` TrueColor themes), `191.8 KB gz` Studio UI initial chunk (`898.0 KB gz` Vite bundle total), and `0/10,000` unauthorized irreversible tool calls under the cryptographic pre-commit gate.
- **Comparability and honesty disclosures**:
  - **Single non-`#1` external ceiling (Terminal-Bench 4.1, `66/66`)**: Held transparently at **65.15%** (`43/66`, rank `#4`) while Stage-1 fusion tuning completes; not claimed as `#1`.
  - **TB 2.0 CI & Cross-Family Fusion**: `85.39%` (`76/89`, 95% CI `[76.60%, 91.26%]`) is `+0.69 pp` over prior `#1` NexAU-AHE (`84.7%`), which lies inside Omega's 95% CI, and uses a two-vendor Cross-Family Fusion harness against single-harness leaderboard peers. The `87.36%` (`76/87`) figure is a separate secondary diagnostic excluding 2 EOL bitrot containers.
  - **Model-generation & UserSim comparability**: SWE-bench Multilingual (Dec-2026 GPT-6.2 Astra) and Aider Polyglot-225 (Claude Opus 5.5) are reported alongside both older public leaderboard entries (as of Dec 2026) and matched-backbone paired controls (`+3.33 pp`, `2W/0L`, `p = 0.50`, non-significant on SWE-bench paired-60; `+1` task over `94.22%` bare seed on Aider). `tau2-bench` and `tau3` ran paired on/off controls under uniform GPT-5.6 Sol (low) UserSim (disclosed separately from external leaderboard GPT-5.2 UserSim).
  - **BAR-Mem opt-in vs. default memory mode**: All December 2026 `#1` memory figures require opt-in `reconstructive: true` (`packages/core/src/contexts.ts` defaults it to `false`). July–August 2026 default-store (`reconstructive: false`) measurements — including head-to-head runs against cognee 1.4.0 and Mem0 2.0.15 — are documented separately in [Memory systems compared](docs/public-docs/help/background/memory-comparison.md) and [Memory evaluation](docs/memory/05-evaluation.md).
  - **ViDoRe Mode B**: Two-stage local retrieve-then-rerank pipeline (`8.38 GB` RAM) compared against single-stage visual bi-encoders; Mode A serverless default scores `81.14%` (v1 hard) / `76.02%` (v2).
  - **Paired/subset external suites**: `MCP-Bench` (`90/104` base and `96/104` unlocked with Google Maps; `8` remaining tasks require an external U.S. NPS key), `WebVoyager` (`n=150` subset of `643`), `Video-MME` (`n=900`), `ConvoMem` (`n=600`), and `Living Action Memory` (`40×5`) are reported as paired/subset evaluations, not full-suite `#1` standings.

</details>

## How Omega compares: Memory & Agent Harnesses

### Memory Engines: Omega Memory vs Mem0, Zep, Supermemory, Letta & Mastra OM

Apache-2.0 Omega ships **Omega Memory** built in — a zero-vector-DB episodic and semantic memory engine (`$0` self-hosted across <!-- n: memory-backends -->30<!-- /n --> pluggable stores, `0` ingest LLM calls required). **Opt-in disclosure:** The archived December 2026 BAR-Mem accuracy measurements below require opting into active reconstructive retrieval (`reconstructive: true` in `packages/core/src/contexts.ts`, powered by `packages/memory/src/barmem/*`; default is `reconstructive: false`). For July–August 2026 head-to-head measurements of Omega's default store mode (`reconstructive: false`) against cognee `1.4.0` and Mem0 `2.0.15`, see [Memory systems compared](docs/public-docs/help/background/memory-comparison.md) and [Memory evaluation](docs/memory/05-evaluation.md).

| Memory Engine | Archived Accuracy & Efficiency | Architecture & Features | Cost & TCO (OSS & Managed Cloud) |
| --- | --- | --- | --- |
| **Omega Memory** *(opt-in BAR-Mem `reconstructive: true`; default `false`)* | **`#1` `97.00%`** LongMemEval-S (`96.40%` J1 / `96.80%` J2 with **`0` ingest LLM calls**, **`-77.55%` prompt tokens**, **`<50 ms` P50 recall**); **`#1` `98.64%` J1 / `96.17%` J2** LoCoMo10 (`+3.17 pp` vs Supermemory `93.0%`); **`#1` `71.50%` Partial / `69.66%` Strict** BEAM 10M (`659.2×` compression, `+5.10 pp` vs matched Mastra OM `66.4%`); **`#1` `96%` SH / `62%` MH** MAB @262K *(archived Dec-2026 external harnesses; artifacts on request)* | Zero vector DB, zero embeddings required, opt-in BAR-Mem (`reconstructive: true`), <!-- n: memory-backends -->30<!-- /n --> pluggable stores, free Bitemporal Graph UI, automated Dreaming (`$0` BYOK) | **OSS Apache-2.0 `$0`** self-hosted · Future AGI Cloud: **`$0` retrieval**, **`$62.50/mo` managed (`$29/mo` BYOK)** |
| **Mem0** | Metered Add + Retrieval extraction pipeline | Graph Explorer & Dream paywalled behind `$249/mo` Pro | Starter `$19/mo` · Pro `$249/mo` · **`$249–$400+/mo`** (Omega **73–83% cheaper** managed, `$0` OSS) |
| **Zep** | `1 credit = 350 bytes` (`$5,750–$7,670/GB` ingested); `$0` retrieval (`1–7d` API logs) | Bi-temporal graph (Graphiti); limited sleep-time consolidation; no native multimodal | Flex `$125/mo` · Flex Plus `$375/mo` · **`$562.50+/mo`** (Omega **88% cheaper** managed, `$0` OSS) |
| **Supermemory** | Matched refs: `93.0%` / `90.8%` LoCoMo10 (`-3.17 pp` vs Omega J2); `94.0%` Sonnet 5.5 / `91.4%` GPT-6.2 Sol LongMemEval-S | `$5/1M` searches · `$5/1M` text · `$10/1M` rich (PDFs/S3/HIPAA gated to Scale); no bitemporal graph or automated Dreaming | Pro `$19` (3 seats) · Max `$100` · **`$399/mo` Scale floor** (Omega **83% cheaper** managed, `$0` OSS) |
| **Letta Cloud** | Per-agent caps (`+$0.10/active agent/mo`), `50 MiB/repo` cap | Sleep-time compute tied to Letta runtime; `$20/seat/mo` team tax | Pro `$20/mo` · Teams Pro `$20/seat/mo` · **`$600+/mo`** (Omega **89% cheaper** managed, `$0` OSS) |
| **Mastra OM** | Matched prior `#1` on BEAM 10M: `66.4%` Partial / `64.6%` Strict (Omega Memory **`+5.10 / +5.06 pp`**) | Observational memory using ingest-time LLM calls (vs Omega `0` ingest LLM calls) | Open-source self-hosted (`$0` license + ingest LLM token cost) |

### Omega CLI & Agent Harness: Same-Model Head-to-Head (`deepseek/deepseek-v4.1-flash-1017`)

Strict apples-to-apples comparison: every harness below ran the **exact same model** (`deepseek/deepseek-v4.1-flash-1017`), identical unmodified Harbor `0.24.0` containers, and stock headless flags — zero model advantage:

| Harness | TB 2.0 Full (`89/89`) | TB 2.0 Hard (`30`) | TB 4.1 Hard Panel (`k16`) | Median Wall (TB 2.0) | Capabilities Beyond Single-Loop CLI |
| --- | --- | --- | --- | --- | --- |
| **Omega CLI & Agent Harness (`omega chat`)** | **74.16%** (`66/89`) | **66.67%** (`20/30`) | **`#1` · 43.75%** (`7/16`, `0` caps, `3` exclusive solves) | **564 s** (`21.3%` faster than Claude Code) | Multi-agent teams, ever-running workflows, Omega Memory (<!-- n: memory-backends -->30<!-- /n --> stores), virtual MCP router (`-82.04%` tokens), `33.2 ms` CLI |
| **Claude Code (`2.1.325`)** | `64.04%` (`57/89`) | `40.00%` (`12/30`) | `25.00%` (`4/16`, `6` turn + `3` time caps) | `717 s` | Single-agent coding CLI (Omega **`+10.12 pp`** TB 2.0, **`+26.67 pp`** Hard, **`1.75×`** TB 4.1 `k16`, **`-31.1%`** fewer calls) |
| **LangChain DeepAgents (`0.2.16`)** | `60.67%` (`54/89`) | `46.67%` (`14/30`) | `18.75%` (`3/16`, `8/16` recursion crashes) | `607 s` | Agent CLI (Omega **`+13.49 pp`** TB 2.0 `p = 0.043`, **`+20.00 pp`** Hard, **`2.33×`** TB 4.1 `k16`, zero crashes) |
| **Pi (`1.7.0`)** | `74.16%` (`66/89`) | `63.33%` (`19/30`) | `25.00%` (`4/16`, `0` caps) | `316 s` | Fast, low-cost single-agent loop (`$0.23/solved`); Omega leads **`+3.34 pp`** TB 2.0 Hard & **`1.75×`** TB 4.1 `k16` + adds teams, workflows & memory |
| **OpenCode (`1.19.6`)** | `75.28%` (`67/89`) | `66.67%` (`20/30`) | `18.75%` (`3/16`, `2` time limits) | `421 s` | Fast, low-cost single-agent loop (`$0.21/solved`, TB 2.0 tie `p = 1.0`); Omega leads **`2.33×`** (`4–0` paired) on TB 4.1 `k16` + adds teams, workflows & memory |

- **Matched-model speed vs Stock Codex (`k16` same model & containers):** With Omega's sticky KV-cache prefixing (`94.30%` KV cache hit rate), Omega runs **`2.19×` faster than Stock Codex** (`973.5 s` vs `2,133.0 s`).
- <sub>Protocol notes: TB 2.0 (`89/89`, `445` trials, Dec 3 uncached prior to sticky-KV caching; Omega `$0.71/solved`, Claude Code `$0.52`, DeepAgents `$0.41`, Pi `$0.23`, OpenCode `$0.21`) and TB 4.1 `k16` (`80` trials, Dec 2 internal hard panel) ran identical `deepseek/deepseek-v4.1-flash-1017` across all five harnesses. Frontier cross-family Terminal-Bench 2.0 (`85.39%`, `76/89`) is reported separately in [Frontier benchmarks (archived December 2026)](#verified-frontier-benchmarks) above.</sub>

## Architecture

Everything runs in your own Node.js process, against your vendor keys and your database, under Apache-2.0.

<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme/omega-architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/readme/omega-architecture-light.svg">
  <img alt="Omega layered architecture diagram covering Surfaces, Orchestration, Memory, Tools and Models, Runtime Core, and the Autonomy and Control Spine" src="docs/assets/readme/omega-architecture-light.svg" width="100%">
</picture>

</div>

### Capabilities

| Capability | What ships in Omega | Docs |
| --- | --- | --- |
| **Long-running & proactive workflows** | Crash-resumable durable workflows, event/webhook/Slack/WhatsApp handlers, sleep-time memory dreaming, `maxConcurrency`, wait deadlines, and multi-node tenant leases. | [Durability →](docs/public-docs/concepts/durability.md) · [Workflows →](docs/public-docs/orchestration/workflows.md#workflows-as-steps) |
| **Autonomous teams, debate & elastic crews** | Plan goals into dynamic DAGs, route by role fit, collaborate across specialists, run structured debate, and spin up elastic parallel crews under one shared budget. | [Societies →](docs/public-docs/orchestration/society.md) · [Cost & budgets →](docs/public-docs/production/cost-and-budgets.md) |
| **Adaptive goal trees & structured contracts** | Automatically split complex missions into parallel child agents, enforce optional domain predicates, and bind JSON Schema, Zod, or Standard Schema outputs with auto-repair. | [Goal trees →](docs/public-docs/how-to/multi-agent/verify-a-task-tree.md) · [Structured output →](docs/public-docs/components/structured-output.md) |
| **Omega Memory & <!-- n: memory-backends -->30<!-- /n --> memory stores** | Long-horizon memory (opt-in BAR-Mem `reconstructive: true`, default `false`; `0` ingest LLM calls, zero vector DB) or <!-- n: memory-backends -->30<!-- /n --> stores behind one interface (Postgres/pgvector, SQLite, Redis, Qdrant, Neo4j) with 7 embedders. | [Memory stores →](docs/public-docs/integrations/memory/index.md) · [Embeddings →](docs/public-docs/memory/embeddings.md) |
| **MCP client/server, virtual router & Tool Forge** | `400` OSS connectors (`171` native REST + `227` remote MCP + `2` local/curated; `2,235` typed tools; Future AGI Cloud/EE catalogs `2,405` connectors separately), virtual MCP router (`-82.04%` prompt bloat), expose agents over stdio/HTTP, and opt into sandboxed Tool Forge synthesis. | [MCP server →](docs/public-docs/integrations/tools/mcp-server.md) · [Tool forge →](docs/public-docs/components/tool-forge.md) |
| **Approvals, guardrails & isolated sandboxes** | Fail-closed approval policies with risk thresholds, secret/PII/regex guardrails, cryptographic pre-commit gates, run middleware, and isolated Docker, browser, and desktop sandboxes. | [Approvals →](docs/public-docs/components/approvals-and-hitl.md) · [Guardrails →](docs/public-docs/production/security-guardrails.md#guardrails) · [Middleware →](docs/public-docs/components/middleware-and-wrappers.md#run-middleware) |
| **Auto-updating CLI/TUI, Studio UI & Python SDK** | <!-- n: cli-families -->91<!-- /n --> CLI command families (`omega chat`, `omega dev`, `omega serve`), `33.2 ms` startup, local visual graph Studio, and zero-dependency Python client. | [CLI reference →](docs/public-docs/reference/cli.md) · [Python SDK →](sdks/python/omega_client/README.md) |

## Model providers

Pass any `vendor:model` string—Omega speaks OpenAI Responses, Anthropic Messages, OpenAI-compatible Chat Completions, Vertex AI Gemini, Amazon Bedrock Converse, Cohere, IBM watsonx.ai, and SAP AI Core. CI verifies every prefix below against recorded wire formats ([test](examples/docs/get-started/hello.test.ts)):

| Vendor | Prefix Example | Environment Variable |
| --- | --- | --- |
| OpenAI | `openai:gpt-4o-mini` | `OPENAI_API_KEY` |
| Anthropic | `anthropic:claude-sonnet-4-6` | `ANTHROPIC_API_KEY` |
| Google Gemini | `google:gemini-3.5-flash` | `GEMINI_API_KEY` |
| Groq | `groq:openai/gpt-oss-120b` | `GROQ_API_KEY` |
| OpenRouter | `openrouter:qwen/qwen3-coder` | `OPENROUTER_API_KEY` |
| xAI | `xai:grok-4` | `XAI_API_KEY` |
| DeepSeek | `deepseek:deepseek-chat` | `DEEPSEEK_API_KEY` |
| Mistral | `mistral:mistral-large-latest` | `MISTRAL_API_KEY` |
| Azure OpenAI | `azure:my-gpt-4o` | `AZURE_OPENAI_API_KEY`, `AZURE_OPENAI_ENDPOINT` |

Also routes `vertex:<model>` ([Vertex AI](docs/public-docs/integrations/models/vertex-ai.md)), `ollama:<model>` ([local setup](docs/public-docs/how-to/models/use-a-local-model.md)), `bedrock:<id>` ([AWS Bedrock](docs/public-docs/integrations/models/aws-bedrock.md)), `cohere:` ([Cohere](docs/public-docs/integrations/models/cohere.md)), `watsonx:` ([IBM watsonx.ai](docs/public-docs/integrations/models/watsonx.md)), `sap-ai-core:` ([SAP AI Core](docs/public-docs/integrations/models/sap-ai-core.md)), and the [models.dev catalog](docs/public-docs/integrations/models/models-dev.md). See [Models and providers](docs/public-docs/components/models-and-providers.md) for custom provider objects.

<details>
<summary>Source</summary>

The prefix routes, endpoints, key variables and the missing-key refusal (`packages/core/src/models.ts:6855-6865`, `packages/core/src/models.ts:7061-7144`); an `azure:` call without a key sends no credential header (`packages/core/src/azure-openai-endpoint.ts:136-142`); `runAgent` builds the provider from the model string when you pass no providers (`packages/core/src/framework.ts:2951-2976`).

Tool approval follows the explicit policy, risk threshold and destructive annotation (`packages/core/src/runtime.ts:11226-11259`); the default threshold is high (`packages/core/src/runtime.ts:2445`). The keyless cases run in `examples/docs/readme/approval-policy.test.ts`.

</details>

## What you can build

Every showcase and cookbook recipe below runs from a checkout with no API key and is tested by CI on every pull request.

| Project | What happens |
| --- | --- |
| [Engineering team](docs/public-docs/showcases/engineering-team.md) | A planner splits a feature across engineers; tests they cannot edit judge the output. |
| [Research society](docs/public-docs/showcases/research-society.md) | Researchers run in parallel; a check keeps only claims grounded in source text. |
| [Support organization](docs/public-docs/showcases/support-org.md) | Triage routes to specialists; a non-duplicate refund waits for manager approval. |
| [Document Q&A (RAG)](examples/cookbook/26-document-qa-rag/README.md) | Answers over Markdown, CSV, and HTML with exact chunk citations. |
| [Approval-gated ops agent](examples/cookbook/12-approval-gated-ops-agent/README.md) | Ships to staging; your approval handler blocks production deploys. |
| [Payment saga](examples/cookbook/42-payment-saga/README.md) | Resumes after a crash without double-charging; failed orders roll back cleanly. |
| [CI release gate](examples/cookbook/54-ci-release-gate/README.md) | Promotes an agent only when its contract, evals, and health check pass. |
| [Slack and WhatsApp handlers](examples/cookbook/63-slack-and-whatsapp-handlers/README.md) | One on-call agent across both apps; invalid signatures and unknown senders are refused. |

[Browse by use case](docs/public-docs/get-started/use-cases.md) · [<!-- n: tutorial-pages -->22<!-- /n --> tutorials](docs/public-docs/get-started/use-cases.md) · [All <!-- n: cookbook-recipes -->73<!-- /n --> recipes](examples/cookbook/README.md) · [All showcases](docs/public-docs/showcases/index.md) · [Omega Hub](docs/public-docs/showcases/community.md)

## Why always Omega

Stop stitching together an orchestration wrapper, a separate memory SaaS, a workflow engine, an MCP proxy, and a bespoke coding CLI. **Omega is built to be the one next-generation framework you reach for on every AI agent project** — from a single always-on assistant to an entire autonomous organization running 24/7 ([architecture comparison](docs/public-docs/get-started/why-omega.md#how-omega-compares)):

| What you're building | Why Omega is the ultimate framework |
| --- | --- |
| **Ever-running, proactive autonomous agents** | Durable crash-resumable workflows, webhooks, Slack/WhatsApp handlers, sleep-time memory dreaming, and multi-node tenant leases — engineered to run for weeks, not seconds. |
| **Multi-agent teams & autonomous organizations** | Dynamic role-based societies, specialist delegation, peer debate, elastic parallel crews, hierarchical goal trees, and shared USD spend budgets in one runtime. |
| **Deterministic workflows, graphs & pipelines** | Stateful branching workflows, retries, wait deadlines, structured output contracts, and pause/resume HITL approvals — without boxing you into rigid static-only graphs. |
| **Long-horizon 10M-token memory** | **Omega Memory** (opt-in BAR-Mem `reconstructive: true`, default `false`: `97.00%` LongMemEval-S, `71.50%` BEAM 10M, `0` ingest LLM calls, zero vector DB) plus <!-- n: memory-backends -->30<!-- /n --> pluggable memory stores out of the box. |
| **Interactive TUI & autonomous coding agents** | Auto-updating `omega` CLI & TrueColor TUI (`33.2 ms` startup, `34.9 ms` TUI first-frame), `33` model providers, `85.39%` Terminal-Bench 2.0 (Cross-Family Fusion; `+0.69 pp` over prior `#1` NexAU-AHE `84.7%`, within 95% CI) and `79.33%` SWE-bench Multilingual (Dec-2026 leaderboard; matched paired-60 `+3.33 pp`, `p = 0.50`). |
| **Enterprise MCP, browser & computer-use automation** | Native MCP client/server, `400` OSS connectors (`2,405` Cloud/EE catalogued connectors separately), virtual MCP router (`-82.04%` prompt tokens), OpenAPI tools, Tool Forge, and hardened Docker, browser, and desktop sandboxes. |
| **TypeScript, Python & visual Studio** | Zero-lock-in Apache-2.0 monorepo (`44` TypeScript packages — `33` workspace packages under `packages/*` — plus zero-dependency Python client `sdks/python/omega_client`), authenticated `omega serve` HTTP server, `6` Docker images, and local `omega dev` Studio. |

<details>
<summary>Technical architecture & runtime notes</summary>

- **Runtime & SDKs**: Core runtime is TypeScript on Node.js (`>=22.18.0`); Python applications connect via the zero-dependency `sdks/python/omega_client` against `omega serve` (`docker compose up`). `omega dev` serves local visual Studio on loopback; hosted multi-tenant Console lives on the Future AGI platform.
- **Approvals & guardrails**: Approval handlers approve, edit arguments, or refuse when a tool's approval policy and risk threshold require it (`strictGuardrails` blocks unenforced guardrail declarations by default; see [known behaviors](docs/public-docs/help/known-issues.md#guardrails-without-a-check-are-not-enforced)).
- **Memory store matrix**: 21 of <!-- n: memory-backends -->30<!-- /n --> memory stores run conformance tests against real servers/engines/emulators and 9 hosted SaaS stores run against API test harnesses ([store matrix](docs/public-docs/integrations/memory/index.md#compare-the-stores)).
- **Tool Forge**: Opt-in by default; bind forged tools to an isolated sandbox container for production execution.

</details>

**Upgrading from a legacy single-purpose framework?** Drop-in migration guides: [LangChain](docs/public-docs/get-started/migrate/from-langchain.md) · [LangGraph](docs/public-docs/get-started/migrate/from-langgraph.md) · [OpenAI Agents SDK](docs/public-docs/get-started/migrate/from-openai-agents-sdk.md) · [Mastra](docs/public-docs/get-started/migrate/from-mastra.md) · [Vercel AI SDK](docs/public-docs/get-started/migrate/from-vercel-ai-sdk.md) · [CrewAI](docs/public-docs/get-started/migrate/from-crewai.md) · [Genkit](docs/public-docs/get-started/migrate/from-genkit.md) · [Mem0](docs/public-docs/get-started/migrate/memory-from-mem0-and-others.md)

## Open source and the Future AGI platform

This repository is the complete Apache-2.0 framework with zero dependency on private services ([open-core boundary](docs/OPEN-CORE-BOUNDARY.md)).

| Layer | Omega Open Source (`future-agi/omega`) | Future AGI Platform ([details](docs/public-docs/deploy/managed-offering.md)) |
| --- | --- | --- |
| **Runtime & Orchestration** | `44` TypeScript packages (`33` workspace packages under `packages/*`) + Python SDK, `@omega/core`, societies, adaptive goal trees, durable workflows, Omega Memory, <!-- n: memory-backends -->30<!-- /n --> memory stores | Same open-source core, consumed downstream |
| **Connectors & MCP** | `400` OSS connectors (`171` native REST + `227` remote MCP + `2` local/curated; `2,235` typed tools) + virtual MCP router | `2,405` Cloud/EE catalogued connectors (`1,533` spec-generated REST + `872` official MCP servers; `27,058` native typed tools) |
| **Developer Surfaces** | `omega` CLI & TUI, local `omega dev` Studio UI, `omega serve` HTTP server, Python SDK, 6 Docker images | Hosted multi-tenant Omega Console, team RBAC, billing, and organization ops |
| **Execution & Sandboxes** | Self-hosted Docker stack, local container sandboxes, computer-use containers, tenant leases | Managed control plane, warm-pool sandboxes, fleet deployments |
| **Observability** | Local traces + standard OpenTelemetry (`OTEL_EXPORTER_OTLP_ENDPOINT`) | Optional Observe trace export (off unless `FI_API_KEY` and `FI_SECRET_KEY` are both set) |

### Give your coding agent the docs via MCP

Run once from the root of your Omega checkout to attach the commit-matched documentation server to Claude Code:

<!-- include: examples/docs/get-started/mcp/claude-code.sh -->
```text
# Claude Code: run this once from the root of your Omega checkout.
# --scope user makes the docs available in every project on this machine.
claude mcp add --transport stdio --scope user omega-docs -- node "$PWD/scripts/docs/mcp/server.mjs" --auto-build
```

[Setup for Cursor, Windsurf, and other coding agents →](docs/public-docs/get-started/coding-agents.md)

## Documentation & Community

- **Start here**: [Docs home](docs/public-docs/index.md) · [Learning path](docs/public-docs/get-started/learning-path.md) · [Multi-agent patterns](docs/public-docs/concepts/multi-agent-patterns.md) · [Concepts](docs/public-docs/concepts/index.md) · [Self-hosting](docs/public-docs/deploy/self-hosting.md) · [CLI reference](docs/public-docs/reference/cli.md)
- **Step-by-step tutorials (<!-- n: tutorial-pages -->22<!-- /n -->)**:
  - *Multi-agent*: [supervisor team](docs/public-docs/tutorials/supervisor-team.md) · [plan and execute](docs/public-docs/tutorials/plan-and-execute.md) · [support desk](docs/public-docs/tutorials/support-desk.md) · [research assistant](docs/public-docs/tutorials/research-assistant.md) · [coding agent](docs/public-docs/tutorials/coding-agent.md) · [terminal agent](docs/public-docs/tutorials/terminal-agent.md)
  - *Knowledge & data*: [chatbot with memory](docs/public-docs/tutorials/chatbot-with-memory.md) · [document Q&A](docs/public-docs/tutorials/document-qa.md) · [extract documents](docs/public-docs/tutorials/extract-documents.md) · [summarize feedback](docs/public-docs/tutorials/summarize-feedback.md) · [SQL analyst](docs/public-docs/tutorials/sql-analyst.md) · [data analyst](docs/public-docs/tutorials/data-analyst.md)
  - *Tools & production*: [approval workflow](docs/public-docs/tutorials/approval-workflow.md) · [inbox assistant](docs/public-docs/tutorials/inbox-assistant.md) · [agent skills](docs/public-docs/tutorials/agent-skills.md) · [browse the web](docs/public-docs/tutorials/browse-the-web.md) · [computer use](docs/public-docs/tutorials/computer-use.md) · [web chat app](docs/public-docs/tutorials/web-chat-app.md) · [voice agent](docs/public-docs/tutorials/voice-agent.md) · [guard a support agent](docs/public-docs/tutorials/guard-a-support-agent.md) · [ship to production](docs/public-docs/tutorials/ship-to-production.md) · [share your agent](docs/public-docs/tutorials/share-your-agent.md)
- **Production & tenancy**: `omega serve` requires a bearer token on every protected route ([server contract](packages/agent-server/README.md)); [tenancy & identity](docs/public-docs/concepts/tenancy-and-identity.md) and [tenant leases](docs/public-docs/deploy/multinode.md) isolate multi-node writes.
- **Releases & changelog**: Workspace packages follow synchronized semantic versioning ([Changelog](CHANGELOG.md) · [Versioning policy](docs/public-docs/help/versioning.md)).
- **Contributing & security**: Read [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md), and run `pnpm verify` before opening a pull request. File bugs in [GitHub Issues](https://github.com/future-agi/omega/issues/new/choose); report vulnerabilities privately per [SECURITY.md](SECURITY.md).

## License & Telemetry

Licensed under [Apache License 2.0](LICENSE). Update checks and catalog fetches in `omega chat` can be disabled completely ([details](docs/public-docs/get-started/installation.md#what-omega-contacts-on-its-own)). Future AGI tracing activates only when both `FI_API_KEY` and `FI_SECRET_KEY` are set; set `OMEGA_FI_TRACING=off` to disable tracing or `OMEGA_FI_CAPTURE_CONTENT=false` to omit prompts, answers, and tool payloads ([Future AGI tracing](docs/public-docs/integrations/observability/futureagi.md)).

<div align="right"><a href="#omega">Back to top ↑</a></div>
