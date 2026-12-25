# A shop chat page that asks before it cancels

## What it does

A shop-assistant chat page on `node:http`. The answer streams to the page as server-sent events, each conversation is a thread the page can come back to, and the one risky tool, `cancel_order`, requires an approval decision: the page shows an approval card and the customer can approve, change the refund to store credit, or say no.

## Run it with no key

```bash
omega hub run web-chat-app
```

Without the Omega command line, in this folder:

```bash
npm install
node main.ts
```

The demo starts the server on a free port and plays a customer over HTTP: it asks where an order is, watches the text stream in, asks to cancel, receives the approval card, approves with store credit and reads the result. A scripted model plays the LLM; the streaming, the threads and the approval wait are real.

It prints:

```text
you: Where is my order A-1042?
shop: Order A-1042, a desk lamp, is shipped.   (7 streamed pieces, tools: lookup_order)
you: Please cancel order A-1042.
approval card: cancel_order {"orderId":"A-1042","refundTo":"card"}
customer: approve, but refund as store credit
shop: Order A-1042 is cancelled, and $42.00 is on its way as store credit.
you: Cancel order A-1043 as well.
customer: no
shop: Order A-1043 stays as it is.
thread kept: 13 messages
```

## Run it with your key

```bash
export OPENAI_API_KEY=...
omega hub run web-chat-app --live openai:gpt-6-luna
```

The model decides which tool to call and writes the words. To chat in a browser, add `-- --serve` and open `http://127.0.0.1:8788`. One live session makes at most eight model calls, billed to your account.

## How it works

- `agent.ts` holds the two tools (`lookup_order`, and `cancel_order` marked as requiring approval on every call) and the scripted model.
- `server.ts` serves the page, streams a turn at `POST /chat`, stores threads in memory and holds a pending approval while it waits for `POST /approvals/:id` to settle it.
- `main.ts` is the demo client: it reads the event stream the way the page does.
- Teaching version in six steps: the web chat app tutorial in the Omega docs.

## Make it yours

- Replace `ORDERS` in `agent.ts` with your order system and keep the approval on anything that cannot be undone.
- Store threads in a database instead of memory.

After a change, run the test and record the demo again:

```bash
omega hub check web-chat-app --record
```
