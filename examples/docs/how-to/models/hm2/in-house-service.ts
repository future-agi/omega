// Test plumbing for write-a-custom-provider.ts: an in-house model service on 127.0.0.1 with its own
// JSON API (turns instead of messages, functions instead of tools). Its "model" is a script: it
// calls get_order when it has not yet, answers from the function result when it has one, and
// repeats a "Reply with exactly: ..." phrase, which is what the conformance kit asks for.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

export interface ServiceTurn {
  readonly speaker: string;
  readonly text: string;
  readonly call_id?: string;
  readonly calls?: readonly { readonly call_id: string; readonly fn: string; readonly args: unknown }[];
}

export interface ServiceRequest {
  readonly model: string;
  readonly turns: readonly ServiceTurn[];
  readonly functions: readonly { readonly name: string }[];
  readonly max_new_tokens?: number;
}

export interface InHouseService {
  readonly baseUrl: string;
  readonly requests: readonly { readonly authorization: string | undefined; readonly body: ServiceRequest }[];
  close(): Promise<void>;
}

function think(body: ServiceRequest): { text: string; calls?: unknown[] } {
  const last = body.turns.at(-1);
  const phrase = /^Reply with exactly: (.*)$/s.exec(last?.text ?? "");
  if (phrase) return { text: phrase[1]! };
  if (last?.speaker === "function") {
    const order = JSON.parse(last.text) as { orderId: string; status: string; carrier: string };
    return { text: `Order ${order.orderId} has ${order.status} with ${order.carrier}.` };
  }
  return { text: "", calls: [{ call_id: "call_1", fn: "get_order", args: { orderId: "A-1042" } }] };
}

/** Start the service; it refuses any request whose bearer is not `apiKey`, with HTTP 401. */
export async function startInHouseService(apiKey: string): Promise<InHouseService> {
  const requests: { authorization: string | undefined; body: ServiceRequest }[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => (raw += chunk.toString("utf8")));
    req.on("end", () => {
      const body = JSON.parse(raw || "{}") as ServiceRequest;
      requests.push({ authorization: req.headers.authorization, body });
      res.setHeader("content-type", "application/json");
      if (req.url !== "/v1/generate" || req.headers.authorization !== `Bearer ${apiKey}`) {
        res.writeHead(401);
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      res.end(JSON.stringify({ output: think(body), tokens: { prompt: 120, generated: 12 } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())))
  };
}
