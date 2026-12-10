import assert from "node:assert/strict";
import { test } from "node:test";
import { compileMemoryOntology } from "@omega/memory";
import { main } from "./mention.ts";

test("context and at decide which cues count; kind gates surface-only types", async () => {
  assert.deepEqual(await main(), {
    noContext: "untyped (none)",
    firstMention: "untyped (none)",
    secondMention: "service (cue)",
    asPath: "file (surface)",
    asProper: "untyped (none)"
  });
});

const ops = compileMemoryOntology({
  id: "ops",
  version: "1",
  relationTypes: [],
  entityTypes: [
    { id: "service", label: "Service", description: "A deployed service.", patterns: ["-svc$"], cues: ["deploy"] }
  ]
});

test("a name the context does not contain makes the whole context the cue window", () => {
  const context = `We deploy on Fridays.${" ".repeat(200)}Hermes is new.`;
  assert.equal(ops.typeMention({ name: "Zeus", kind: "proper", context }).typeId, "service");
  assert.equal(ops.typeMention({ name: "Hermes", kind: "proper", context }).typeId, undefined);
});

test("patterns read only the name; a blank name is never typed", () => {
  const assignment = ops.typeMention({ name: "billing-svc", kind: "identifier" });
  assert.deepEqual(assignment, { typeId: "service", confidence: 0.9, evidence: "pattern", matched: "-svc$" });
  assert.equal(ops.typeMention({ name: "  ", kind: "proper", context: "deploy" }).typeId, undefined);
});

test("a non-finite at falls back to the first occurrence of the name", () => {
  const context = `Atlas${" ".repeat(80)}deploy Atlas`;
  assert.equal(ops.typeMention({ name: "Atlas", kind: "proper", context, at: Number.NaN }).typeId, undefined);
  assert.equal(ops.typeMention({ name: "Atlas", kind: "proper", context, at: context.lastIndexOf("Atlas") }).typeId, "service");
});
