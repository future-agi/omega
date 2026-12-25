# Use these docs from a coding agent
<!-- page: type=meta status=ready -->

Point Claude Code, Codex, Cursor and other coding agents at the docs of the Omega checkout you have. What an agent reads is built from the same pages you read here, from the same commit.

Omega is generally available on npm: `@future-agi/omega` is the CLI, and `@future-agi/omega-core` and `@future-agi/omega-sdk` are the libraries an application imports. [Installation](installation.md) names the current release, and `npm view @future-agi/omega version` prints it. Give a coding agent these docs for the version you use rather than assuming its training data covers that version's APIs.

## What an agent can read

Build the site in your checkout. The build writes these next to the HTML pages:

<!-- verified-by: docs/public-docs/site/tests/discovery.test.mjs -->
<!-- verified-by: docs/public-docs/site/tests/emit-markdown.test.mjs -->
```bash
node docs/public-docs/site/build.mjs --out .omega/docs-site
```

| File | What it holds |
| --- | --- |
| `llms.txt` | The site index and the instructions for coding agents: one line per page when those fit its 50 KB (with leads, or by title), otherwise each section's index file (`llms-<section>.txt`, or its parts) with its page count |
| `OMEGA-RULES.md` | The agent rules and the most-used signatures, small enough for a system prompt |
| `<page>.md` | Each page as Markdown, next to its HTML: the page's twin |
| `llms-full.txt` | Every page's twin, in sidebar order; when that is over 4 MB, the list of the per-section files that hold them |
| `llms-small.txt` | The concept and core-component pages, for a small context window |
| `llms-omega.txt` | An index of the Omega framework pages only, one line each, in under 100 KB |

The rules come from one source, [`_agents/rules.md`](../_agents/rules.md). Each rule links the page that explains it and a file CI runs that proves it.

On a page, the **Copy page** menu opens the page's Markdown twin, or copies it when the site is served over HTTP. On a site built with an absolute base URL, the same menu opens the page in Claude, ChatGPT or Cursor with a prompt that names the twin's URL.

## Connect the local docs server

`scripts/docs/mcp/server.mjs` is a docs server for coding agents, over MCP on stdio. It serves the docs of your own checkout, so the answers match the code you have. Its tools include `search_docs`, `get_page`, `get_options`, `get_symbol` and `submit_feedback`, and every answer carries the page's canonical URL and the commit it was built from. The configurations below start it with its auto-build option, so it builds the site on the first call when the site is missing or stale.

Add it to your agent. The configurations name the server `omega-docs`; replace `/path/to/omega` with the absolute path of your checkout, which `node scripts/docs/mcp/server.mjs links` prints:

<!-- tabs sync=agent -->
<!-- tab: Claude Code -->
<!-- include: examples/docs/get-started/mcp/claude-code.sh -->
```text
# Claude Code: run this once from the root of your Omega checkout.
# --scope user makes the docs available in every project on this machine.
claude mcp add --transport stdio --scope user omega-docs -- node "$PWD/scripts/docs/mcp/server.mjs" --auto-build
```
<!-- tab: Codex -->
<!-- include: examples/docs/get-started/mcp/codex.toml -->
```toml
# Codex: add to ~/.codex/config.toml, with /path/to/omega replaced by the absolute path of your
# Omega checkout (`node scripts/docs/mcp/server.mjs links` prints it).
[mcp_servers.omega-docs]
command = "node"
args = ["/path/to/omega/scripts/docs/mcp/server.mjs", "--auto-build"]
startup_timeout_sec = 20
```
<!-- tab: Cursor -->
<!-- include: examples/docs/get-started/mcp/cursor.json -->
```json
{
  "mcpServers": {
    "omega-docs": {
      "type": "stdio",
      "command": "node",
      "args": ["${workspaceFolder}/scripts/docs/mcp/server.mjs", "--auto-build"]
    }
  }
}
```
<!-- tab: VS Code -->
<!-- include: examples/docs/get-started/mcp/vscode.json -->
```json
{
  "servers": {
    "omega-docs": {
      "type": "stdio",
      "command": "node",
      "args": ["${workspaceFolder}/scripts/docs/mcp/server.mjs", "--auto-build"]
    }
  }
}
```
<!-- tab: Windsurf -->
<!-- include: examples/docs/get-started/mcp/windsurf.json -->
```json
{
  "mcpServers": {
    "omega-docs": {
      "command": "node",
      "args": ["/path/to/omega/scripts/docs/mcp/server.mjs", "--auto-build"]
    }
  }
}
```
<!-- tab: Zed -->
<!-- include: examples/docs/get-started/mcp/zed.json -->
```json
{
  "context_servers": {
    "omega-docs": {
      "command": "node",
      "args": ["/path/to/omega/scripts/docs/mcp/server.mjs", "--auto-build"],
      "env": {}
    }
  }
}
```
<!-- tab: Gemini CLI -->
<!-- include: examples/docs/get-started/mcp/gemini-cli.json -->
```json
{
  "mcpServers": {
    "omega-docs": {
      "command": "node",
      "args": ["/path/to/omega/scripts/docs/mcp/server.mjs", "--auto-build"],
      "timeout": 60000
    }
  }
}
```
<!-- /tabs -->

Cursor's file goes in `.cursor/mcp.json` and VS Code's in `.vscode/mcp.json`, with the checkout open as the workspace. The others go in the client's own settings file. A test checks that each configuration runs `scripts/docs/mcp/server.mjs` with `node`; CI does not run the `claude mcp add` command. The same tools also work from a terminal, for example `node scripts/docs/mcp/server.mjs search "approval handler"`.

## Give an agent the skills

`skills/` holds agent skills in the Agent Skills format, a `SKILL.md` per folder:

| Skill | Use it to |
| --- | --- |
| [`omega-core`](../../../skills/omega-core/SKILL.md) | Run agents the four supported ways, switch providers, and test with no API key |
| [`omega-migrate-from-langchain`](../../../skills/omega-migrate-from-langchain/SKILL.md) | Port a LangChain.js agent |
| [`omega-migrate-from-langgraph`](../../../skills/omega-migrate-from-langgraph/SKILL.md) | Port a LangGraph.js graph to a workflow |
| [`omega-migrate-from-openai-agents`](../../../skills/omega-migrate-from-openai-agents/SKILL.md) | Port an OpenAI Agents SDK project |
| [`omega-migrate-from-mastra`](../../../skills/omega-migrate-from-mastra/SKILL.md) | Port a Mastra project |
| [`omega-migrate-from-vercel-ai-sdk`](../../../skills/omega-migrate-from-vercel-ai-sdk/SKILL.md) | Port AI SDK server code |
| [`omega-migrate-from-genkit`](../../../skills/omega-migrate-from-genkit/SKILL.md) | Port a Genkit project |
| [`omega-integration-author`](../../../skills/omega-integration-author/SKILL.md) | Add or document an integration and choose its evidence badge |

Every code block in a skill is included from a file CI runs, and a test checks that each block still matches its file.

The repository root is also a Claude Code plugin that ships these skills (`.claude-plugin/`). To install it from your checkout, run these in a terminal. They are not run by CI:

```text
claude plugin marketplace add /path/to/omega
claude plugin install omega@omega
```

Other agents read a skill as a plain Markdown file: give them its path.

## Give your project an AGENTS.md

A project that uses Omega can tell its coding agents where the Omega docs are. Copy this template to your project as `AGENTS.md` and fill in the path of your checkout:

<!-- include: examples/docs/get-started/AGENTS.template.md#L10-L26 -->
```markdown
This project uses Omega, a TypeScript agent framework. This template uses a source checkout for docs and examples. Read the Omega docs below before you write or change Omega code, and prefer them to memory.

## Where the Omega docs are

The Omega checkout for this project is `<omega-checkout>`. Use the first of these that works:

1. The `omega-docs` MCP server, if it is configured. Its `search_docs`, `get_page` and `get_options` tools answer from the docs of the exact commit in the checkout. Every answer carries a `canonical` URL: cite it.
2. The built docs: `<omega-checkout>/.omega/docs-site/OMEGA-RULES.md` (the rules and the most-used signatures), then `llms.txt` in the same directory. Follow the **Index** links under the relevant section heading to find the page's `.md` twin. If the directory is missing, build it from the checkout with `node docs/public-docs/site/build.mjs --out .omega/docs-site`.
3. The skill `<omega-checkout>/skills/omega-core/SKILL.md`, and the migration skills next to it when this project is moving from another framework.

## Rules

- Run one agent once with `runAgent`. For an application, use `createOmega` and its run and session methods. For a governed long-running process, use `defineHarness` and the handle it starts.
- For an application using a local source build, import `<omega-checkout>/packages/core/dist/index.js` by absolute path. The release package name is `@future-agi/omega-core`; workspace names resolve through the checkout's links, not through npm.
- A model is a `vendor:model` string such as `openai:gpt-6-luna`, and each vendor reads its key from its own environment variable. Never write a key into code.
- Test agents with no API key: a scripted model provider, then assert which tools ran and what the model was shown.
- When the docs and your memory disagree, the docs win. When the docs and the Omega code disagree, the code wins: report the page with the MCP server's `submit_feedback` tool, or say so in your answer.
```

## Build the quickstart with your agent

<!-- prompt: Build the Omega quickstart with your coding agent -->
```text
I have a clone of the Omega repository at /path/to/omega. Omega is generally available on npm as
`@future-agi/omega` (the CLI), `@future-agi/omega-core` and `@future-agi/omega-sdk`. Read its docs
before writing code, not your memory.

1. In the checkout, run `pnpm install && pnpm build`, then build the docs:
   `node docs/public-docs/site/build.mjs --out .omega/docs-site`.
2. Read .omega/docs-site/OMEGA-RULES.md and skills/omega-core/SKILL.md.
3. Write an agent with one tool, run it once with runAgent, and test it with a scripted model
   provider, with no API key. Assert which tool ran and what the model was shown.
4. Tell me which docs pages you used, by their canonical URL.
```

## Next steps

<!-- cards -->
- [Quickstart](quickstart.md): Your first agent, with no API key.
- [Ways to run an agent](ways-to-run.md): The four supported ways, and when to use each.
- [Install the VS Code and Cursor extension](editor-extension.md): Omega chat in the editor sidebar, from a release `.vsix`.
- [From LangChain](migrate/from-langchain.md): Port an agent from another framework.
- [75 · Read Omega's docs with an agent](../../../examples/cookbook/75-read-omega-docs-with-an-agent/README.md): An Omega agent that answers from these docs through the local docs server.
<!-- /cards -->
