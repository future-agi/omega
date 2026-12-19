# 81 · Remote Streamable HTTP MCP agent with default-deny allowlist (`battle.training`)
<!-- page: type=recipe status=ready evidence=ci backed-by=examples/cookbook/81-battle-training-mcp/index.test.mjs applies-to=sdk -->

Demonstrates: [MCP notes agent](../16-mcp-notes-agent/README.md) · [Default-deny tool firewall](../14-default-deny-tool-firewall/README.md)

Connects an agent to a remote Streamable HTTP MCP server — using [battle.training](https://battle.training) (`https://api.battle.training/mcp`) as the live target — behind a default-deny tool allowlist and an explicit approval gate.

## What this recipe does

1. **Streamable HTTP MCP transport (`StreamableHttpMcpClient`)**: negotiates `initialize` and `tools/list` / `tools/call` over both JSON and Server-Sent Events (`text/event-stream`) with zero external dependencies.
2. **Default-deny tool firewall (`GuardedMcpProxy`)**: exposes only read-only arena tools (`battle_list_seasons`, `battle_get_leaderboard`, `battle_get_bot`) by default and requires explicit approver consent before any mutating tool (`battle_submit_bot`) can execute.
3. **Keyless by default**: runs against an in-process mock Streamable HTTP MCP server on `127.0.0.1` so CI and local tests stay deterministic and offline. Pass `--live` to inspect the live `https://api.battle.training/mcp` server.

## Run

```bash
# Keyless deterministic run
node examples/cookbook/81-battle-training-mcp/index.mjs

# Keyless test suite
node --test examples/cookbook/81-battle-training-mcp/index.test.mjs

# Optional: inspect the live battle.training MCP endpoint
node examples/cookbook/81-battle-training-mcp/index.mjs --live
```
