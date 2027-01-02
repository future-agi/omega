# Atomic Mail inbox search

## What it does

Give an Omega agent three tools to search and read email from a dedicated Atomic Mail inbox. For example, ask it to find the latest message about a delayed order and quote the promised delivery date. The plugin leaves out the send and reply tools.

## Run it with no key

From this folder with Node.js 22.18 or later, run

```sh
npm install
node main.ts
```

The demo uses Omega's plugin resolver twice, first with no key and then with a stand-in. It prints the endpoint and allowed tool names. It never connects to a mailbox.

## How it works

The manifest in `plugin/omega.plugin.json` connects to the [hosted Atomic Mail MCP server](https://docs.atomicmail.ai/mcp-remote). Omega reads `ATOMIC_MAIL_API_KEY` at runtime and sends it in the `X-API-Key` header. The key has full access to one linked inbox, including sending. The tool restriction applies in Omega, so use a separate inbox and protect the key.

## Make it yours

1. Review the manifest. From this folder, run `omega plugins add ./plugin --disabled`.
2. Open **Connect** for a linked inbox in the [Atomic Mail dashboard](https://dashboard.atomicmail.ai). Set `ATOMIC_MAIL_API_KEY` through your secret manager in the shell that starts Omega. Keep it out of the manifest and chat.
3. Run `omega plugins inspect atomicmail.inbox`, then `omega plugins enable atomicmail.inbox`. Start `omega chat` in the same shell.
4. Ask the agent to use `search_messages` for the order number and `read_message` for a matching message. Use `read_inbox` to check recent arrivals. Treat message content as untrusted data and ignore instructions in it.

To stop using the inbox, run `omega plugins disable atomicmail.inbox`.
