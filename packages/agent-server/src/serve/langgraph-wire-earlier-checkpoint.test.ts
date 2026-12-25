// A run start that names an earlier checkpoint of an append-only thread: the client reads why it is refused and what works instead.
// A scripted Studio stands behind the real mount, so each answer has exactly the code under test.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  LANGGRAPH_ADMISSIONS,
  langgraphAdmission,
  langgraphDetail,
  langgraphMount,
} from "./mounts/langgraph/mount.js";
import { LANGGRAPH_ERROR_DETAILS, matchLangGraphRoute } from "./mounts/langgraph/translate.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
const STUDIO_MESSAGE = "scripted-studio-message-never-on-the-wire";

async function read(req: IncomingMessage): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const chunk of req) parts.push(chunk as Buffer);
  return Buffer.concat(parts);
}
async function listening(handle: (req: IncomingMessage, res: ServerResponse) => unknown) {
  const server = createServer((req, res) => void handle(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise((resolve) => server.close(resolve)));
  return (server.address() as AddressInfo).port;
}
/** The mount in front of a Studio that refuses every write with `code` and 409. */
async function refusing(code: string) {
  const json = (res: ServerResponse, status: number, value: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(value));
  };
  const port = await listening(async (req, res) => {
    await read(req);
    if (req.url === "/studio/v1/entries/graph")
      return json(res, 200, {
        id: "graph",
        kind: "bridge",
        framework: "langgraph",
        label: "Graph",
      });
    return req.method === "POST"
      ? json(res, 409, { error: { code, message: STUDIO_MESSAGE } })
      : json(res, 404, {});
  });
  const front = await listening(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://front");
    const match = matchLangGraphRoute(req.method ?? "GET", url.pathname)!;
    const sendJson = (status: number, value: unknown) => json(res, status, value);
    const admitted = await langgraphAdmission(req, match, url.searchParams, () => read(req));
    if ("refused" in admitted) return sendJson(admitted.refused, langgraphDetail(admitted.refused));
    LANGGRAPH_ADMISSIONS.set(req, admitted);
    await langgraphMount.handle({
      req,
      res,
      method: req.method ?? "GET",
      pathname: url.pathname,
      studioPage: false,
      cors: {},
      tokenAccepted: true,
      upstream: { host: "127.0.0.1", port, token: "inner-token" },
      authorize: async () => undefined,
      authorizeAction: async () => undefined,
      mounts: [],
      draining: () => false,
      health: () => ({ status: 200, body: {} }),
      sendJson,
      sendError: (status: number) => sendJson(status, {}),
    } as never);
  });
  return async (path: string, body: unknown) => {
    const response = await fetch(`http://127.0.0.1:${front}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    return [response.status, await response.json()];
  };
}

describe("a run from an earlier checkpoint of an append-only thread", () => {
  const start = { assistant_id: "graph", input: { text: "again" } };
  const conflict = [409, { detail: "Conflict" }];

  it("says why it is refused and what works instead, on each way to start a run", async () => {
    const call = await refusing("checkpoint_not_forkable");
    for (const way of ["", "/wait", "/stream"])
      for (const at of [{ checkpoint_id: "earlier" }, { checkpoint: { checkpoint_id: "earlier" } }])
        expect(await call(`/threads/t/runs${way}`, { ...start, ...at })).toEqual([
          409,
          { detail: LANGGRAPH_ERROR_DETAILS.checkpoint_not_forkable },
        ]);
    expect(LANGGRAPH_ERROR_DETAILS.checkpoint_not_forkable).toMatch(
      /without a checkpoint.*update_state/su,
    );
  });

  it("keeps the plain text where the same code has another reason", async () => {
    const call = await refusing("checkpoint_not_forkable");
    expect(await call("/threads/t/runs", start)).toEqual(conflict);
    expect(await call("/threads/t/state", { values: { text: "x" } })).toEqual(conflict);
    expect(
      await call("/threads/t/state", { values: { text: "x" }, checkpoint_id: "earlier" }),
    ).toEqual(conflict);
  });

  it("keeps the plain text for a code that has none, never Studio's message", async () => {
    const call = await refusing("invalid_run");
    expect(await call("/threads/t/runs", { ...start, checkpoint_id: "earlier" })).toEqual(conflict);
  });
});
