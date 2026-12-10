// Test plumbing for the production how-to pages, never shown on a page: stand-in servers on
// 127.0.0.1, the only address a docs test may reach. A health endpoint for deployment checks, an
// OpenTelemetry collector for trace export, and an OpenAI-compatible chat endpoint that plays a model.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { MODELS } from "../../../../_shared/models.ts";
import { vendorReply } from "@omega/core/testing";

export interface LocalServer {
  /** `http://127.0.0.1:<port>`. */
  readonly url: string;
  close(): Promise<void>;
}

async function listen(
  handler: (request: IncomingMessage, body: string, response: ServerResponse) => void
): Promise<{ server: Server; url: string }> {
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => (body += chunk));
    request.on("end", () => handler(request, body, response));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

function closer(server: Server): () => Promise<void> {
  return () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
}

/** What a health endpoint answers: a status code and a JSON body. Change it between checks. */
export interface HealthState {
  status: number;
  body: Record<string, unknown>;
}

/** A health endpoint at `<url>/health` that answers with whatever `state` holds at the time. */
export async function startHealthEndpoint(
  state: HealthState = { status: 200, body: { status: "ok" } }
): Promise<LocalServer & { readonly healthUrl: string; readonly state: HealthState }> {
  const { server, url } = await listen((request, _body, response) => {
    const found = request.url === "/health";
    response.writeHead(found ? state.status : 404, { "content-type": "application/json" });
    response.end(JSON.stringify(found ? state.body : { error: "not found" }));
  });
  return { url, healthUrl: `${url}/health`, state, close: closer(server) };
}

export interface CollectedSpan {
  readonly name: string;
  readonly traceId: string;
  readonly parentSpanId?: string;
  readonly attributes: Readonly<Record<string, string>>;
}

export interface CollectorPost {
  readonly path: string;
  readonly authorization: string | undefined;
  readonly serviceName: string | undefined;
  readonly raw: string;
  readonly spans: readonly CollectedSpan[];
}

interface OtlpAttribute {
  readonly key: string;
  readonly value: { readonly stringValue?: string; readonly intValue?: string | number; readonly boolValue?: boolean };
}
interface OtlpSpan {
  readonly name: string;
  readonly traceId: string;
  readonly parentSpanId?: string;
  readonly attributes?: readonly OtlpAttribute[];
}
interface OtlpBody {
  readonly resourceSpans?: readonly {
    readonly resource?: { readonly attributes?: readonly OtlpAttribute[] };
    readonly scopeSpans?: readonly { readonly spans?: readonly OtlpSpan[] }[];
  }[];
}

const attributeValue = (attribute: OtlpAttribute) =>
  String(attribute.value.stringValue ?? attribute.value.intValue ?? attribute.value.boolValue ?? "");

/** An OpenTelemetry collector: records every OTLP/HTTP JSON POST and answers 200. */
export async function startCollector(): Promise<LocalServer & { readonly posts: CollectorPost[] }> {
  const posts: CollectorPost[] = [];
  const { server, url } = await listen((request, raw, response) => {
    let body: OtlpBody = {};
    try {
      body = JSON.parse(raw) as OtlpBody;
    } catch {
      body = {};
    }
    const resourceSpans = body.resourceSpans ?? [];
    const serviceName = resourceSpans
      .flatMap((entry) => entry.resource?.attributes ?? [])
      .find((attribute) => attribute.key === "service.name");
    posts.push({
      path: request.url ?? "",
      authorization: request.headers.authorization,
      serviceName: serviceName === undefined ? undefined : attributeValue(serviceName),
      raw,
      spans: resourceSpans.flatMap((entry) =>
        (entry.scopeSpans ?? []).flatMap((scope) =>
          (scope.spans ?? []).map((span) => ({
            name: span.name,
            traceId: span.traceId,
            ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
            attributes: Object.fromEntries((span.attributes ?? []).map((a) => [a.key, attributeValue(a)]))
          }))
        )
      )
    });
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{}");
  });
  return { url, posts, close: closer(server) };
}

/** What the stand-in model was sent on one request. */
export interface ChatRequest {
  readonly model: string;
  readonly system: string;
  readonly user: string;
  readonly authorization: string | undefined;
}

/**
 * An OpenAI-compatible Chat Completions endpoint at `<url>/v1` that plays a model: `reply` decides
 * the answer from the system prompt and the last user message. It answers in the Chat Completions
 * wire format, as a stream when the request asks for one.
 */
export async function startChatModel(
  reply: (request: ChatRequest) => string
): Promise<LocalServer & { readonly baseUrl: string; readonly requests: ChatRequest[] }> {
  const requests: ChatRequest[] = [];
  const { server, url } = await listen((request, raw, response) => {
    const body = JSON.parse(raw || "{}") as {
      model?: string;
      stream?: boolean;
      messages?: { role: string; content: unknown }[];
    };
    const text = (content: unknown) => (typeof content === "string" ? content : JSON.stringify(content ?? ""));
    const messages = body.messages ?? [];
    const seen: ChatRequest = {
      model: String(body.model ?? ""),
      system: messages.filter((m) => m.role === "system").map((m) => text(m.content)).join("\n"),
      user: text(messages.filter((m) => m.role === "user").at(-1)?.content),
      authorization: request.headers.authorization
    };
    requests.push(seen);
    const wire = vendorReply(MODELS.groq, { id: String(requests.length), text: reply(seen) });
    if (body.stream === true) {
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of wire.sse ?? []) {
        response.write(`data: ${typeof event.data === "string" ? event.data : JSON.stringify(event.data)}\n\n`);
      }
      response.end();
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(wire.json));
  });
  return { url, baseUrl: `${url}/v1`, requests, close: closer(server) };
}
