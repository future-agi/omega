# An agent that uses a notes server over MCP

## What it does

A real MCP server (`notes-server.mjs`, JSON-RPC over stdio) with two tools, a resource and a prompt, and an agent that uses it. The client talks to the server directly, mounts it through the allowlist that refuses unknown servers, runs an agent that saves a note and lists the notes, and finally registers the same server with `omega mcp add`. The server is untrusted by default, so every imported tool, even the read-only one, asks the approver first.

## Run it with no key

```bash
omega hub run mcp-notes-agent
```

A scripted model plays the agent; the server, the client, the approvals and the CLI calls are real, and run under a throwaway HOME without touching your own `~/.omega`.

It prints:

```text
server tools: add_note, list_notes, server_env
resource notes://all: []
prompt summarize_notes: Summarize these 0 note(s) in a terse style.
approvals asked: notes_add_note, notes_list_notes
tool notes_add_note ok=true -> {"content":[{"type":"text","text":"saved note 1"}],"isError":false}
tool notes_list_notes ok=true -> {"content":[{"type":"text","text":"[\"Ship the MCP cookbook on Friday\"]"}],"structuredContent":{"notes"...
answer: Saved. You have 1 note(s): Ship the MCP cookbook on Friday.
omega mcp add -> exit 0: Added MCP server 'notes' (user scope, gated). Run 'omega chat' to use its tools.
omega mcp get --json -> env {"NOTES_FILE":"[redacted]"}
omega mcp test --json -> connected=true tools=add_note,list_notes,server_env
```

## Run it with your key

```bash
export OPENAI_API_KEY=...
omega hub run mcp-notes-agent --live openai:gpt-4o-mini
```

The agent runs on your model, capped at three calls.

## How it works

- `openNotesClient` starts the server with a minimal environment: nothing from your shell leaks to it unless you pass it.
- `connectAndRegisterMcpServer` mounts the server's tools as `notes_*` after the allowlist check.
- The approver prints every request, which is what the recording shows.
- `registerWithCli` runs `omega mcp add`, `get` and `test`. Set `OMEGA_BIN` to use a different CLI build.
- Teaching version with more detail: cookbook recipe 16 in the Omega repository.

## Make it yours

- Swap `notes-server.mjs` for any MCP server and list it in the allowlist.
- Change the approver to approve read-only calls and ask a person for the rest.

After a change, run the test and record the demo again:

```bash
omega hub check mcp-notes-agent --record
```
