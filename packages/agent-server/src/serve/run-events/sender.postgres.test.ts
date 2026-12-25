// The senders of servers that share one Postgres run store, against a real database: many notices at once, each delivered
// once. Runs only when OMEGA_TEST_POSTGRES_URL names a database.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { openStudioRunStoreUrl, type StudioDevStore } from "@omega/studio";
import { serveRunEventsNotices, ServeRunEventsSender } from "./sender.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const AT = "2026-11-18T00:00:00.000Z";
let cases = 0;

describe.skipIf(url === undefined || url === "")(
  "run notices of servers on one Postgres run store (OMEGA_TEST_POSTGRES_URL)",
  () => {
    const cleanups: Array<() => unknown> = [];
    afterEach(async () => {
      for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    });

    /** `servers` queues on one fresh schema, and a receiver that counts what it is sent, by notice id. */
    async function shared(servers: number) {
      const schema = `omega_senders_${process.pid}_${String((cases += 1))}`;
      const stores: Awaited<ReturnType<typeof openStudioRunStoreUrl>>[] = [];
      for (let index = 0; index < servers; index += 1) {
        const opened = await openStudioRunStoreUrl(url!, {
          schema,
          environment: "production",
          runEvents: { environment: "production", revision: 1 },
        });
        stores.push(opened);
        cleanups.push(() => opened.close());
      }
      const received = new Map<string, number>();
      const receiver: Server = createServer((request, response) => {
        const id = String(request.headers["idempotency-key"]);
        received.set(id, (received.get(id) ?? 0) + 1);
        request.resume();
        request.on("end", () => {
          response.writeHead(202, { "content-type": "application/json" }).end('{"webhook":"none"}');
        });
      });
      await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
      cleanups.push(() => {
        receiver.closeAllConnections();
        receiver.close();
      });
      const address = `http://127.0.0.1:${String((receiver.address() as AddressInfo).port)}/events`;
      // Of a dev store the queue asks only these.
      const queueOf = (store: (typeof stores)[number]["store"]) =>
        serveRunEventsNotices({
          runStoreExternal: true,
          records: { notices: store.notices },
          notices: { allowsWebhook: () => true, environment: "production" },
        } as unknown as StudioDevStore);
      const senderOf = (store: (typeof stores)[number]["store"]) => {
        const sender = new ServeRunEventsSender({
          notices: queueOf(store),
          credential: { url: address, keyId: "k", secret: "s" } as never,
          pollMs: 20,
          log: () => undefined,
        });
        cleanups.push(() => sender.stop());
        return sender;
      };
      const queued = async (count: number) => {
        const store = stores[0]!.store;
        await Promise.all(
          Array.from({ length: count }, async (_, index) => {
            const id = `run-${String(index)}`,
              owner = { pid: process.pid, server: "gone", attempt: "a1" };
            await store.index.start(
              {
                id,
                workflowId: "flow",
                traceId: "",
                executionId: id,
                createdAt: AT,
                startedAt: AT,
                workflow: { id: "flow", name: "Flow", nodes: [], edges: [] },
                input: { input: {} },
                steps: [],
                checkpoints: [],
              },
              owner,
            );
            await store.index.settle(id, owner, "succeeded", {
              steps: [],
              checkpoints: [],
              at: new Date().toISOString(),
            });
          }),
        );
      };
      return { stores, received, senderOf, queueOf, queued };
    }

    it.each([1, 3])(
      "%i server(s): 200 runs that end at once give 200 deliveries, each notice once",
      async (servers) => {
        const { stores, received, senderOf, queued } = await shared(servers);
        for (const { store } of stores) senderOf(store).start();
        await queued(200);
        await expect
          .poll(async () => await stores[0]!.store.notices.pendingCount(), { timeout: 30_000 })
          .toBe(0);
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(received.size).toBe(200);
        expect([...received.values()].filter((times) => times > 1)).toEqual([]);
      },
      60_000,
    );

    it("gives a notice that a server took and did not send to the next one after its time", async () => {
      const { stores, queueOf, queued } = await shared(2);
      await queued(3);
      const [first, second] = stores.map(({ store }) => queueOf(store)) as [
        ReturnType<typeof queueOf>,
        ReturnType<typeof queueOf>,
      ];
      const at = (ms: number) => new Date(Date.now() + ms).toISOString();
      const taken = await first.take!(at(0), at(1_000), 2);
      expect(taken).toHaveLength(2);
      const rest = await second.take!(at(0), at(1_000), 5);
      expect(rest).toHaveLength(1);
      expect(taken.map((row) => row.noticeId)).not.toContain(rest[0]!.noticeId);
      expect(await second.take!(at(500), at(2_000), 5)).toEqual([]);
      const again = await second.take!(at(1_500), at(3_000), 5);
      expect(again.map((row) => row.noticeId).sort()).toEqual(
        [...taken, ...rest].map((row) => row.noticeId).sort(),
      );
      expect(again.every((row) => row.state === "pending" && row.tries === 0)).toBe(true);
    }, 60_000);
  },
);
