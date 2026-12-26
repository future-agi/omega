# Serve your tools over MCP

## What it does

An MCP server with two tools: `lookup_order` reads an order, `refund_order` refunds one. The refund tool changes money, so the server executes each call only after approval from a policy handler. An MCP client such as Claude Desktop, Cursor or Omega's own client can then use the tools.

## Run it with no key

```bash
omega hub run serve-tools-over-mcp
```

Without the Omega command line, in this folder:

```bash
npm install
node main.ts
```

It starts the server on a free local port, connects with Omega's MCP client, lists the tools, calls them and shows what the approval handler allows. No model runs and nothing leaves your machine.

It prints:

```text
served: lookup_order
withheld: refund_order (Tool is marked destructive and requires approval.)
listed: lookup_order
lookup_order -> {"orderId":"A-1001","status":"shipped"}
bad arguments -> isError true: Invalid input for lookup_order: input.orderId is required; input.order is no...
with a policy handler, served: lookup_order, refund_order
approval asked: refund_order {"orderId":"TEST-7"}
approval asked: refund_order {"orderId":"A-1001"}
refund TEST-7 -> isError false: {"orderId":"TEST-7","refunded":true}
refund A-1001 -> isError true: Tool approval was refused: Only TEST- orders are refunded without a person.
```

## How it works

- `orders.ts` defines the two tools with `tool()`; annotations say which one reads and which one is destructive.
- `main.ts` builds the server with `createMcpToolServer`, once without an approval handler (the refund tool is withheld) and once with one (it approves only `TEST-` orders), and serves each with `serveMcpHttp`.
- `stdio-server.ts` serves the read-only tool over standard input and output, the transport desktop clients start as a process.
- `main.test.ts` is the keyless test CI runs.

## Make it yours

- Replace the two tools in `orders.ts` with your own and keep the annotations honest.
- Change the rule in `main.ts` to decide who may refund.
- Install the stdio server into a client with `omega hub add serve-tools-over-mcp --install`.

After a change, run the test and record the demo again:

```bash
omega hub check serve-tools-over-mcp --record
```
