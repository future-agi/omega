# Omega documentation

This directory holds the documentation for Omega Core, the open-source half of the Omega split. The user documentation below builds into a static docs site:

```sh
node docs/public-docs/site/build.mjs --out .omega/docs-site
```

## Start here

| Document | What it is |
| --- | --- |
| [Documentation home](public-docs/index.md) | What Omega Core is, what is open source and what needs a hosted server, and a map of every page |
| [Installation](public-docs/get-started/installation.md) | Building from source, `omega doctor`, and what Omega writes, bills and contacts on its own |
| [Quickstart](public-docs/get-started/quickstart.md) | Six small keyless agents, each a step up from the last |
| Local Studio | Run `omega dev --workflow ./workflow.mjs` for a loopback-only workflow canvas; see [`@omega/cli`](../packages/cli/README.md) for module exports and flags |
| [Concepts](public-docs/concepts/index.md) | The terms the rest of the docs use |
| [Cookbook](../examples/cookbook/README.md) | Complete recipes, each with a keyless test |
| [Tutorials](developer-guide/README.md) | A guided path in six chapters. CI runs every tutorial example (`pnpm check:guide-examples`). |

## User documentation

| Folder | Contents |
| --- | --- |
| [`public-docs/get-started/`](public-docs/get-started/installation.md) | Installation, the quickstart, and moving from another framework |
| [`public-docs/concepts/`](public-docs/concepts/index.md) | The concepts, including evidence and receipts, and provider portability |
| [`public-docs/components/`](public-docs/components/agents.md) | One page per core component: agents, models, tools, approvals, sandbox, prompts, streaming, structured output |
| [`public-docs/memory/`](public-docs/memory/index.md) | Memory, one page per component |
| [`public-docs/orchestration/`](public-docs/orchestration/index.md) | Workflows, durable runs, governed processes, handoffs and teams, societies, subagents |
| [`public-docs/production/`](public-docs/production/testing.md) | Testing, evals, observability, governance and audit, self-improvement, benchmarking |
| [`public-docs/how-to/`](public-docs/how-to/index.md) | Task guides, each backed by a recipe or a tested snippet |
| [`public-docs/integrations/`](public-docs/integrations/index.md) | Model providers, tool sources, memory backends, the messaging gateway, voice and realtime, A2A and runtime adapters, robotics |
| [`public-docs/deploy/`](public-docs/deploy/self-hosting.md) | Self-hosting, Docker, the local web GUI, the Telegram bot, multi-node leases, the managed client contract |
| [`public-docs/reference/`](public-docs/reference/cli.md) | The CLI reference, the environment variables, exit codes, the packages, the SDK and core exports |
| [`public-docs/help/`](public-docs/help/troubleshooting/index.md) | Troubleshooting and the FAQ |
| [`memory/`](memory/README.md) | The memory layer in depth: 23 numbered pages from a quickstart to security, plus an index. A CI gate checks its citations and runs its snippets. |
| [`developer-guide/`](developer-guide/README.md) | The tutorials, with their examples in `developer-guide/examples/` |
| [`callbacks/`](callbacks/README.md) | The event contract a host subscribes to. Some of its citations point at files of the private product repository, which are not in this repository. |

## About the project

- [Architecture](../ARCHITECTURE.md)
- [Open-core boundary](OPEN-CORE-BOUNDARY.md): what belongs in this repository and what belongs in the private product repository
- [Decision records](adr/0001-language-and-runtime-backbone.md)
- [Contributing](../CONTRIBUTING.md)
- [Security](../SECURITY.md)
- [Repository migration and history audit](REPOSITORY-MIGRATION.md): what must happen before the repository goes public

## Evidence

The memory reference cites the benchmark evidence in [`programs/memory-eval/`](programs/memory-eval/README.md), and links to two design notes: [`programs/memory-representation/`](programs/memory-representation/README.md) and [`programs/memory-vs-cognee-deep.md`](programs/memory-vs-cognee-deep.md). They are records of measurements and design decisions, not user documentation, and the docs site does not build them.

Nothing in them is a release claim. A benchmark adapter, corpus, fixture or campaign runner is not evidence that a campaign ran; a result counts only when its pinned provenance and grader receipts are kept and reviewed.

## Documentation rules

1. Every code block in a user page comes from a file that a test runs, marked with `<!-- include: path#Lx-Ly -->`. A command block names the test that runs it with `<!-- verified-by: path -->`. `node scripts/check-public-docs.mjs` checks both, and every `path/file.ts:line` citation and relative link.
2. Examples run keyless by default: a scripted model, a local fake or the `echo` model. A live model is opt-in.
3. State current behaviour, including limits and open defects, and cite the code that implements it. Where a fix changed behaviour, name the fix (`F-nnn`).
4. Mark anything that needs a hosted Omega server as such.
5. Keep generated output under the git-ignored `.omega/` directory.
