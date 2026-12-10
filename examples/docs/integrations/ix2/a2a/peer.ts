// Test helper for the A2A pages: a stand-in for another team's A2A agent, an "FX desk" that quotes
// currency conversions, on 127.0.0.1. It covers the JSON-RPC calls the pages make: the Agent Card
// (both well-known paths), message/send, message/stream, tasks/get, tasks/cancel, tasks/resubscribe,
// the push notification config calls and the extended Agent Card. It records every request. It is
// not a conformant A2A server.
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface PeerRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  readonly rpcMethod?: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  readonly params?: any;
  readonly rpcId?: string | number;
}

export interface PeerOptions {
  /** When set, every JSON-RPC call and the extended card need `authorization: Bearer <token>`. */
  readonly token?: string;
  /** Turns the card into a signed card (see the signature examples). */
  readonly sign?: (card: Record<string, unknown>) => Record<string, unknown>;
  /** A JWKS served at GET /jwks.json; `jwksToken` makes that route require a header. */
  readonly jwks?: Record<string, unknown>;
  readonly jwksToken?: string;
  /** Leave security out of the card: an agent anyone may call. */
  readonly open?: boolean;
}

const RATES: Record<string, Record<string, number>> = { USD: { EUR: 0.92, GBP: 0.79 }, EUR: { USD: 1.09 } };
const TIME = "2026-09-25T09:00:00.000Z";

export function quote(text: string): string {
  const match = /(\d+(?:\.\d+)?)\s*([A-Z]{3})\s+to\s+([A-Z]{3})/i.exec(text);
  const rate = match ? RATES[match[2]!.toUpperCase()]?.[match[3]!.toUpperCase()] : undefined;
  if (!match || rate === undefined) return 'Send a request like "100 USD to EUR".';
  const [, amount, from, to] = match;
  return `${amount} ${from!.toUpperCase()} = ${(Number(amount) * rate).toFixed(2)} ${to!.toUpperCase()} at ${rate}`;
}

export async function startPeer(options: PeerOptions = {}) {
  const requests: PeerRequest[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const tasks = new Map<string, any>();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const pushConfigs = new Map<string, any[]>();
  let base = "";

  const card = () => {
    const unsigned = {
      name: "fx-desk",
      description: "Quotes currency conversions at today's rate.",
      version: "1.0.0",
      protocolVersion: "0.3.0",
      url: `${base}/a2a`,
      capabilities: { streaming: true, pushNotifications: true },
      ...(options.open ? {} : { securitySchemes: { bearer: { type: "http", scheme: "bearer" } }, security: [{ bearer: [] }] }),
      defaultInputModes: ["text/plain"],
      defaultOutputModes: ["text/plain"],
      skills: [{ id: "fx-quote", name: "FX quote", description: "Convert an amount.", tags: ["fx"] }]
    };
    return options.sign ? options.sign(unsigned) : unsigned;
  };
  const extendedCard = () => ({
    ...card(),
    skills: [
      { id: "fx-quote", name: "FX quote", description: "Convert an amount.", tags: ["fx"] },
      { id: "fx-hedge", name: "FX hedge", description: "Quote a forward contract.", tags: ["fx"] }
    ]
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const newTask = (message: any, state: string) => {
    const id = `task-${tasks.size + 1}`;
    const text = (message?.parts ?? []).map((part: { text?: string }) => part.text ?? "").join(" ");
    const answer = quote(text);
    const task = {
      kind: "task",
      id,
      contextId: message?.contextId ?? `ctx-${id}`,
      status: { state, timestamp: TIME },
      history: [
        { kind: "message", role: "user", messageId: message?.messageId ?? `${id}-in`, parts: message?.parts ?? [] },
        { kind: "message", role: "agent", messageId: `${id}-out`, parts: [{ kind: "text", text: "Quoted." }] }
      ],
      artifacts: state === "completed" ? [{ artifactId: `${id}-quote`, name: "quote", parts: [{ kind: "text", text: answer }] }] : []
    };
    tasks.set(id, task);
    return task;
  };

  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    let rpc: { id?: string | number; method?: string; params?: Record<string, unknown> } | undefined;
    try {
      rpc = raw ? JSON.parse(raw) : undefined;
    } catch {
      rpc = undefined;
    }
    requests.push({
      method: req.method ?? "",
      path: req.url ?? "",
      headers: req.headers,
      ...(rpc?.method !== undefined ? { rpcMethod: rpc.method } : {}),
      ...(rpc?.params !== undefined ? { params: rpc.params } : {}),
      ...(rpc?.id !== undefined ? { rpcId: rpc.id } : {})
    });
    const send = (status: number, value: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    const authorized = options.token === undefined || req.headers.authorization === `Bearer ${options.token}`;
    const path = new URL(req.url ?? "/", base).pathname;

    if (req.method === "GET" && (path === "/.well-known/agent.json" || path === "/.well-known/agent-card.json")) {
      return send(200, card());
    }
    if (req.method === "GET" && path === "/jwks.json" && options.jwks !== undefined) {
      if (options.jwksToken !== undefined && req.headers["x-jwks-token"] !== options.jwksToken) return send(403, {});
      return send(200, options.jwks);
    }
    if (req.method === "GET" && (path === "/a2a/extendedAgentCard" || path === "/a2a/agent/authenticatedExtendedCard")) {
      return authorized ? send(200, extendedCard()) : send(401, { error: "unauthorized" });
    }
    if (req.method !== "POST" || path !== "/a2a") return send(404, { error: "not found" });
    if (!authorized) return send(401, { error: "missing or wrong bearer token" });
    if (rpc === undefined) return send(400, { error: "body is not JSON" });

    const reply = (result: unknown) => send(200, { jsonrpc: "2.0", id: rpc!.id, result });
    const fail = (code: number, message: string) => send(200, { jsonrpc: "2.0", id: rpc!.id, error: { code, message } });
    const params = rpc.params ?? {};
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const message = params.message as any;
    const taskId = String(params.id ?? "");
    switch (rpc.method) {
      case "message/send": {
        const slow = JSON.stringify(message?.parts ?? []).includes("later");
        return reply(newTask(message, slow ? "working" : "completed"));
      }
      case "message/stream": {
        const task = newTask(message, "completed");
        return stream(res, rpc.id, [
          { kind: "status-update", taskId: task.id, contextId: task.contextId, status: { state: "working", timestamp: TIME }, final: false },
          { kind: "artifact-update", taskId: task.id, contextId: task.contextId, artifact: task.artifacts[0] },
          { kind: "status-update", taskId: task.id, contextId: task.contextId, status: { state: "completed", timestamp: TIME }, final: true }
        ]);
      }
      case "tasks/get": {
        const task = tasks.get(taskId);
        if (!task) return fail(-32001, "Task not found");
        const length = typeof params.historyLength === "number" ? params.historyLength : undefined;
        return reply(length === undefined ? task : { ...task, history: task.history.slice(-length) });
      }
      case "tasks/cancel": {
        const task = tasks.get(taskId);
        if (!task) return fail(-32001, "Task not found");
        if (task.status.state !== "working") return fail(-32002, "Task cannot be canceled");
        task.status = { state: "canceled", timestamp: TIME };
        return reply(task);
      }
      case "tasks/resubscribe": {
        const task = tasks.get(taskId);
        if (!task) return fail(-32001, "Task not found");
        return stream(res, rpc.id, [{ kind: "status-update", taskId, contextId: task.contextId, status: task.status, final: true }]);
      }
      case "tasks/pushNotificationConfig/set": {
        const id = String(params.taskId ?? "");
        const config = { taskId: id, pushNotificationConfig: params.pushNotificationConfig };
        pushConfigs.set(id, [...(pushConfigs.get(id) ?? []), config]);
        return reply(config);
      }
      case "tasks/pushNotificationConfig/get": {
        const found = (pushConfigs.get(taskId) ?? []).find((item) => item.pushNotificationConfig?.id === params.pushNotificationConfigId);
        return found ? reply(found) : fail(-32001, "Push notification config not found");
      }
      case "tasks/pushNotificationConfig/list":
        return reply(pushConfigs.get(taskId) ?? []);
      case "tasks/pushNotificationConfig/delete": {
        const left = (pushConfigs.get(taskId) ?? []).filter((item) => item.pushNotificationConfig?.id !== params.pushNotificationConfigId);
        pushConfigs.set(taskId, left);
        return reply(null);
      }
      case "GetExtendedAgentCard":
      case "agent/authenticatedExtendedCard":
        return reply(extendedCard());
      default:
        return fail(-32601, "Method not found");
    }
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    base,
    /** The card at the path `a2aAgentCardUrl` prints. */
    cardUrl: `${base}/.well-known/agent.json`,
    requests,
    rpc: () => requests.filter((request) => request.rpcMethod !== undefined),
    card,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })
  };
}

function stream(res: ServerResponse, id: string | number | undefined, results: readonly unknown[]) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const result of results) res.write(`data: ${JSON.stringify({ jsonrpc: "2.0", id, result })}\n\n`);
  res.end();
}

export type Peer = Awaited<ReturnType<typeof startPeer>>;
