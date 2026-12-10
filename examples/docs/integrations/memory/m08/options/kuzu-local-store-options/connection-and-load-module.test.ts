// `loadModule` replaces the `kuzu` import, and the module it returns opens the database. A store
// given `database` draws its connection from it; a store given `connection` uses that one. Neither
// opens a database of its own, and `close()` closes neither connection: the count query runs on
// `yours` after the store closed, and the stand-in refuses statements on a closed connection. Every
// result is closed once read, and the database is closed by its owner. A store that opened the
// database itself closes its connection and that database. A loader that cannot find the package,
// or a module with no `Database`, fails with the named error and its reason.
import assert from "node:assert/strict";
import { test } from "node:test";
import { KuzuLocalMemoryStore, MemoryStoreOptionalDependencyError } from "@omega/memory";
import * as kuzu from "../../stand-ins-kuzu-local.ts";
import { main } from "./connection-and-load-module.ts";

test("database and connection are used as given and left open", async () => {
  let loads = 0;
  const loadModule = async () => {
    loads += 1;
    return kuzu;
  };
  const { listed, stored } = await main("/data/omega-kuzu", loadModule);

  assert.deepEqual(listed, ["Keep all receipts."]);
  assert.equal(stored, 1, "your connection still ran a query after the store closed");
  assert.equal(loads, 1, "only openKuzuLocalDatabase loaded the module");
  assert.deepEqual(kuzu.opened.map((open) => open.path), ["/data/omega-kuzu"], "one Database, opened by you");
  assert.equal(kuzu.connections.length, 2, "one drawn by the store from `database`, one yours");
  assert.equal(kuzu.connections[0]!.closed, false, "close() left the connection drawn from `database` open");
  assert.ok(kuzu.results.length > 0 && kuzu.results.every((result) => result.closed), "every result read was closed");
  assert.equal(kuzu.databaseObjects.length, 1);
  assert.equal(kuzu.databaseObjects[0]!.closed, true, "the example closed its own database last");
});

test("a store that opens the database itself closes its own connection", async () => {
  const store = await KuzuLocalMemoryStore.open("/data/omega-kuzu-owned", { loadModule: async () => kuzu });
  const own = kuzu.connections.at(-1)!;
  const database = kuzu.databaseObjects.at(-1)!;
  assert.equal(kuzu.opened.at(-1)!.path, "/data/omega-kuzu-owned");
  await store.put({ scope: "global", content: "Rotate the API keys.", tags: [], importance: 0.5 });
  assert.equal(database.closed, false);
  await store.close();
  assert.equal(own.closed, true);
  assert.equal(database.closed, true, "the database the store opened is closed with it");
  assert.ok(kuzu.results.every((result) => result.closed), "the store closed every result it read");
});

test("a loader that cannot find the package, or finds no Database, fails with the named error", async () => {
  const absent = Object.assign(new Error("Cannot find package 'kuzu'"), { code: "ERR_MODULE_NOT_FOUND" });
  const loaders = [async () => { throw absent; }, async () => ({ VERSION: "0.11.3" })];
  const reasons = [];
  for (const loadModule of loaders) {
    const error = await KuzuLocalMemoryStore.open("/data/omega-kuzu-broken", { loadModule }).then(
      () => assert.fail("opened"),
      (caught: unknown) => caught
    );
    assert.ok(error instanceof MemoryStoreOptionalDependencyError);
    assert.equal(error.installCommand, "npm install kuzu@0.11.3");
    reasons.push(error.reason);
    if (error.reason === "unloadable") assert.match(error.message, /kuzu exports no Database\. Exports seen: VERSION/);
  }
  assert.deepEqual(reasons, ["absent", "unloadable"]);
});
