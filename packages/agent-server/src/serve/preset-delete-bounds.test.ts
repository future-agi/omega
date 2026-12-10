// The preset-delete mount against a stub Studio: its page cap, its failure mid-loop and the headers it sends upstream.
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it } from "vitest";
import { createPresetDeleteMount } from "./preset-delete.js";
import { studioHeaders } from "./thread-prune.js";
import type { ServeMountContext } from "./mounts/types.js";

const servers: Server[] = [];
afterEach(async () => { for (const server of servers.splice(0)) await new Promise(resolve => server.close(resolve)); });

interface Call { method: string; url: string; headers: IncomingHttpHeaders }
/** A Studio stand-in: preset P exists; `pages` pages of two threads (nextOffset always present when `endless`); prune answers `prune`. */
async function stub(options: { endless?: boolean; prune?: (n: number) => { status: number; body: unknown } } = {}) {
  const calls: Call[] = [];
  let pruned = 0;
  const server = createServer((req, res) => {
    calls.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers });
    const send = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    const url = new URL(req.url ?? "/", "http://stub");
    if (url.pathname === "/studio/v1/threads/prune") {
      pruned += 1;
      const answer = options.prune?.(pruned) ?? { status: 200, body: { deleted: [{ threadId: `t${String(pruned)}`, deletedRunIds: [], keptRunIds: [] }], skipped: [], prunedCount: 1 } };
      return send(answer.status, answer.body);
    }
    if (url.pathname === "/studio/v1/threads") {
      const offset = Number(url.searchParams.get("offset"));
      return send(200, { threads: [{ id: `p${String(offset)}a` }, { id: `p${String(offset)}b` }], ...(options.endless === true || offset < 2 ? { nextOffset: offset + 2 } : {}) });
    }
    if (req.method === "GET") return send(200, { id: "P" });
    return send(200, { presetId: "P", entryId: "e", deletedVersions: 1, wasDefault: false });
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { calls, port: (server.address() as AddressInfo).port };
}

function contextFor(port: number, extra: Partial<ServeMountContext> = {}) {
  const sent: Array<{ status: number; body: unknown }> = [];
  const context = {
    upstream: { host: "127.0.0.1", port, token: "studio-token" }, pathname: "/studio/v1/presets/P", cors: {},
    req: { headers: { authorization: "Bearer client-secret", "x-api-key": "client-key", traceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01" }, resume: () => undefined },
    authorize: async () => undefined, authorizeScoped: async () => ({}),
    sendJson: (status: number, body: unknown) => { sent.push({ status, body }); },
    sendError: (status: number, code: string) => { sent.push({ status, body: { error: code } }); },
    ...extra
  } as unknown as ServeMountContext;
  return { context, sent };
}

it("PRESET-DELETE-HEADERS the client's authorization and x-api-key never reach Studio", async () => {
  const { port, calls } = await stub();
  const { context, sent } = contextFor(port);
  await createPresetDeleteMount().handle(context);
  expect(sent.at(-1)?.status).toBe(200);
  expect(calls.length).toBeGreaterThan(3);
  for (const call of calls) {
    expect(call.headers.authorization, call.url).toBe("Bearer studio-token");
    expect(call.headers["x-api-key"], call.url).toBeUndefined();
  }
  const direct = studioHeaders(context, true);
  expect(direct.get("authorization")).toBe("Bearer studio-token");
  expect(direct.has("x-api-key")).toBe(false);
});

it("PRESET-DELETE-PAGE-CAP answers an error and deletes nothing when the thread list outruns the page cap", async () => {
  const { port, calls } = await stub({ endless: true });
  const { context, sent } = contextFor(port);
  await createPresetDeleteMount({ maxPages: 3 }).handle(context);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.status).toBe(409);
  expect(sent[0]!.body).toMatchObject({ error: { code: "invalid_request" } });
  expect(calls.filter(call => call.url.startsWith("/studio/v1/threads?"))).toHaveLength(3);
  expect(calls.filter(call => call.url.startsWith("/studio/v1/threads/prune"))).toEqual([]);
  expect(calls.filter(call => call.method === "DELETE")).toEqual([]);
});

it("PRESET-DELETE-PAGE-CAP-BOUNDARY a list of exactly maxPages pages with no further nextOffset succeeds", async () => {
  const { port, calls } = await stub();
  const { context, sent } = contextFor(port);
  await createPresetDeleteMount({ maxPages: 2 }).handle(context);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.status).toBe(200);
  expect(calls.filter(call => call.url.startsWith("/studio/v1/threads?"))).toHaveLength(2);
  expect(calls.filter(call => call.url.startsWith("/studio/v1/threads/prune"))).toHaveLength(4);
  expect(calls.filter(call => call.method === "DELETE")).toHaveLength(1);
});

it("PRESET-DELETE-MID-FAILURE a failed thread delete leaves the preset in place and reports the threads already deleted", async () => {
  const { port, calls } = await stub({ prune: n => n === 2 ? { status: 500, body: { error: "boom" } } : undefined as never });
  const { context, sent } = contextFor(port);
  await createPresetDeleteMount().handle(context);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.status).toBe(500);
  expect(calls.filter(call => call.method === "DELETE")).toEqual([]);
  expect(sent[0]!.body).toMatchObject({ error: "boom", threads: { deleted: [{ threadId: "t1" }] } });
});
