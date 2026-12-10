// The page runs the checkout's real OmegaStore and Client with no key and no network.
// fixtures/langgraph/store/base.py supplies only the seven names the adapter imports;
// this is NOT real-LangGraph compatibility or live-server authorization/ranking proof.
// drive.py replaces Client._opener as the SDK test does, and blocks Python socket use.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const EXAMPLE = fileURLToPath(new URL("./store.py", import.meta.url));
const DRIVER = fileURLToPath(new URL("./drive.py", import.meta.url));
const FIXTURES = fileURLToPath(new URL("./fixtures/", import.meta.url));
const SRC = fileURLToPath(new URL("../../../../../sdks/python/omega_client/src/", import.meta.url));
const NAMESPACE = ["users", "example-user", "preferences"];
const KEY = "tea";
const VALUE = { text: "I prefer green tea", kind: "preference" };
const ITEMS = "https://store.example.test/team/studio/v1/store/items";
const STAMP = "2026-01-01T00:00:00+00:00";

interface Run { readonly code: number | null; readonly stdout: string; readonly stderr: string }

function python(args: readonly string[] = []): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn("python3", ["-I", DRIVER, ...args], {
      // -I ignores PYTHONPATH; the driver explicitly adds these same fixed roots.
      env: { PATH: process.env.PATH ?? "", PYTHONPATH: [SRC, FIXTURES].join(delimiter) },
      timeout: 60_000
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => { resolve({ code, stdout, stderr }); });
  });
}

function call(method: string, query: unknown, body: unknown, url = ITEMS) {
  return { method, url, query, body, timeout: 0.5, authorization: "Bearer synthetic-docs-store-only" };
}
const identity = { namespace: [NAMESPACE], key: [KEY] };
const getQuery = { ...identity, refresh_ttl: ["true"] };
const searchBody = {
  namespace_prefix: NAMESPACE.slice(0, 2), filter: { kind: "preference" },
  limit: 10, offset: 0, refresh_ttl: true
};

test("shown Python lines stay within 100 characters", () => {
  assert.deepEqual(readFileSync(EXAMPLE, "utf8").split("\n").filter((line) => line.length > 100), []);
});

test("put/get round trip, prefix search and delete preserve the page's namespace and key", { timeout: 90_000 }, async () => {
  const ran = await python(["walkthrough"]);
  assert.equal(ran.code, 0, ran.stderr);
  const facts = JSON.parse(ran.stdout) as Record<string, unknown>;
  assert.deepEqual(facts.sources, {
    client: join(SRC, "omega_client", "__init__.py"),
    adapter: join(SRC, "omega_client", "langgraph_store.py"),
    langgraph: join(FIXTURES, "langgraph", "store", "base.py")
  });
  assert.equal(facts.constructionCalls, 0);
  assert.deepEqual(facts.namespace, NAMESPACE);
  assert.equal(facts.key, KEY);
  assert.equal(facts.put, null);
  const item = {
    type: "Item", namespace: NAMESPACE, namespaceType: "tuple", key: KEY, value: VALUE,
    created_at: STAMP, updated_at: STAMP
  };
  assert.deepEqual(facts.get, item);
  assert.deepEqual(facts.search, [{ ...item, type: "SearchItem", score: null }]);
  assert.equal(facts.delete, null);
  assert.equal(facts.afterDelete, null);
  assert.deepEqual(facts.searchAfterDelete, []);
  assert.equal(facts.deleteMissing, null);
  assert.equal(facts.remainingRows, 0);
  // Exact wire identities: no tenant/scope/id is derived or inserted by the adapter.
  assert.deepEqual(facts.calls, [
    call("PUT", {}, { namespace: NAMESPACE, key: KEY, value: VALUE }),
    call("GET", getQuery, null),
    call("POST", {}, searchBody, ITEMS + "/search"),
    call("DELETE", identity, null),
    call("GET", getQuery, null),
    call("POST", {}, searchBody, ITEMS + "/search"),
    call("DELETE", identity, null)
  ]);
});

test("route-absent 404 and authorization refusals propagate for get and delete", { timeout: 90_000 }, async () => {
  const ran = await python(["refusals"]);
  assert.equal(ran.code, 0, ran.stderr);
  const facts = JSON.parse(ran.stdout) as Record<string, unknown>;
  assert.equal(facts.invalidClientRejected, true);
  const errors = [
    { status: 404, code: "not_found" },
    { status: 401, code: "unauthorized" },
    { status: 403, code: "forbidden" }
  ];
  assert.deepEqual(facts.errors, [
    ...errors.map((error) => ({ operation: "get", ...error })),
    ...errors.map((error) => ({ operation: "delete", ...error }))
  ]);
  assert.deepEqual(facts.calls, [
    ...errors.map(() => call("GET", getQuery, null)),
    ...errors.map(() => call("DELETE", identity, null))
  ]);
});

test("check that it works prints the page's exact output", { timeout: 90_000 }, async () => {
  const ran = await python();
  assert.equal(ran.code, 0, ran.stderr);
  assert.equal(ran.stdout, [
    "put: None", "get: I prefer green tea", "search: tea", "delete: None",
    "get after delete: None", "search after delete: 0", "delete missing: None", ""
  ].join("\n"));
});

// Vary exactly one field of the accepted missing response in each named case.
const missingMessage = "No live item has this namespace and key.";
const discriminatorCases = [
  { guard: "status", status: 403, code: "not_found", message: missingMessage },
  { guard: "code", status: 404, code: "forbidden", message: missingMessage },
  { guard: "message", status: 404, code: "not_found", message: "Store route or access is unavailable." }
];
for (const operation of ["get", "delete"]) {
  for (const { guard, status, code, message } of discriminatorCases) {
    test(`${operation} rejects missing response with wrong ${guard} only`, { timeout: 90_000 }, async () => {
      const ran = await python(["discriminator", operation, guard]);
      assert.equal(ran.code, 0, ran.stderr);
      const facts = JSON.parse(ran.stdout) as Record<string, unknown>;
      assert.deepEqual(facts.error, { operation, status, code, message });
      assert.deepEqual(facts.calls, [
        operation === "get" ? call("GET", getQuery, null) : call("DELETE", identity, null)
      ]);
    });
  }
}

const storedRow = {
  namespace: NAMESPACE, key: KEY, value: VALUE,
  created_at: STAMP, updated_at: STAMP, expiresAt: null
};
test("batch keeps the first write after a later refusal without retry or rollback", { timeout: 90_000 }, async () => {
  const ran = await python(["partial-write"]);
  assert.equal(ran.code, 0, ran.stderr);
  const facts = JSON.parse(ran.stdout) as Record<string, unknown>;
  assert.deepEqual(facts.error, { status: 403, code: "forbidden", message: "Batch access is unavailable." });
  assert.deepEqual(facts.rows, [storedRow]);
  assert.deepEqual(facts.calls, [
    call("PUT", {}, { namespace: NAMESPACE, key: KEY, value: VALUE }),
    call("GET", getQuery, null)
  ]);
});

test("cancelling abatch leaves its worker running through the in-flight write", { timeout: 90_000 }, async () => {
  const ran = await python(["cancellation"]);
  assert.equal(ran.code, 0, ran.stderr);
  const facts = JSON.parse(ran.stdout) as Record<string, unknown>;
  assert.equal(facts.cancelled, true);
  assert.equal(facts.workerOffLoop, true);
  assert.equal(facts.workerFinished, true);
  assert.deepEqual(facts.rowsBeforeRelease, [storedRow]);
  assert.deepEqual(facts.callsBeforeRelease, [
    call("PUT", {}, { namespace: NAMESPACE, key: KEY, value: VALUE })
  ]);
  assert.deepEqual(facts.rows, [storedRow, { ...storedRow, key: "after-cancel" }]);
  assert.deepEqual(facts.calls, [
    call("PUT", {}, { namespace: NAMESPACE, key: KEY, value: VALUE }),
    call("PUT", {}, { namespace: NAMESPACE, key: "after-cancel", value: VALUE })
  ]);
});
