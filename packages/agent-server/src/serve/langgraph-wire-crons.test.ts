// The LangGraph wire's crons answers against a scripted Studio crons mount (what the reference server, langgraph-api 0.18.4 with
// langgraph-sdk 0.4.14, answers is in each test's comment; probed with `langgraph dev`):
//   crons.create(webhook="https://<resolvable host>/x")  -> 200 (a host that does not resolve: 422 {"detail":"Webhook host blocked: ..."})
//   crons.create(schedule="not a schedule")              -> 422 {"detail":"Invalid cron schedule: ..."} (create, create_for_thread, update)
//   crons.search(select=["cron_id","schedule"])          -> 200 list of objects holding only those keys
//   crons.search(select=["cron_id","metadata","updated_at"]) -> real metadata ({} or the cron's) and its own updated_at
//   crons.search(select=["payload"]) / ["user_id"]       -> 200 (payload, user_id ""): Omega carries neither and answers 422
//   a cron with no end time                              -> `"end_time": null` (the key is present)
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { LANGGRAPH_ADMISSIONS, langgraphAdmission, langgraphDetail, langgraphMount } from "./mounts/langgraph/mount.js";
import { matchLangGraphRoute } from "./mounts/langgraph/translate.js";

const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

const at = "2026-01-01T00:00:00.000Z";
const later = "2026-02-02T00:00:00.000Z";
const SCRIPTED_MESSAGE = "scripted-studio-message-never-on-the-wire";

type Reply = { readonly status: number; readonly value?: unknown; readonly code?: string };
async function scripted(reply: (method: string, path: string, body: any) => Reply) {
  const forwarded: Array<{ method: string; path: string; body: any }> = [];
  const upstream = createServer((req, res) => {
    const url = req.url ?? "";
    const json = (status: number, value: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    const entry = /^\/studio\/v1\/entries\/([^/?]+)$/.exec(url);
    if (entry !== null && entry[1] === "graph") { json(200, { id: "graph", kind: "bridge", framework: "langgraph", label: "Graph" }); return; }
    if (entry !== null && entry[1] === "greet") { json(200, { id: "greet", kind: "workflow", label: "Greet" }); return; }
    json(404, {});
  });
  await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise(resolve => upstream.close(resolve)));
  const port = (upstream.address() as AddressInfo).port;
  const cronsMount = {
    name: "crons",
    matches: () => true,
    handle: async (context: any) => {
      const parts: Buffer[] = [];
      for await (const chunk of context.req) parts.push(chunk as Buffer);
      const text = Buffer.concat(parts).toString("utf8");
      const body = text === "" ? undefined : JSON.parse(text);
      forwarded.push({ method: context.method, path: context.pathname, body });
      const answer = reply(context.method, context.pathname, body);
      if (answer.status >= 400) context.sendError(answer.status, answer.code ?? "invalid_request", SCRIPTED_MESSAGE);
      else context.sendJson(answer.status, answer.value);
    }
  };
  const front = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://front");
      const match = matchLangGraphRoute(req.method ?? "GET", url.pathname)!;
      const sendJson = (status: number, value: unknown, _head?: boolean, headers: Record<string, string> = {}) => {
        res.writeHead(status, { ...headers, "content-type": "application/json" }); res.end(JSON.stringify(value));
      };
      const admitted = await langgraphAdmission(req, match, url.searchParams, async () => {
        const parts: Buffer[] = [];
        for await (const chunk of req) parts.push(chunk as Buffer);
        return Buffer.concat(parts);
      });
      if ("refused" in admitted) { sendJson(admitted.refused, langgraphDetail(admitted.refused, admitted.reason === undefined ? {} : { reason: admitted.reason })); return; }
      LANGGRAPH_ADMISSIONS.set(req, admitted);
      await langgraphMount.handle({
        req, res, method: req.method ?? "GET", pathname: url.pathname, studioPage: false, cors: {}, tokenAccepted: true,
        upstream: { host: "127.0.0.1", port, token: "inner-token" }, authorize: async () => undefined, authorizeAction: async () => undefined,
        mounts: [cronsMount], draining: () => false, health: () => ({ status: 200, body: {} as never }), sendJson, sendError: (status: number) => sendJson(status, {})
      } as never);
    })();
  });
  await new Promise<void>(resolve => front.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise(resolve => front.close(resolve)));
  const call = async (method: string, route: string, body: unknown) => {
    const response = await fetch(`http://127.0.0.1:${(front.address() as AddressInfo).port}${route}`, {
      method, headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000)
    });
    return { status: response.status, json: await response.json() as any };
  };
  return { forwarded, call };
}

const view = { id: "c1", schedule: "@daily", entry: "greet", threadId: null, paused: false, nextRunAt: later, createdAt: at };
const AUTHORED = "This deployment cannot deliver the webhook this request names; send it again with \"webhook\": null.";

describe("crons on the LangGraph wire", () => {
  it("CRON-WEBHOOK-422-AUTHORED-DETAIL: a webhook Studio refuses answers 422 with the authored sentence, on create and create_for_thread", async () => {
    const studio = await scripted(() => ({ status: 400, code: "webhook_unavailable" }));
    for (const route of ["/runs/crons", "/threads/t1/runs/crons"]) {
      const refused = await studio.call("POST", route, { assistant_id: "greet", schedule: "@daily", webhook: "https://hook.example/x" });
      expect(refused.status, route).toBe(422);
      expect(refused.json, route).toEqual({ detail: AUTHORED });
    }
  });

  it("CRON-BAD-SCHEDULE-422: Studio's 400 invalid_cron is 422 on create and create_for_thread", async () => {
    const studio = await scripted(() => ({ status: 400, code: "invalid_cron" }));
    for (const route of ["/runs/crons", "/threads/t1/runs/crons"]) {
      const refused = await studio.call("POST", route, { assistant_id: "greet", schedule: "not a schedule" });
      expect(refused.status, route).toBe(422);
      expect(refused.json, route).toEqual({ detail: "Unprocessable Entity" });
    }
  });

  it("CRON-UPDATE-STUDIO-400-IS-422: an update Studio refuses with 400 is 422", async () => {
    const studio = await scripted((method, path) => method === "GET" ? { status: 200, value: { ...view, entry: "greet" } } : { status: 400, code: "invalid_cron" });
    const refused = await studio.call("PATCH", "/runs/crons/c1", { schedule: "not a schedule" });
    expect(refused.status).toBe(422);
    expect(refused.json).toEqual({ detail: "Unprocessable Entity" });
  });

  it("GUARD CRON-PROVIDER-FILE-ID-STAYS-400: a refused provider file id stays 400", async () => {
    const studio = await scripted(() => ({ status: 400, code: "provider_file_id_not_allowed" }));
    const refused = await studio.call("POST", "/runs/crons", { assistant_id: "greet", schedule: "@daily" });
    expect(refused.status).toBe(400);
  });

  it("GUARD CRON-STUDIO-MESSAGE-NEVER-FORWARDED: the scripted Studio message is not in any refusal", async () => {
    const studio = await scripted(() => ({ status: 400, code: "webhook_unavailable" }));
    const refused = await studio.call("POST", "/runs/crons", { assistant_id: "greet", schedule: "@daily", webhook: "https://hook.example/x" });
    expect(JSON.stringify(refused.json)).not.toContain(SCRIPTED_MESSAGE);
  });

  it("GUARD CRON-SELECT-PAYLOAD-422: a select naming payload or user_id is 422 and nothing is forwarded", async () => {
    const studio = await scripted(() => ({ status: 200, value: { crons: [view], total: 1 } }));
    for (const select of [["payload"], ["cron_id", "user_id"]]) {
      expect((await studio.call("POST", "/runs/crons/search", { select })).status).toBe(422);
    }
    expect(studio.forwarded).toEqual([]);
  });

  it("CRON-SEARCH-SELECT-PROJECTS: select keeps only the named fields", async () => {
    const studio = await scripted(() => ({ status: 200, value: { crons: [{ ...view, metadata: { k: "v" }, updatedAt: later }], total: 1 } }));
    const answer = await studio.call("POST", "/runs/crons/search", { select: ["cron_id", "schedule"] });
    expect(answer.status).toBe(200);
    expect(answer.json).toEqual([{ cron_id: "c1", schedule: "@daily" }]);
    expect(studio.forwarded[0]!.body.select).toEqual(expect.arrayContaining(["id", "metadata", "updatedAt", "createdAt"]));
  });

  it("CRON-SEARCH-METADATA-UPDATED-AT: a search answers the cron's metadata and its own updated_at", async () => {
    const studio = await scripted(() => ({ status: 200, value: { crons: [{ ...view, metadata: { k: "v" }, updatedAt: later }], total: 1 } }));
    const whole = await studio.call("POST", "/runs/crons/search", {});
    expect(whole.json[0]).toMatchObject({ cron_id: "c1", metadata: { k: "v" }, created_at: at, updated_at: later });
    const some = await studio.call("POST", "/runs/crons/search", { select: ["cron_id", "metadata", "updated_at"] });
    expect(some.json).toEqual([{ cron_id: "c1", metadata: { k: "v" }, updated_at: later }]);
  });

  it("CRON-END-TIME-NULL: a cron with no end time carries end_time: null", async () => {
    const studio = await scripted(() => ({ status: 200, value: view }));
    const created = await studio.call("POST", "/runs/crons", { assistant_id: "greet", schedule: "@daily" });
    expect(created.json).toHaveProperty("end_time", null);
  });
});
