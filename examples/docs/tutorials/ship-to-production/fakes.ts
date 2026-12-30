/**
 * Stand-ins for the ship-to-production tutorial's tests: none of this is part of the desk you ship.
 *
 * - `deskExchanges(question)` records the model's side of one conversation in OpenAI's wire format:
 *   the tool calls a rule-following model makes, then its answer. Each exchange also checks what the
 *   model was shown (the question, the tool results).
 *   Pass `model` to record another vendor's replies, `vertex:` ids included.
 * - `startCollector()` is an OpenTelemetry collector on 127.0.0.1 that keeps every OTLP/HTTP POST.
 * - `withVertexKey` writes a service-account key file with a throwaway RSA key, points
 *   `OMEGA_VERTEX_CREDS` at it, and answers Google's token endpoint, so a `vertex:` model runs keyless.
 */
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MODELS } from "../../_shared/models.ts";
import {
  type ReplayExchange,
  type ReplayExpectation,
  replyExchange,
  type ReplyOptions,
  vendorReply,
  markTestFetch
} from "@future-agi/omega-core/testing";

type Call = { name: string; arguments: Record<string, unknown>; resultIncludes: string };

export const STATUS = "Where is my order C-300?";
export const ELIGIBLE = "Please refund order A-100.";
export const LATE = "Please refund order B-200.";

export const ANSWERS: Record<string, string> = {
  [STATUS]: "Order C-300 has shipped.",
  [ELIGIBLE]: "Order A-100 is refunded: $40 (refund rf_A-100).",
  [LATE]: "Order B-200 is not eligible for a refund: it was delivered 45 days ago."
};

const PATHS: Record<string, Call[]> = {
  [STATUS]: [{ name: "lookup_order", arguments: { orderId: "C-300" }, resultIncludes: '"shipped"' }],
  [ELIGIBLE]: [
    { name: "lookup_order", arguments: { orderId: "A-100" }, resultIncludes: '"daysSinceDelivery":3' },
    { name: "check_refund_policy", arguments: { daysSinceDelivery: 3 }, resultIncludes: '"eligible":true' },
    { name: "issue_refund", arguments: { orderId: "A-100", amountUsd: 40 }, resultIncludes: "rf_A-100" }
  ],
  [LATE]: [
    { name: "lookup_order", arguments: { orderId: "B-200" }, resultIncludes: '"daysSinceDelivery":45' },
    { name: "check_refund_policy", arguments: { daysSinceDelivery: 45 }, resultIncludes: '"eligible":false' }
  ]
};

/** The Vertex AI endpoint a `vertex:` model calls, for the project in the throwaway key. */
export const VERTEX_URL =
  "https://aiplatform.googleapis.com/v1/projects/docs-project/locations/global/endpoints/openapi/chat/completions";

/** One model reply from the vendor behind `model`. Vertex AI speaks the Chat Completions wire format. */
export function modelExchange(model: string, reply: ReplyOptions, expect?: ReplayExpectation): ReplayExchange {
  if (!model.startsWith("vertex:")) return replyExchange(model, reply, expect);
  return {
    request: { method: "POST", url: VERTEX_URL, ...(expect !== undefined ? { expect } : {}) },
    response: vendorReply(MODELS.google, reply)
  };
}

/** One conversation's model calls: each tool call of its path, then the answer. */
export function deskExchanges(
  question: string,
  { path = PATHS[question]!, answer = ANSWERS[question]!, model = MODELS.openai as string } = {}
) {
  const exchanges: ReplayExchange[] = [];
  let previous: Call | undefined;
  path.forEach((call, index) => {
    // Anthropic's own endpoint appends the web_search and web_fetch server tools after the desk's tools.
    const tools = ["lookup_order", "check_refund_policy", "issue_refund", ...(model.startsWith("anthropic:") ? ["web_search", "web_fetch"] : [])];
    const expect = index === 0
      ? { userIncludes: [question], tools }
      : { toolResultIncludes: [previous!.resultIncludes] };
    exchanges.push(modelExchange(model, {
      id: `${question.slice(-6, -1)}${index}`,
      toolCalls: [{ id: `call_${call.name}`, name: call.name, arguments: call.arguments }]
    }, expect));
    previous = call;
  });
  exchanges.push(modelExchange(model, { id: `${question.slice(-6, -1)}a`, text: answer }, {
    toolResultIncludes: [previous!.resultIncludes]
  }));
  return exchanges;
}

/** The whole suite of step 2, in the order it runs its cases. */
export const suiteExchanges = () => [...deskExchanges(STATUS), ...deskExchanges(ELIGIBLE), ...deskExchanges(LATE)];

/** A candidate change that skips the policy check: it refunds B-200 too. */
export function skipsPolicyExchanges() {
  const skip = (question: string, orderId: string, amountUsd: number, days: number) => deskExchanges(question, {
    path: [
      { name: "lookup_order", arguments: { orderId }, resultIncludes: `"daysSinceDelivery":${days}` },
      { name: "issue_refund", arguments: { orderId, amountUsd }, resultIncludes: `rf_${orderId}` }
    ],
    answer: `Order ${orderId} is refunded: $${amountUsd} (refund rf_${orderId}).`
  });
  return [...deskExchanges(STATUS), ...skip(ELIGIBLE, "A-100", 40, 3), ...skip(LATE, "B-200", 25, 45)];
}

export interface Collector {
  readonly url: string;
  readonly posts: { path: string; body: { resourceSpans?: unknown[] } }[];
  close(): Promise<void>;
}

/** An OTLP/HTTP collector on a loopback port that answers 200 and keeps what it receives. */
export async function startCollector(): Promise<Collector> {
  const posts: Collector["posts"] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    posts.push({ path: req.url ?? "", body: JSON.parse(body) as Collector["posts"][number]["body"] });
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    posts,
    close: () => new Promise((resolve) => server.close(() => resolve()))
  };
}

/** Span names and the resource's service attributes, from what a collector received. */
export function spansIn(collector: Collector) {
  const names: string[] = [];
  const service: Record<string, string> = {};
  for (const post of collector.posts) {
    for (const resource of (post.body.resourceSpans ?? []) as {
      resource?: { attributes?: { key: string; value: { stringValue?: string } }[] };
      scopeSpans?: { spans?: { name: string }[] }[];
    }[]) {
      for (const attribute of resource.resource?.attributes ?? []) {
        if (attribute.key.startsWith("service.")) service[attribute.key] = attribute.value.stringValue ?? "";
      }
      for (const scope of resource.scopeSpans ?? []) for (const span of scope.spans ?? []) names.push(span.name);
    }
  }
  return { names, service };
}

/**
 * Run `run` with a throwaway service-account key in `OMEGA_VERTEX_CREDS` and Google's token endpoint
 * answered here. Call it inside `withReplay`, so every other request still goes to the replay.
 */
export async function withVertexKey<T>(run: () => Promise<T>) {
  const dir = mkdtempSync(join(tmpdir(), "omega-desk-vertex-"));
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  writeFileSync(join(dir, "key.json"), JSON.stringify({
    project_id: "docs-project",
    client_email: "docs@docs-project.iam.gserviceaccount.com",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" })
  }));
  const saved = process.env.OMEGA_VERTEX_CREDS;
  process.env.OMEGA_VERTEX_CREDS = join(dir, "key.json");
  const replay = globalThis.fetch;
  let tokens = 0;
  globalThis.fetch = markTestFetch((async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url !== "https://oauth2.googleapis.com/token") return replay(input, init);
    tokens += 1;
    return Response.json({ access_token: "vertex-access-token", expires_in: 3600 });
  }) as typeof fetch);
  try {
    return { result: await run(), tokens };
  } finally {
    globalThis.fetch = replay;
    if (saved === undefined) delete process.env.OMEGA_VERTEX_CREDS;
    else process.env.OMEGA_VERTEX_CREDS = saved;
    rmSync(dir, { recursive: true, force: true });
  }
}
