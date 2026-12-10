/**
 * A stand-in for someone else's A2A agent: an "FX desk" that quotes currency conversions.
 *
 * Omega ships an A2A client, not an A2A server, so this peer is plain node:http. It implements the
 * small part of A2A's JSON-RPC binding the cookbook needs: an Agent Card that declares bearer auth,
 * `message/send` (answers with a completed task whose quote is in `artifacts`), `tasks/get` and
 * `tasks/cancel` (a completed task cannot be cancelled). It records every request it receives, so a
 * test can check what actually went over the wire. It is not a conformant A2A server.
 *
 *     const peer = await startFxPeer({ token: "..." });   // peer.cardUrl, peer.requests, peer.close()
 */
import { createServer } from "node:http";

const RATES = { USD: { EUR: 0.92, GBP: 0.79, JPY: 147.5 }, EUR: { USD: 1.09, GBP: 0.86 } };

/** "100 USD to EUR" -> "100 USD = 92.00 EUR at 0.92"; anything else -> a message saying what it understands. */
export function quote(text) {
  const match = /(\d+(?:\.\d+)?)\s*([A-Z]{3})\s+(?:to|in)\s+([A-Z]{3})/i.exec(text);
  if (!match) return { ok: false, text: 'Send a request like "100 USD to EUR".' };
  const [, amount, from, to] = match;
  const rate = RATES[from.toUpperCase()]?.[to.toUpperCase()];
  if (rate === undefined) return { ok: false, text: `No rate for ${from.toUpperCase()} to ${to.toUpperCase()}.` };
  const converted = (Number(amount) * rate).toFixed(2);
  return { ok: true, text: `${amount} ${from.toUpperCase()} = ${converted} ${to.toUpperCase()} at ${rate}` };
}

export async function startFxPeer({ token }) {
  const tasks = new Map();
  const requests = [];

  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const base = `http://127.0.0.1:${server.address().port}`;
    const rpc = body ? safeJson(body) : undefined;
    requests.push({ method: req.method, path: req.url, authorization: req.headers.authorization ?? null, rpcMethod: rpc?.method, params: rpc?.params });
    const send = (status, value) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };

    // The Agent Card, at both the A2A 0.3 path and the older one.
    if (req.method === "GET" && (req.url === "/.well-known/agent-card.json" || req.url === "/.well-known/agent.json")) {
      return send(200, {
        name: "fx-desk",
        description: "Quotes currency conversions at today's rate.",
        version: "1.0.0",
        protocolVersion: "0.3.0",
        url: `${base}/a2a`,
        preferredTransport: "JSONRPC",
        capabilities: { streaming: false, pushNotifications: false },
        securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
        security: [{ bearer: [] }],
        defaultInputModes: ["text/plain"],
        defaultOutputModes: ["text/plain"],
        skills: [{ id: "fx-quote", name: "FX quote", description: "Convert an amount between two currencies.", tags: ["fx"] }]
      });
    }
    if (req.method !== "POST" || req.url !== "/a2a") return send(404, { error: "not found" });
    if (req.headers.authorization !== `Bearer ${token}`) return send(401, { error: "missing or wrong bearer token" });
    if (rpc === undefined) return send(400, { error: "body is not JSON" });

    const reply = (result) => send(200, { jsonrpc: "2.0", id: rpc.id, result });
    const fail = (code, message) => send(200, { jsonrpc: "2.0", id: rpc.id, error: { code, message } });
    if (rpc.method === "message/send") {
      const text = (rpc.params?.message?.parts ?? []).map((part) => part.text ?? "").join(" ");
      const answer = quote(text);
      const id = `task-${tasks.size + 1}`;
      const task = {
        kind: "task",
        id,
        contextId: rpc.params?.message?.contextId ?? `ctx-${id}`,
        status: { state: answer.ok ? "completed" : "failed", timestamp: new Date().toISOString() },
        artifacts: [{ artifactId: `${id}-quote`, name: "quote", parts: [{ kind: "text", text: answer.text }] }]
      };
      tasks.set(id, task);
      return reply(task);
    }
    if (rpc.method === "tasks/get") {
      const task = tasks.get(rpc.params?.id);
      return task ? reply(task) : fail(-32001, "Task not found");
    }
    if (rpc.method === "tasks/cancel") {
      return tasks.has(rpc.params?.id) ? fail(-32002, "Task cannot be canceled") : fail(-32001, "Task not found");
    }
    return fail(-32601, "Method not found");
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    cardUrl: `${base}/.well-known/agent-card.json`,
    requests,
    tasks,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    })
  };
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
