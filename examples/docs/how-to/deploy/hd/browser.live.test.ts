// The two browser pages, live, in a real Chromium with a real model:
//   - Stream events to a browser: the page's SSE writer on the server and its ask()/readEvents()
//     client code in the page, so the tool call and the answer arrive in the browser as they stream.
//   - Approve tool calls from a web UI: the page's askTheBrowser() and decide() on the server and its
//     chat() client in the page; a person clicks Approve on a $30 refund and Refuse on a $500 one.
// The server routes are the pages' own, with the run given a real model (Vertex AI by default).
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/key.json node --import tsx \
//     --experimental-loader ./examples/docs/_shared/workspace-resolve.mjs --test \
//     examples/docs/how-to/deploy/hd/browser.live.test.ts
//
// Chromium: pnpm --filter @omega/browser-tools-provider exec playwright install chromium
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { chromiumExecutableAvailable, createOmegaPlaywrightBrowserToolsProvider } from "@omega/browser-tools-provider";
import { runAgent } from "@omega/core";
import { liveLog, liveModel, liveText } from "../../../_shared/live-model.ts";
import { askTheBrowser, chat, decide, refundOrder, supportAgent } from "./approve-tool-calls-from-a-web-ui.ts";
import { ask, openEventStream, readEvents, weatherHelper } from "./stream-events-to-a-browser.ts";

const live = liveModel();
const skip = live.skip ?? (chromiumExecutableAvailable() ? undefined : "Chromium is not installed: pnpm --filter @omega/browser-tools-provider exec playwright install chromium");

const CLIENT = `const __name = (f) => f;\n${readEvents.toString()}\n${ask.toString()}\n${chat.toString()}`;
const log = (id: string) => `(t) => { document.getElementById("${id}").textContent += t; }`;

function page(script: string) {
  return `<!doctype html><meta charset="utf-8"><input id="message"><button id="send">Send</button>
<pre id="events"></pre><div id="answer"></div><div id="cards"></div><div id="done"></div>
<script>${CLIENT}\nconst addEvent = ${log("events")};\nconst addAnswer = ${log("answer")};\n${script}</script>`;
}

async function body(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of req as AsyncIterable<Buffer>) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as { message?: string };
}

async function serve(handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>, html: string, fn: (base: string) => Promise<void>) {
  const server = createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/") return void res.writeHead(200, { "content-type": "text/html" }).end(html);
    await handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await fn(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("stream events to a browser: the tool call and the answer arrive in the page", { skip }, async () => {
  const helper = { ...weatherHelper, spec: { ...weatherHelper.spec, model: live.id! } };
  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    const { message } = await body(req);
    const send = openEventStream(res);
    const result = await runAgent(helper, message ?? "", {
      providers: [live.provider!],
      run: {
        onModelStreamEvent: (event) => {
          if (event.kind === "model.stream.delta" && typeof event.content === "string") send("delta", event.content);
          else if (event.kind === "model.stream.tool_call") send("tool", event.toolCall);
        }
      }
    });
    send("done", { content: result.content });
    res.end();
  };
  const html = page(`document.getElementById("send").onclick = () => ask("/chat", document.getElementById("message").value, (event, data) => {
    if (event === "delta") addAnswer(data);
    else addEvent(event + " " + JSON.stringify(data) + "\\n");
    if (event === "done") document.getElementById("done").textContent = "DONE";
  });`);
  await serve(handler, html, async (base) => {
    const browser = createOmegaPlaywrightBrowserToolsProvider({ allowedOrigins: [base], screenshot: false });
    try {
      await browser.open({ url: `${base}/` });
      await browser.type({ selector: "#message", text: "What's the weather in Lisbon today?" });
      await browser.click({ selector: "#send" });
      await browser.waitFor({ text: "DONE" });
      const shown = (await browser.pageText());
      liveLog(`model: ${live.label}`);
      liveLog(shown.replace(/\s+/g, " ").trim());
      assert.match(shown, /tool \{.*"name":"get_weather".*Lisbon/);
      assert.match(shown, /sunny|24/i);
    } finally {
      await browser.close();
    }
  });
});

test("approve tool calls from a web UI: Approve runs the $30 refund, Refuse stops the $500 one", { skip }, async () => {
  const ran: unknown[] = [];
  const tracked = { ...refundOrder, execute: async (input: { orderId: string; amountUsd: number }, context: Parameters<typeof refundOrder.execute>[1]) => { ran.push(input); return refundOrder.execute(input, context); } };
  const desk = { ...supportAgent, spec: { ...supportAgent.spec, model: live.id! }, tools: [tracked] };
  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    const decision = /^\/approvals\/([\w-]+)$/.exec(req.url ?? "");
    if (decision !== null) return decide(req, res, decision[1]!);
    const { message } = await body(req);
    const send = openEventStream(res);
    const caller = new AbortController();
    const result = await runAgent(desk as typeof supportAgent, message ?? "", {
      providers: [live.provider!],
      approveTool: askTheBrowser(send, caller.signal),
      run: { onModelStreamEvent: (event) => { if (event.kind === "model.stream.delta") send("delta", event.content); } }
    });
    send("done", { content: result.content });
    res.end();
  };
  const html = page(`const review = (approval) => new Promise((resolve) => {
    const card = document.createElement("div");
    card.className = "approval";
    card.textContent = approval.tool + " " + JSON.stringify(approval.arguments) + ": " + approval.reason + " ";
    for (const [name, approved] of [["approve", true], ["refuse", false]]) {
      const button = document.createElement("button");
      button.name = name; button.textContent = name === "approve" ? "Approve" : "Refuse";
      button.onclick = () => { card.remove(); resolve({ approved }); };
      card.append(button);
    }
    document.getElementById("cards").append(card);
  });
  document.getElementById("send").onclick = () => chat(location.origin, document.getElementById("message").value, review, (event, data) => {
    if (event === "delta") addAnswer(data);
    if (event === "done") document.getElementById("done").textContent += "DONE ";
  });`);
  await serve(handler, html, async (base) => {
    const browser = createOmegaPlaywrightBrowserToolsProvider({ allowedOrigins: [base], screenshot: false });
    try {
      liveLog(`model: ${live.label}`);
      for (const [order, amount, button] of [["A-30", 30, "approve"], ["B-500", 500, "refuse"]] as const) {
        await browser.open({ url: `${base}/` });
        await browser.type({ selector: "#message", text: `Please refund order ${order} in full: $${amount}.` });
        await browser.click({ selector: "#send" });
        await browser.waitFor({ selector: ".approval" });
        liveLog(`card: ${(await browser.pageText()).replace(/\s+/g, " ").match(/refund_order .*?(?=Approve)/)?.[0] ?? "?"}`);
        await browser.click({ selector: `.approval button[name=${button}]` });
        await browser.waitFor({ text: "DONE" });
        liveLog(`after ${button}: ${(await browser.pageText()).replace(/\s+/g, " ").replace(/^.*?Send/, "").replace("DONE", "").trim()}`);
      }
      assert.deepEqual(ran.map((input) => (input as { orderId: string }).orderId), ["A-30"]);
    } finally {
      await browser.close();
    }
  });
});
