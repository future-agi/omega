// Records and stores: a same-code upsert keeps the version and carries counters, new code bumps it;
// the file holds the record's fields and its code's digest; a recompiled tool turns a throw into
// { ok: false, error } and the ledger counts it; quarantine is stricter than the self-heal rule; the
// versioned store keeps a version only when the code changes, saves a retirement in place, keeps each
// version's tests, and runs them before a rollback.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { VersionedFileForgedToolStore, compileForgedToolDefinition, makeForgedToolRecord, upsertForgedToolRecord } from "@omega/core";
import { main } from "./records.ts";

test("records, versions, a recompiled tool and the two health rules", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    "same code again: v1, successes 5",
    "new code: v2, successes 5",
    "on disk: protocol, name, description, inputSchemaProperties, code, codeSha256, capability, version, successes, failures",
    'ratio({"part":1,"whole":4}) = {"ratio":0.25}',
    'ratio({"part":1,"whole":0}) = {"ok":false,"error":"whole must not be 0"}',
    'ratio({"part":2,"whole":0}) = {"ok":false,"error":"whole must not be 0"}',
    "4 calls, 3 errors, 0 empty consumed: emptyRate=0 unhealthy=false quarantined=true",
    "4 calls, 3 errors, 1 empty consumed: emptyRate=0 unhealthy=true quarantined=true",
    "versioned: kept v1,v2, current v2, retired=true",
    "v1 tests [1 of 4], v2 tests [1 of 4,whole 0 throws]",
    "v1 codeSha256 597ecaeca634..., v2 53fc91c54aa2...",
    "rollback to v1: rolledBack=true tested=true failedTests=[], current v1"
  ]);
});

test("codeSha256 is the SHA-256 of the code, the digest a forged tool's annotations carry", () => {
  const code = "function ratio(input) { return { ratio: input.part / input.whole }; }";
  const record = makeForgedToolRecord({ name: "ratio", description: "part / whole", code, codeSha256: "ignored" });
  assert.equal(record.codeSha256, createHash("sha256").update(code, "utf8").digest("hex"));
  assert.equal(record.codeSha256?.slice(0, 12), "597ecaeca634");
});

// Pins the rollback rule on the Tool forge options page: a stored test of the target that fails refuses
// the rollback, and nothing changes; a target with no stored tests rolls back with tested: false.
test("a rollback whose target fails a stored test is refused; one with no tests says it was not tested", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omega-forge-rollback-"));
  try {
    const store = new VersionedFileForgedToolStore(join(dir, "versioned.json"));
    const quarter = { name: "1 of 4", input: { part: 1, whole: 4 }, assertion: "equals", expected: { ratio: 0.25 } } as const;
    const zero = { name: "whole 0 throws", input: { part: 1, whole: 0 }, assertion: "throws", expected: null } as const;
    const record = (code: string, tests?: readonly (typeof quarter | typeof zero)[]) =>
      makeForgedToolRecord({ name: "ratio", description: "part / whole", code, ...(tests ? { tests } : {}) });
    store.save([record("function ratio(input) { return { ratio: input.part / input.whole }; }", [quarter, zero])]);
    store.save([record("function ratio(input) { if (!input.whole) throw new Error('0'); return { ratio: input.part / input.whole }; }")]);
    const refused = store.rollback("ratio", 1)!;
    assert.deepEqual([refused.rolledBack, refused.tested, refused.failedTests], [false, true, ["whole 0 throws"]]);
    assert.equal(store.currentOf("ratio")!.version, 2);
    store.save([record("function ratio(input) { return { ratio: 0 }; }")]);
    const untested = store.rollback("ratio", 2)!;
    assert.deepEqual([untested.rolledBack, untested.tested, untested.failedTests], [true, false, []]);
    assert.equal(store.currentOf("ratio")!.version, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Pins the merge rule on the Tool forge options page: a same-name upsert, the path every repair and
// retirement takes, keeps the sandbox fields of the same code even when the new record leaves them out, so a
// re-saved or retired sandbox tool never reloads in-process; new code takes the runtime its record names, so a
// sandbox repair stays in the sandbox and a pure repair reloads as the pure tool the forge registered.
test("an upsert keeps the runtime of the same code; new code takes the runtime its record names", async () => {
  const sandboxed = makeForgedToolRecord({
    name: "count", description: "Count.", runtime: "sandbox", language: "node", deps: ["lodash"],
    code: "function tool(input) { return { where: typeof process }; }"
  });
  assert.equal(compileForgedToolDefinition(sandboxed), null, "a sandbox record needs a sandbox");
  const [resaved] = upsertForgedToolRecord([sandboxed], makeForgedToolRecord({ name: "count", description: "Count.", code: sandboxed.code }));
  assert.deepEqual([resaved!.runtime, resaved!.language, resaved!.deps], ["sandbox", "node", ["lodash"]]);
  assert.equal(compileForgedToolDefinition(resaved!), null, "same code: still a sandbox record");
  const v2 = "function tool(input) { return { where: typeof process, v: 2 }; }";
  const [repaired] = upsertForgedToolRecord([sandboxed], { ...sandboxed, code: v2 });
  assert.deepEqual([repaired!.runtime, repaired!.language, repaired!.deps], ["sandbox", "node", ["lodash"]]);
  assert.equal(compileForgedToolDefinition(repaired!), null, "a sandbox repair stays in the sandbox");
  for (const runtime of [undefined, "pure"] as const) {
    const incoming = makeForgedToolRecord({ name: "count", description: "Count.", code: v2, ...(runtime !== undefined ? { runtime } : {}) });
    const [pure] = upsertForgedToolRecord([sandboxed], incoming);
    assert.deepEqual([pure!.runtime, pure!.language, pure!.deps], [runtime, undefined, undefined]);
    const tool = compileForgedToolDefinition(pure!);
    assert.notEqual(tool, null, "a pure repair compiles in this process");
    // F1-b's context control applies to an explicitly pure replacement, never a sandbox downgrade.
    assert.deepEqual(await tool!.execute({} as never, {} as never), { where: "undefined", v: 2 });
  }
});
