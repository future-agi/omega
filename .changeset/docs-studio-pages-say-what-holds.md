---
"@omega/cli": patch
---

Docs: the Studio and get-started pages now say what the installed `omega` does. [`omega dev`](docs/public-docs/reference/cli/dev.md) says how it loads TypeScript (Node's type stripping, never the project's `tsx`) and what leaves your machine, usage data included. [`omega serve`](docs/public-docs/reference/cli/serve.md) says once when its start lines hold the token. The LangGraph pages say that the npm package runs LangGraph.js graphs, that LangGraph clients call `omega serve` and not `omega dev`, and that a Python graph needs no port.
