# A support org with a refund desk and a held case

## What it does

A small support organization on one runtime. A triage agent reads each message and routes it to billing or security. The billing agent looks invoices up and refunds them, and a refund desk applies the company's rule: up to $50 is approved on the spot, more needs a person. No model answers a security report: the desk holds the conversation for a human, and a restarted process still remembers that it is held, because each conversation is kept in a file.

## Run it with no key

```bash
omega hub run support-org
```

Without the Omega command line, in this folder:

```bash
npm install
node main.ts
```

Scripted models play the three agents. The routing, the refund tool, the approval rule and the conversation file are real code.

It prints:

```text
ada: I was charged twice, please refund INV-2002.
  billing (5 model calls): Done: I refunded $19 for INV-2002.
grace: Please refund my annual plan, INV-3001.
  billing (5 model calls): I cannot refund INV-3001 myself. Refunds over $50 need a person to approve them. I have passed it to a person,...
mallory: Someone logged in as me from another country.
  security (2 model calls): A person from our security team will reply here shortly.
-- the process restarts; the conversations are read from the file --
mallory: Hello? Is anyone there?
  human (0 model calls): A person from our security team will reply here shortly.
refunds issued: INV-2002
```

## Run it with your key

```bash
export OPENAI_API_KEY=...
omega hub run support-org --live openai:gpt-6-luna
```

Your model plays all three agents. A live run takes its own path; the cap is thirty model calls, billed to your account.

## How it works

- `agents` holds the three agent specs; `routeTool` lets triage name a specialist and `lookupInvoice` and `refund` are billing's tools.
- `refundDesk` is the approval handler: it approves a refund of $50 or less and refuses a larger one with a reason the agent can pass on.
- `createDesk` keeps each conversation (its owner and its messages) in a JSON file and holds a security case without calling a model.
- Teaching version with shared memory, traces and a release gate: the support org showcase in the Omega docs.

## Make it yours

- Change the refund limit, the invoices and the routing words.
- Replace the conversation file with your own store; the desk only needs `load` and `save`.

After a change, run the test and record the demo again:

```bash
omega hub check support-org --record
```
