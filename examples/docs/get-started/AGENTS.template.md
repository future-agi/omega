# AGENTS.md

<!--
  A template for projects built on Omega. Copy it to the root of your project as AGENTS.md, and
  replace <omega-checkout> with the absolute path of your Omega clone. Coding agents that read
  AGENTS.md (Codex, Cursor and others) then read Omega's own docs before they write Omega code.
  Claude Code reads CLAUDE.md: add the line @AGENTS.md to it to import this file.
-->

This project uses Omega, a TypeScript agent framework. This template uses a source checkout for docs and examples. Read the Omega docs below before you write or change Omega code, and prefer them to memory.

## Where the Omega docs are

The Omega checkout for this project is `<omega-checkout>`. Use the first of these that works:

1. The `omega-docs` MCP server, if it is configured. Its `search_docs`, `get_page` and `get_options` tools answer from the docs of the exact commit in the checkout. Every answer carries a `canonical` URL: cite it.
2. The built docs: `<omega-checkout>/.omega/docs-site/OMEGA-RULES.md` (the rules and the most-used signatures), then `llms.txt` in the same directory. Follow the **Index** links under the relevant section heading to find the page's `.md` twin. If the directory is missing, build it from the checkout with `node docs/public-docs/site/build.mjs --out .omega/docs-site`.
3. The skill `<omega-checkout>/skills/omega-core/SKILL.md`, and the migration skills next to it when this project is moving from another framework.

## Rules

- Run one agent once with `runAgent`. For an application, use `createOmega` and its run and session methods. For a governed long-running process, use `defineHarness` and the handle it starts.
- For an application using a local source build, import `<omega-checkout>/packages/core/dist/index.js` by absolute path. The release package name is `@future-agi/omega-core`; workspace names resolve through the checkout's links, not through npm.
- A model is a `vendor:model` string such as `openai:gpt-4o-mini`, and each vendor reads its key from its own environment variable. Never write a key into code.
- Test agents with no API key: a scripted model provider, then assert which tools ran and what the model was shown.
- When the docs and your memory disagree, the docs win. When the docs and the Omega code disagree, the code wins: report the page with the MCP server's `submit_feedback` tool, or say so in your answer.
