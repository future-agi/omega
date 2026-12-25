---
"@omega/cli": minor
"@omega/core": minor
"@omega/memory": minor
"@omega/sandbox-hosted-provider": patch
"@omega/computer-use-provider": patch
"@omega/studio-adapter-bridge": patch
"@omega/workflow-graph-provider": patch
---
Added: `OMEGA_LOCAL_ONLY=1` keeps prompts, files, chat text and speech on this machine and its private network. Omega refuses a model call, embedding, media or speech call, web search, web page, remote Omega server, remote agent, hosted sandbox, hosted memory store, fine-tuning service, Gateway tool search or trace export at any other address before anything is sent, does not follow redirects, and does not send through an HTTP proxy. The message names the setting, `omega chat -p` and `--json` exit with code 1, and `omega gateway` does not go live when its chat cannot start. `omega provider check --live` now also asks a server on the private network and names the address. MCP servers, connectors, `/pr`, shell commands, and databases your code connects to without HTTP are not covered.

Changed: `omega gateway` says on stderr why its chat cannot start yet, for example without a key. It still goes live.

Upgrade: nothing changes until you set it. Set `OMEGA_LOCAL_ONLY=1` in the environment of each Omega process that must keep its text on this machine. If you use a proxy, add the address of your model server to `NO_PROXY`.
