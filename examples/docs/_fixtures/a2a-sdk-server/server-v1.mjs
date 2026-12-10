// The same FX desk built with @a2a-js/sdk 1.3.0, which speaks A2A 1.0. Omega's A2AHttpClient speaks
// A2A 0.3, so the JSON-RPC handler turns on the SDK's v0.3 compatibility layer (`legacyCompat`), and
// the card lists a 0.3 JSON-RPC interface next to the 1.0 one. It serves the card twice:
//   /.well-known/agent-card.json         with legacyCompat: a 0.3-shaped card with a top-level url.
//   /native/.well-known/agent-card.json  without it: the A2A 1.0 card, no top-level url. The client
//                                        picks the 0.3 interface from supportedInterfaces.
// Without legacyCompat on the JSON-RPC handler, the client still sends (the card lists a 0.3
// interface) and the server answers JSON-RPC -32601 "Invalid method". The client refuses before
// sending only when a card lists no 0.3 JSON-RPC interface. Start it in Docker from the repository root:
//
//   docker run -d --name omega-a2a-sdk-v1 -p 127.0.0.1:41242:41242 -e PORT=41242 \
//     -v "$PWD/examples/docs/_fixtures/a2a-sdk-server:/app:ro" -w /tmp node:22-alpine \
//     sh -c "npm install --no-save --no-audit --no-fund @a2a-js/sdk@1.3.0 express@5.1.0 >/dev/null && cp /app/server-v1.mjs . && node server-v1.mjs"
import { randomUUID } from "node:crypto";
import express from "express";
import { AGENT_CARD_PATH, TaskState } from "@a2a-js/sdk";
import { AgentEvent, DefaultRequestHandler, InMemoryTaskStore } from "@a2a-js/sdk/server";
import { UserBuilder, agentCardHandler, jsonRpcHandler } from "@a2a-js/sdk/server/express";

const port = Number(process.env.PORT ?? 41242);
const publicUrl = process.env.PUBLIC_URL ?? `http://127.0.0.1:${port}`;
const RATES = { USD: { EUR: 0.92, GBP: 0.79 }, EUR: { USD: 1.09 } };

function quote(text) {
  const match = /(\d+(?:\.\d+)?)\s*([A-Z]{3})\s+to\s+([A-Z]{3})/i.exec(text);
  const rate = match ? RATES[match[2].toUpperCase()]?.[match[3].toUpperCase()] : undefined;
  if (!match || rate === undefined) return 'Send a request like "100 USD to EUR".';
  return `${match[1]} ${match[2].toUpperCase()} = ${(Number(match[1]) * rate).toFixed(2)} ${match[3].toUpperCase()} at ${rate}`;
}

const endpoint = `${publicUrl}/a2a/jsonrpc`;
const card = {
  name: "fx-desk-sdk-v1",
  description: "Quotes currency conversions. Built with @a2a-js/sdk 1.x.",
  version: "1.0.0",
  supportedInterfaces: [
    { url: endpoint, protocolBinding: "JSONRPC", tenant: "", protocolVersion: "1.0" },
    { url: endpoint, protocolBinding: "JSONRPC", tenant: "", protocolVersion: "0.3" }
  ],
  provider: undefined,
  capabilities: { streaming: true, pushNotifications: false, extensions: [] },
  securitySchemes: {},
  securityRequirements: [],
  defaultInputModes: ["text/plain"],
  defaultOutputModes: ["text/plain"],
  skills: [{
    id: "fx-quote", name: "FX quote", description: "Convert an amount.", tags: ["fx"],
    examples: [], inputModes: [], outputModes: [], securityRequirements: []
  }],
  signatures: []
};

const textPart = (text) => ({ content: { $case: "text", value: text }, metadata: undefined, filename: "", mediaType: "text/plain" });

const executor = {
  async execute(context, bus) {
    const { taskId, contextId, userMessage, task } = context;
    const text = userMessage.parts.map((part) => (part.content?.$case === "text" ? part.content.value : "")).join(" ");
    const status = (state) => ({ state, timestamp: new Date().toISOString(), message: undefined });
    bus.publish(AgentEvent.task(task ?? {
      id: taskId, contextId, status: status(TaskState.TASK_STATE_SUBMITTED), artifacts: [], history: [userMessage], metadata: {}
    }));
    bus.publish(AgentEvent.statusUpdate({ taskId, contextId, status: status(TaskState.TASK_STATE_WORKING), metadata: {} }));
    bus.publish(AgentEvent.artifactUpdate({
      taskId, contextId, append: false, lastChunk: true, metadata: {},
      artifact: { artifactId: randomUUID(), name: "quote", description: "", parts: [textPart(quote(text))], metadata: undefined, extensions: [] }
    }));
    bus.publish(AgentEvent.statusUpdate({ taskId, contextId, status: status(TaskState.TASK_STATE_COMPLETED), metadata: {} }));
    bus.finished();
  },
  async cancelTask() {}
};

const handler = new DefaultRequestHandler(card, new InMemoryTaskStore(), executor);
const legacyCompat = { enabled: true };
const app = express();
app.use(`/${AGENT_CARD_PATH}`, agentCardHandler({ agentCardProvider: handler, legacyCompat }));
app.use(`/native/${AGENT_CARD_PATH}`, agentCardHandler({ agentCardProvider: handler }));
app.use("/a2a/jsonrpc", jsonRpcHandler({ requestHandler: handler, userBuilder: UserBuilder.noAuthentication, legacyCompat }));
app.listen(port, "0.0.0.0", () => console.log(`fx-desk-sdk-v1 listening on ${port}, card ${publicUrl}/${AGENT_CARD_PATH}`));
