/** A memory whose lock another program does not give back: the trace event names the file in a field of its own, the model's tool result does not. */
import { symlink, writeFile } from "node:fs/promises";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore } from "@omega/memory";
import { afterEach, beforeEach, expect, it } from "vitest";
import { heldLeaseField } from "./memory-held-lease.js";
import { memoryTools } from "./memory-tools.js";

const START =
  "Timed out waiting for the memory dispatch lease; refusing to dispatch or write without it.";
let dir = "";
let lock = "";
let store: FileMemoryStore;
beforeEach(async () => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-held-lease-")));
  const file = path.join(dir, "memory.json");
  store = new FileMemoryStore(file, { selector: null, embedder: null, encryption: false });
  await store.put({ scope: "global", content: "first", tags: [], importance: 0.5 });
  lock = `${file}.selection-dispatch.lock`;
  const owner = "omega-memory-dispatch-v1-ffffffffffffffff-17-00000000-0000-0000-0000-000000000000";
  await (process.platform === "win32" ? writeFile(lock, owner) : symlink(owner, lock));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const refusal = () =>
  store
    .put({ scope: "global", content: "second", tags: [], importance: 0.5 }, { lockTimeoutMs: 0 })
    .then(
      () => undefined,
      (error: unknown) => error as Error,
    );

it("gives the store's words about the lock a field of their own", async () => {
  const error = await refusal();
  expect(error?.message).toBe(START);
  const { heldLease } = heldLeaseField(error);
  expect(heldLease?.startsWith(`The file '${lock}' has been held since `)).toBe(true);
  expect(heldLease).toContain("by process 17,");
  for (const other of [
    new Error("boom"),
    "boom",
    undefined,
    Object.assign(new Error("boom"), { details: { heldLease: 4 } }),
  ])
    expect(heldLeaseField(other)).toEqual({});
});

it("tells the model neither the file nor to delete it", async () => {
  const remember = memoryTools({ store })[0];
  const context = {
    agent: { id: "a", name: "A", model: "mock", instructions: "" },
    runId: "r",
    sessionId: "s",
    userId: "u",
    workspaceId: "w",
    remember: async () => {
      throw await refusal();
    },
  } as never;
  const said = await Promise.resolve()
    .then(() => remember.execute({ fact: "I like green tea" }, context))
    .then(
      (result) => JSON.stringify(result),
      (error: unknown) => (error as Error).message,
    );
  expect(said).toContain("Timed out waiting for the memory dispatch lease");
  expect(said).not.toContain(dir);
  expect(said).not.toContain("delete");
});
