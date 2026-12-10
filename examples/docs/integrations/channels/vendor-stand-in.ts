/**
 * A local HTTP stand-in for everything a channel server calls out to: the Slack Web API, the Telegram
 * Bot API, the WhatsApp Cloud API (Graph API) and the model vendor (OpenAI's Responses API). It is a
 * real `node:http` server on 127.0.0.1, so a channel server running as its own process reaches it
 * over real HTTP (through `vendor-redirect.ts`).
 *
 * Requests arrive as `/<vendor host><vendor path>`. Platform calls are answered in each platform's
 * own response format by `createPlatformFetch` (platform-fake.ts) and recorded; the raw credential
 * each call carried is kept apart (`credentials`) so a test can check it without printing it. A model
 * call gets one recorded reply (`reply`), as a JSON body or as the event stream the client asked for.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { vendorReply } from "@omega/core/testing";
import { createPlatformFetch, type PlatformCall } from "./platform-fake.ts";

/** What the model was asked: the last user text it saw. */
export interface ModelCall {
  readonly path: string;
  readonly stream: boolean;
  readonly lastUserText: string;
}

export interface VendorStandIn {
  /** `http://127.0.0.1:<port>`: give it to the server process as `OMEGA_DOCS_VENDOR_BASE`. */
  readonly url: string;
  readonly platformCalls: readonly PlatformCall[];
  readonly modelCalls: readonly ModelCall[];
  /** The credential each platform call carried, in call order: the bearer token or the bot token. */
  readonly credentials: readonly string[];
  close(): Promise<void>;
}

const MODEL = "openai:gpt-4o-mini";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function lastUserText(body: any): string {
  const input = Array.isArray(body?.input) ? body.input : [];
  const users = input.filter((item: { role?: string }) => item?.role === "user");
  const content = users.at(-1)?.content;
  if (typeof content === "string") return content;
  return (Array.isArray(content) ? content : []).map((part: { text?: string }) => part?.text ?? "").join("");
}

export async function startVendorStandIn(reply = "Yes: order 88 left the warehouse this morning."): Promise<VendorStandIn> {
  const unreachable = (async () => new Response("not a vendor host", { status: 404 })) as typeof fetch;
  const platform = createPlatformFetch(unreachable);
  const modelCalls: ModelCall[] = [];
  const credentials: string[] = [];
  let modelTurn = 0;

  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request as AsyncIterable<Buffer>) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    const [, host = "", ...rest] = (request.url ?? "/").split("/");
    const path = `/${rest.join("/")}`;
    if (host === "api.openai.com") {
      const body = raw === "" ? {} : JSON.parse(raw);
      const stream = body.stream === true;
      modelCalls.push({ path, stream, lastUserText: lastUserText(body) });
      modelTurn += 1;
      const answer = vendorReply(MODEL, { id: String(modelTurn).padStart(2, "0"), text: reply });
      if (stream) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        for (const event of answer.sse ?? []) {
          const data = typeof event.data === "string" ? event.data : JSON.stringify(event.data);
          response.write(`${event.event !== undefined ? `event: ${event.event}\n` : ""}data: ${data}\n\n`);
        }
        return void response.end();
      }
      response.writeHead(200, { "content-type": "application/json" });
      return void response.end(JSON.stringify(answer.json));
    }
    const authorization = request.headers.authorization;
    const botToken = /^\/bot([^/]+)\//.exec(path)?.[1];
    credentials.push(authorization ?? (botToken !== undefined ? decodeURIComponent(botToken) : ""));
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(request.headers)) if (typeof value === "string") headers[name] = value;
    const answer = await platform.fetch(`https://${host}${path}`, {
      method: request.method ?? "GET",
      headers,
      ...(raw === "" ? {} : { body: raw })
    });
    response.writeHead(answer.status, { "content-type": answer.headers.get("content-type") ?? "application/json" });
    response.end(await answer.text());
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    platformCalls: platform.calls,
    modelCalls,
    credentials,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })
  };
}
