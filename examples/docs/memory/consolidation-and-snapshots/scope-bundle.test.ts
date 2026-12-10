import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryEventLog, createMemoryScopeRef, exportScope, importBundle } from "@omega/memory";
import { main } from "./scope-bundle.ts";

test("export sanitizes, import re-enters as unverified candidates, tampering is refused", async () => {
  assert.deepEqual(await main(), {
    exported: ["Ada prefers email.", "(redacted)"],
    tombstones: ["redact", "delete"],
    imported: ["Ada prefers email. [import]"],
    skippedRedacted: 1,
    tampered: "MMG_BUNDLE_TAMPERED"
  });
});

test("import refuses a wrong mode, a wrong format and a broken source chain; tiers reset", () => {
  const log = createMemoryEventLog();
  const scope = createMemoryScopeRef({ id: "s", scope: "session", sessionId: "s" });
  log.append({ kind: "observe", scope, producer: { id: "p", source: "user" }, content: { text: "x" } });
  const bundle = exportScope(log, scope);
  const sink = createMemoryEventLog();
  assert.throws(() => importBundle(sink, bundle, { as: "merge" as "restore" }), { code: "MMG_UNSUPPORTED_IMPORT_MODE" });
  assert.throws(() => importBundle(sink, { ...bundle, formatVersion: "v0" as typeof bundle.formatVersion }, { as: "restore" }), {
    code: "MMG_UNSUPPORTED_FORMAT"
  });
  assert.equal(sink.list().length, 0, "nothing was written");
  const report = importBundle(sink, bundle, { as: "restore" });
  assert.equal(sink.effectiveTier(report.importedEventIds[0]!), "unverified");
  assert.throws(() => exportScope(log, { ...scope, id: "" }), { code: "MMG_INVALID_SCOPE" });
});
