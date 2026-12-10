// EmbodimentProfileOptions: enabled gates the whole profile; memory, curiosity and layeredMemory
// change what a run's turns do; initialTools, dualProcessPolicy, biasGuardConfig and learning change
// the organs you call on the profile yourself.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createEmbodimentProfile } from "@omega/core";
import { main } from "./profile.ts";

test("each option changes its organ", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    "enabled absent: undefined",
    "curiosity:      exploration after 1 stalled turn false, after 2 true",
    "memory:         consolidation pressure, default skipped",
    "initialTools:   single, default none",
    "dualProcess:    slow, default fast",
    "biasGuard:      hold back true, default false",
    "learning:       redaction-gate, default captured true"
  ]);
});

test("enabled: false is the same as absent, and layeredMemory adds a scoped backend", () => {
  assert.equal(createEmbodimentProfile({ enabled: false }), undefined);
  const layered = createEmbodimentProfile({ enabled: true, layeredMemory: { enabled: true } })!;
  assert.notEqual(layered.layeredMemory, undefined);
  assert.equal(typeof layered.promoteMemory, "function");
  const plain = createEmbodimentProfile({ enabled: true, layeredMemory: {} })!;
  assert.equal(plain.layeredMemory, undefined, "layeredMemory without enabled: true keeps the plain loop");
  assert.equal(plain.promoteMemory, undefined);
});
