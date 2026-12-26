---
"@omega/cli": patch
---

Fixed: a LangGraph project starts when the `env` of its `langgraph.json` sets an address such as `OPENAI_BASE_URL` or `BILLING_API_BASE`, in a map or in a file such as `.env`. It ended `omega dev` and `omega serve` with "reserved for the host". The address goes to the project's own processes and never into Omega's, and one line at the start says so when a key from your shell goes there. A key typed into Studio or saved with `omega login` does not go there. On a server with `OMEGA_BRIDGE_ENV_PASSTHROUGH` the operator decides where an agent's calls go, so it starts only when that list names an address of the server's own.
