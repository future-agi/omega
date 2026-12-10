import { expect, it } from "vitest";
import { withSessionEdit, withSessionRun } from "./session-thread-queue.js";
import { InMemoryThreadStore } from "./thread-memory.js";

it("admits a waiting reader batch after earlier edits, ahead of later edits", async () => {
  const store = new InMemoryThreadStore();
  const release = Promise.withResolvers<void>();
  const order: string[] = [];
  const active = withSessionEdit(store, "s", () => release.promise);
  const earlier = withSessionEdit(store, "s", async () => { order.push("earlier edit"); });
  const reader1 = withSessionRun(store, "s", async () => { order.push("reader 1"); });
  const reader2 = withSessionRun(store, "s", async () => { order.push("reader 2"); });
  const later = withSessionEdit(store, "s", async () => { order.push("later edit"); });
  const outcome = Promise.allSettled([active, earlier, reader1, reader2, later]);
  release.resolve();
  const results = await outcome;
  expect(order).toEqual(["earlier edit", "reader 1", "reader 2"]);
  expect(results.slice(0, 4).map(result => result.status)).toEqual(Array(4).fill("fulfilled"));
  expect(results[4]).toMatchObject({ status: "rejected", reason: expect.objectContaining({ message: expect.stringContaining("new transcript-loading run") }) });
});

it("admits a waiting run before a stream of successor edits can starve it", async () => {
  const store = new InMemoryThreadStore();
  const release = Promise.withResolvers<void>();
  const order: (number | string)[] = [];
  const active = withSessionEdit(store, "s", () => release.promise);
  const run = withSessionRun(store, "s", async () => { order.push("run"); });
  const edits: Promise<unknown>[] = [];
  function enqueue(n: number) {
    edits.push(withSessionEdit(store, "s", async () => {
      order.push(n);
      if (n < 40) enqueue(n + 1);
    }).catch(() => {}));
  }
  enqueue(1);
  release.resolve();
  await Promise.all([active, run]);
  await Promise.all(edits);
  expect(order[0]).toBe("run");
});

it("does not refuse a queued edit for a pre-aborted run", async () => {
  const store = new InMemoryThreadStore();
  const release = Promise.withResolvers<void>();
  const reason = new Error("canceled");
  const first = withSessionRun(store, "s", () => release.promise);
  let edited = false;
  const edit = withSessionEdit(store, "s", async () => { edited = true; });
  const canceled = withSessionRun(store, "s", async () => { throw new Error("loaded"); }, AbortSignal.abort(reason));
  const outcome = Promise.allSettled([first, edit, canceled]);
  release.resolve();
  expect(await outcome).toEqual([
    { status: "fulfilled", value: undefined }, { status: "fulfilled", value: undefined }, { status: "rejected", reason },
  ]);
  expect(edited).toBe(true);
});

it("releases a reader reservation canceled at edit completion without refusing the next edit", async () => {
  const store = new InMemoryThreadStore();
  const release = Promise.withResolvers<void>();
  const controller = new AbortController();
  const reason = new Error("canceled at admission");
  const active = withSessionEdit(store, "s", () => release.promise);
  const canceled = withSessionRun(store, "s", async () => { throw new Error("loaded"); }, controller.signal);
  let edited = false;
  const later = withSessionEdit(store, "s", async () => { edited = true; });
  void release.promise.then(() => controller.abort(reason));
  const outcome = Promise.allSettled([active, canceled, later]);
  release.resolve();
  expect(await outcome).toEqual([
    { status: "fulfilled", value: undefined }, { status: "rejected", reason }, { status: "fulfilled", value: undefined },
  ]);
  expect(edited).toBe(true);
});
