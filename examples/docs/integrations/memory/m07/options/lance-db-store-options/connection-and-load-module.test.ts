// An injected `connection` is used as given and left open by `close()`. `loadModule` replaces the
// package import: its module's `connect` opens the store. A loader that cannot find the package, or
// a module with no `connect`, fails with the named error and its reason.
import assert from "node:assert/strict";
import { test } from "node:test";
import { LanceDbMemoryStore, MemoryStoreOptionalDependencyError } from "@omega/memory";
import * as standIn from "../../lancedb-stand-in.ts";
import { main } from "./connection-and-load-module.ts";

test("connection and loadModule", async () => {
  let closed = 0;
  let loads = 0;
  const loadModule = async () => {
    loads += 1;
    return {
      connect: async (uri: string) => ({ ...(await standIn.connect(uri)), close: () => { closed += 1; } })
    };
  };
  const { seen } = await main("memory://docs-connection", loadModule);
  assert.deepEqual(seen, ["Written through your connection."]);
  assert.equal(loads, 2, "once for openLanceDbConnection, once for the store opened with loadModule");
  assert.equal(closed, 1, "close() closed the connection the store opened, not the injected one");
});

test("a loader that cannot find the package, or finds no connect, fails with the named error", async () => {
  const absent = Object.assign(new Error("Cannot find package '@lancedb/lancedb'"), { code: "ERR_MODULE_NOT_FOUND" });
  const reasons = [];
  for (const loadModule of [async () => { throw absent; }, async () => ({ version: "0.0.0" })]) {
    const error = await LanceDbMemoryStore.open("memory://docs-broken", { loadModule }).then(
      () => assert.fail("opened"),
      (caught: unknown) => caught
    );
    assert.ok(error instanceof MemoryStoreOptionalDependencyError);
    reasons.push(error.reason);
    if (error.reason === "unloadable") assert.match(error.message, /@lancedb\/lancedb exports no connect\. Exports seen: version/);
  }
  assert.deepEqual(reasons, ["absent", "unloadable"]);
});
