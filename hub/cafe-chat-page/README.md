# A café chat page

## What it does

A small web page where visitors chat with a café's agent. The agent has two tools, `opening_hours` and `menu`, and answers in one sentence from what they return. The page and its one JSON endpoint run on `node:http` with no framework.

## Run it with no key

```bash
omega hub run cafe-chat-page
```

Without the Omega command line, in this folder:

```bash
npm install
node main.ts
```

It starts the server on a free local port, asks two questions over HTTP, prints the answers and stops. A scripted model plays the LLM: it picks the tool from the question and answers from the tool's result, so nothing leaves your machine.

To chat in a browser, keep it running and open the page:

```bash
omega hub run cafe-chat-page -- --serve
```

Then open `http://127.0.0.1:8787` (set `PORT` to change it).

## Run it with your key

```bash
export OPENAI_API_KEY=...
omega hub run cafe-chat-page --live openai:gpt-6-luna -- --serve
```

The live model decides which tool to call and how to answer. One live session makes at most four model calls, billed to your account; restart it for more.

## How it works

- `agent.ts` holds the two tools, the agent's instructions and `createModel()`, which returns the scripted model with no key and the live model when `omega hub run --live` names one.
- `server.ts` serves `page.html` on `GET /` and runs the agent on `POST /chat`.
- `main.ts` either runs the demo (what the recording shows) or keeps the server up with `--serve`.
- `main.test.ts` is the keyless test CI runs on every change.

## Make it yours

- Put your own hours and menu in `agent.ts`, or replace the tools with calls to your booking system.
- Restyle `page.html`; it is plain HTML with one small script.
- After a change, run the test and record the demo again:

```bash
omega hub check cafe-chat-page --record
```
