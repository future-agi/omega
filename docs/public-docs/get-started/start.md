# Start with Omega
<!-- page: type=landing status=ready -->

Choose the entry point for the work you want to do. Omega Agents and the core runtime are different starting paths, not interchangeable servers.

## Choose a starting path

| You want | Start here | Package or import | Checked example |
| --- | --- | --- | --- |
| An assembled agent for work in a folder | [Omega Agents](../components/omega-agents.md#smallest-working-example) | `createOmegaAgent` from `@future-agi/omega-agent-harness/agents` | File read and approved write: `examples/docs/components/omega-agents/quickstart.ts` |
| A workflow of your own in Studio, installed from npm | [Quickstart from npm](quickstart-npm.md) | `defineWorkflow` from `@future-agi/omega-core` | `examples/docs/get-started/npm-quickstart/workflow.ts` |
| Your own tools and application around a model/tool loop | [Core quickstart](quickstart.md) | `runAgent` from `@future-agi/omega-core` | [One tool, one run](../../../examples/cookbook/01-first-agent/README.md) |

Install published packages from the `@future-agi` npm scope, or [build from source](installation.md). Do not install packages from the unrelated `@omega` npm scope.

**Folder work:** supply an existing absolute workspace and an explicit model or provider. Writes need approval; the Agents guide covers memory grants, sessions and decisions recorded in the session.

**Custom loop:** your application chooses tools, storage, approvals and transport. The keyless quickstart checks wiring, not live-model quality.

## Which entry point do I use?

| Entry point | Release package | What it does | What it does not do today |
| --- | --- | --- | --- |
| `runAgent` | `@future-agi/omega-core` | Runs an agent with tools in your Node application | Does not assemble the folder-work tools or open an HTTP server |
| `createOmegaAgent` | `@future-agi/omega-agent-harness/agents` | Assembles workspace tools, todos, limits and write approvals | Does not expose an HTTP endpoint or automatically connect to Studio |
| `omega web` | `@future-agi/omega` | Opens the built-in chat agent's local browser console | Is not Studio, a viewer for arbitrary trace files, or an authenticated public service |
| Studio (`omega dev`) | `@future-agi/omega` | Runs Omega Studio on your machine: loads a Studio project for local runs and inspection | Is not a separate Studio package (the CLI bundles it) or a debugger for any arbitrary agent process; it runs a `createOmegaAgent` handle only through an [`omegaAgentEntry` export](../components/omega-agents-operations.md#studio-and-observation) |
| `omega serve` | `@future-agi/omega` | Serves a Studio project's `/studio/v1` API with bearer-token protection and a SQLite run store | Does not wrap arbitrary `runAgent`/`createOmegaAgent` calls or provision managed infrastructure |

For HTTP around `runAgent`, follow [Embed an agent in a Node server](../deploy/embed-in-a-node-server.md), using the `@future-agi/omega-sdk` facade. An Agents handle needs your own server integration. Browser chat has a separate [web GUI guide](../deploy/web-gui.md).

## Get matching code and docs

These release coordinates identify Omega's published `@future-agi` npm packages. You can also build from source by following [Installation](installation.md). Do not substitute unrelated `@omega/*` registry packages.

The CLI bundles the implementations from `packages/studio`, `packages/agent-server` and `packages/hub`; they are not published separately. The `fx` label does not identify a separately published package either.

Use [version-bound docs and the local docs MCP server](coding-agents.md). Release tooling maps checkout imports to release coordinates; do not hand-rename source imports.

## Keep the services separate

`@future-agi/omega-gateway` is the [messaging/channel gateway](../integrations/channels/gateway.md), not the inference gateway. Managed inference, deployment and platform services have separate availability and access requirements. Installing Omega or starting a local server does not activate them.
