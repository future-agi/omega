// The prune mount against a stub upstream: deterministic HTTP, no Studio, no live provider.
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { afterEach, expect, it } from "vitest";
import type { ServeMountContext } from "./mounts/types.js";
import { threadPruneMount } from "./thread-prune.js";

const servers: Server[] = [];
afterEach(async () => { for (const server of servers.splice(0)) await new Promise(resolve => server.close(resolve)); });

async function upstream(answer: (threadId: string) => unknown): Promise<{ host: string; port: number }> {
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const { threadIds } = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { threadIds: string[] };
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer(threadIds[0]!)));
  });
  servers.push(server);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return { host: "127.0.0.1", port: (server.address() as AddressInfo).port };
}

async function prune(threadIds: readonly string[], answer: (threadId: string) => unknown) {
  const sent: Array<{ status: number; value: unknown }> = [];
  const context = {
    method: "POST", pathname: "/studio/v1/threads/prune", studioPage: false,
    req: Object.assign(Readable.from([Buffer.from(JSON.stringify({ threadIds }))]), { headers: {} }) as unknown as IncomingMessage,
    cors: {}, tokenAccepted: true, upstream: { ...await upstream(answer), token: "synthetic-upstream-token" },
    authorize: async () => undefined,
    sendJson: (status: number, value: unknown) => { sent.push({ status, value }); },
    sendError: (status: number, code: string) => { sent.push({ status, value: { error: { code } } }); }
  } as unknown as ServeMountContext;
  await threadPruneMount.handle(context);
  expect(sent).toHaveLength(1);
  return sent[0]!;
}

const removed = (threadId: string) => ({ deleted: [{ threadId, deletedRunIds: [], keptRunIds: [] }], skipped: [], prunedCount: 1 });

it("forwards a well-formed receiptFailed list from each page", async () => {
  const answer = await prune(["a", "b"], threadId => ({ ...removed(threadId), ...(threadId === "b" ? { receiptFailed: ["b"] } : {}) }));
  expect(answer).toEqual({ status: 200, value: { deleted: [removed("a").deleted[0], removed("b").deleted[0]], skipped: [], prunedCount: 2, receiptFailed: ["b"] } });
});
it.each([["a string", "ab"], ["a number item", [1]], ["an object", { 0: "a" }]])("refuses an upstream page whose receiptFailed is %s instead of spreading it", async (_, receiptFailed) => {
  const answer = await prune(["ab"], threadId => ({ ...removed(threadId), receiptFailed }));
  expect(answer).toEqual({ status: 500, value: { error: { code: "server_error" } } });
});
