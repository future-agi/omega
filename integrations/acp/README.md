# Omega Agent Client Protocol (ACP) Integration

Omega ships a full JSON-RPC 2.0 over stdio **Agent Client Protocol (ACP)** server (`packages/agent-server/src/acp-server.ts`) and stdio launcher (`integrations/acp/omega-acp.mjs`) so any ACP-compatible editor can drive Omega sessions natively.

## Supported Protocol Surface

| Method / Notification | Direction | Purpose |
| --- | --- | --- |
| `initialize` | Client -> Agent | Negotiates `protocolVersion` and advertises Omega capabilities |
| `session/new` | Client -> Agent | Creates a workspace-scoped session (`cwd`, `mode`, `mcpServers`) |
| `session/load` | Client -> Agent | Resumes an existing session and replays assistant history |
| `session/set_mode` | Client -> Agent | Switches between `default`, `auto-edit`, `plan`, and `read-only` |
| `session/prompt` | Client -> Agent | Sends text, file context (`resource`), links, and images |
| `session/update` | Agent -> Client | Streams `agent_message_chunk`, `agent_thought_chunk`, `plan`, `tool_call`, and diff `tool_call_update` |
| `session/request_permission` | Agent -> Client | Prompts the editor before applying risky edits or commands |
| `session/cancel` | Client -> Agent | Cooperatively aborts the active turn immediately |
| `shutdown` | Client -> Agent | Cleanly shuts down the ACP server |

Both newline-delimited JSON-RPC (NDJSON) and LSP `Content-Length` framing are accepted automatically.

## Editor Setup

### Zed

Add `integrations/acp/zed-settings.example.json` to your `~/.config/zed/settings.json`:

```json
{
  "agent_servers": {
    "Omega": {
      "command": "node",
      "args": ["/path/to/omega/integrations/acp/omega-acp.mjs"]
    }
  }
}
```

### Neovim

Load `integrations/acp/neovim-acp.lua` in your ACP plugin configuration (`codecompanion.nvim` / `avante.nvim`).

### JetBrains IDEs

Point your ACP agent plugin at `integrations/acp/jetbrains-acp.json` (stdio command: `node /path/to/omega/integrations/acp/omega-acp.mjs`).

### Emacs

Load `integrations/acp/emacs-acp.el` and register `omega-acp-command` with your ACP client package.

## Verification

```bash
pnpm --filter @omega/agent-server build
pnpm --filter @omega/agent-server exec vitest run src/acp-server.test.ts
```
