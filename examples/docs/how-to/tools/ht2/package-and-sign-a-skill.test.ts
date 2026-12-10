// "Package and sign a skill": the package carries the skill, its tool list and a signature; only a
// package that verifies installs; the skill's instructions reach the model; a tool outside the
// package's list is refused before it runs; and every refusal the page names reads as it says.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createHmacSkillSigner, defineSkill, defineSkillArtifact, permissionManifestFromSkill } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { main as output, RECORDED } from "./package-and-sign-a-skill-output.ts";
import { agentTools, installSkill, main, orderStatus, packageSkill } from "./package-and-sign-a-skill.ts";

async function inTempDir<T>(run: (dir: string) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), "omega-howto-skill-test-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("the check prints two tools that ran, one refused, the answer and the refused tampered package", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { requests, refused } = await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "lookup_order ran",
    "track_shipment ran",
    "cancel_order refused: default-deny: 'cancel_order' is not trusted and no allow lease granted it",
    "answer: Order A-17 has shipped and arrives Friday. I cannot cancel orders.",
    "after tampering: order-status not installed: skill artifact signature verification failed (untrusted key or tampered content)"
  ]);
  assert.match(refused, /signature verification failed/);
  assert.ok(requests[0]!.view.system.includes("Never change an order."), "the skill's instructions reach the model");
});

test("the package holds the skill, its tool list and a signature over both", async () => {
  await inTempDir(async (dir) => {
    const file = join(dir, "order-status.skill.json");
    await packageSkill(file, "demo-signing-key");
    const onDisk = JSON.parse(await readFile(file, "utf8"));
    assert.equal(onDisk.protocol, "omega-skill-artifact/v0");
    assert.deepEqual(onDisk.permissions, { allowedTools: ["lookup_order", "track_shipment"] });
    assert.equal(onDisk.provenance.keyFingerprint, "support-2026");
    assert.equal(onDisk.skill.name, "order-status");
  });
});

test("cancel_order's body never runs", async (t) => {
  t.mock.method(console, "log", () => {});
  const cancel = agentTools.find((definition) => definition.name === "cancel_order")!;
  const ran: string[] = [];
  const original = cancel.execute;
  t.mock.method(cancel, "execute", (input: { orderId: string }, context: never) => {
    ran.push(input.orderId);
    return original(input, context);
  });
  process.env.OMEGA_SKILL_SIGNING_KEY ||= "demo-signing-key";
  await inTempDir(async (dir) => {
    await withReplay({ exchanges: RECORDED }, () => main(join(dir, "order-status.skill.json")));
  });
  assert.deepEqual(ran, []);
});

test("an unsigned package, a package signed with another key, and an empty key are all refused", async () => {
  await inTempDir(async (dir) => {
    const unsigned = join(dir, "unsigned.json");
    await writeFile(unsigned, JSON.stringify(defineSkillArtifact(orderStatus, permissionManifestFromSkill(orderStatus))));
    await assert.rejects(
      installSkill(unsigned, "demo-signing-key"),
      /order-status not installed: unsigned skill artifact \(a signature is required for shared installs\)/
    );

    const otherKey = join(dir, "other-key.json");
    await packageSkill(otherKey, "another-key");
    await assert.rejects(installSkill(otherKey, "demo-signing-key"), /signature verification failed/);

    await assert.rejects(packageSkill(join(dir, "empty.json"), ""), /createHmacSkillSigner: a non-empty key is required/);
  });
});

test("the install scan refuses a skill that carries a credential", async () => {
  await inTempDir(async (dir) => {
    const leaky = defineSkill({ ...orderStatus, instructions: "Call the API with api_key=sk-live-1234567890." });
    const permissions = permissionManifestFromSkill(leaky);
    const signed = createHmacSkillSigner({ key: "demo-signing-key" }).sign(leaky, permissions);
    const file = join(dir, "leaky.json");
    await writeFile(file, JSON.stringify(defineSkillArtifact(leaky, permissions, signed)));
    await assert.rejects(
      installSkill(file, "demo-signing-key"),
      /skill install scan blocked: skill body contains forbidden pattern: (?:inline credential assignment|OpenAI API key token)/
    );
  });
});
