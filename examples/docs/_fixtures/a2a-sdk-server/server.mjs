// An A2A agent built with the official A2A JavaScript SDK (@a2a-js/sdk 0.3.14, protocol 0.3.0),
// not with Omega. The A2A page's interop test (examples/docs/integrations/ix2/a2a/sdk-interop.docker.test.ts)
// points Omega's A2AHttpClient at it. Start it in Docker from the repository root:
//
//   docker run -d --name omega-a2a-sdk -p 127.0.0.1:41241:41241 \
//     -v "$PWD/examples/docs/_fixtures/a2a-sdk-server:/app:ro" -w /tmp node:22-alpine \
//     sh -c "npm install --no-save --no-audit --no-fund @a2a-js/sdk@0.3.14 express@5.1.0 >/dev/null && cp /app/server.mjs . && node server.mjs"
import { randomUUID } from "node:crypto";
import express from "express";
import { AGENT_CARD_PATH } from "@a2a-js/sdk";
import { DefaultRequestHandler, InMemoryTaskStore } from "@a2a-js/sdk/server";
import { UserBuilder, agentCardHandler, jsonRpcHandler } from "@a2a-js/sdk/server/express";

const port = Number(process.env.PORT ?? 41241);
const publicUrl = process.env.PUBLIC_URL ?? `http://127.0.0.1:${port}`;
const RATES = { USD: { EUR: 0.92, GBP: 0.79 }, EUR: { USD: 1.09 } };

function quote(text) {
  const match = /(\d+(?:\.\d+)?)\s*([A-Z]{3})\s+to\s+([A-Z]{3})/i.exec(text);
  const rate = match ? RATES[match[2].toUpperCase()]?.[match[3].toUpperCase()] : undefined;
  if (!match || rate === undefined) return 'Send a request like "100 USD to EUR".';
  return `${match[1]} ${match[2].toUpperCase()} = ${(Number(match[1]) * rate).toFixed(2)} ${match[3].toUpperCase()} at ${rate}`;
}

const card = {
  name: "fx-desk-sdk",
  description: "Quotes currency conversions. Built with @a2a-js/sdk.",
  protocolVersion: "0.3.0",
  version: "1.0.0",
  url: `${publicUrl}/a2a/jsonrpc`,
  preferredTransport: "JSONRPC",
  capabilities: { streaming: true, pushNotifications: false },
  defaultInputModes: ["text/plain"],
  defaultOutputModes: ["text/plain"],
  skills: [{ id: "fx-quote", name: "FX quote", description: "Convert an amount.", tags: ["fx"] }]
};

const executor = {
  async execute(context, bus) {
    const { taskId, contextId, userMessage, task } = context;
    const text = userMessage.parts.map((part) => (part.kind === "text" ? part.text : "")).join(" ");
    const now = () => new Date().toISOString();
    if (!task) {
      bus.publish({ kind: "task", id: taskId, contextId, status: { state: "submitted", timestamp: now() }, history: [userMessage] });
    }
    bus.publish({ kind: "status-update", taskId, contextId, status: { state: "working", timestamp: now() }, final: false });
    bus.publish({
      kind: "artifact-update", taskId, contextId,
      artifact: { artifactId: randomUUID(), name: "quote", parts: [{ kind: "text", text: quote(text) }] }
    });
    bus.publish({ kind: "status-update", taskId, contextId, status: { state: "completed", timestamp: now() }, final: true });
    bus.finished();
  },
  async cancelTask() {}
};

const handler = new DefaultRequestHandler(card, new InMemoryTaskStore(), executor);
const app = express();
app.use(`/${AGENT_CARD_PATH}`, agentCardHandler({ agentCardProvider: handler }));
app.use("/a2a/jsonrpc", jsonRpcHandler({ requestHandler: handler, userBuilder: UserBuilder.noAuthentication }));
app.listen(port, "0.0.0.0", () => console.log(`fx-desk-sdk listening on ${port}, card ${publicUrl}/${AGENT_CARD_PATH}`));
