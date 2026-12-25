---
"@omega/cli": patch
---

Fixed: a project's own provider address is used. An agent that Omega runs for you now gets a provider's key together with the address and the settings that are set for it in the same place: base URL, organization, project, version, deployment, proxy and custom headers. Earlier `OPENAI_BASE_URL` did not reach an OpenAI Agents project, and a CrewAI project got no key at all.

Upgrade: when a provider's key and its address are both set where you start Omega (for example `OPENAI_API_KEY` and `OPENAI_BASE_URL`), these agents now ask that address and no longer the provider's own: an OpenAI Agents project, a JavaScript LangGraph project whose `langgraph.json` names only the key, an agent under `omega dev` whose `bridge.env` or `OMEGA_BRIDGE_ENV_PASSTHROUGH` names only the key, and an agent under `omega serve` whose `OMEGA_BRIDGE_ENV_PASSTHROUGH` names both. Start Omega with the address empty (`OPENAI_BASE_URL=`) for the old way.

- One line at the start of `omega dev` and `omega serve` names the host whenever it is not the provider's own, or when an address is set and not used. For `omega serve`, `omega doctor` names it before the start when a list has the key without the address.
- On a server the two lists stay exact: when `bridge.env` or `OMEGA_BRIDGE_ENV_PASSTHROUGH` names a key but not its address, the agent starts as before, and the server's log says where the key goes and what to add.
- An OpenAI Agents or CrewAI project that loads its own key or address, for example from a `.env` file, keeps it: a key from your shell goes with the address from your shell, and nothing of your shell's goes beside a key of the project's. For LangGraph, Pydantic AI, Google ADK and the Claude Agent SDK the address from your shell is used as before.
- `omega deploy` says which of these names are set in your shell and not given to the deployment.
- The OpenAI Agents SDK sends its traces to OpenAI, whatever the base URL. When yours names another host, Omega says so in one line, with the switch that stops it: `OPENAI_AGENTS_DISABLE_TRACING=1`.
- A Python auth worker is never given a provider's address. When one is set, the server's log says which host its key goes to.
