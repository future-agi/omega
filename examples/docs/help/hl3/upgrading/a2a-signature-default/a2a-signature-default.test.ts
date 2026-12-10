// The upgrade pair for the signature default: a signaturePolicy with a key or key set and no mode now enforces, so a card that
// fails its check is refused before anything is sent. before.ts relied on sending anyway; after.ts opts back in with the
// one line mode: "inspect", which sends, records the failure and emits a process warning.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { A2AClientError } from "@omega/core";
import { startPeer } from "../../../../integrations/ix2/a2a/peer.ts";
import { signCard } from "../../../../integrations/ix2/a2a/options/signatures/sign-card.ts";
import { main as after } from "./after.ts";
import { main as before } from "./before.ts";

const SECRET = "fx-desk-card-signing-secret-2026"; // the publisher's HS256 secret: 32 bytes (RFC 7518 section 3.2)
const ROTATED = randomBytes(32).toString("base64url"); // a key the client holds that no longer signs the card

async function withPeer<T>(run: (cardUrl: string, rpcCalls: () => number) => Promise<T>): Promise<T> {
  const peer = await startPeer({ token: "fx-token", sign: (card) => signCard(card, { kid: "fx-2026", secret: SECRET }) });
  try {
    return await run(peer.cardUrl, () => peer.rpc().length);
  } finally {
    await peer.close();
  }
}

test("before.ts: a card that fails its check is now refused before anything is sent", async (t) => {
  const warn = t.mock.method(process, "emitWarning", () => {});
  await withPeer(async (cardUrl, rpcCalls) => {
    await assert.rejects(before(cardUrl, ROTATED), (error: unknown) => {
      assert.ok(error instanceof A2AClientError);
      assert.equal(error.message, "A2A Agent Card signature policy rejected card: A2A Agent Card signature for kid fx-2026 did not verify.");
      assert.equal(error.details.signature?.mode, "enforce");
      return true;
    });
    assert.equal(rpcCalls(), 0, "nothing reached the agent");
    assert.deepEqual(await before(cardUrl, SECRET), { sent: true, verified: true }, "a card that verifies is still sent to");
  });
  assert.equal(warn.mock.callCount(), 0);
});

test("after.ts: mode inspect sends anyway, records the failure and emits a warning", async (t) => {
  const warn = t.mock.method(process, "emitWarning", () => {});
  await withPeer(async (cardUrl, rpcCalls) => {
    assert.deepEqual(await after(cardUrl, ROTATED), { sent: true, verified: false });
    assert.equal(rpcCalls(), 1);
  });
  assert.equal(warn.mock.callCount(), 1);
  assert.deepEqual(warn.mock.calls[0]!.arguments[1], { code: "OMEGA_A2A_SIGNATURE_INSPECT_SENT" });
  assert.match(String(warn.mock.calls[0]!.arguments[0]), /^A2A message\/send is sent although the Agent Card's signature check failed, because signaturePolicy mode is "inspect": A2A Agent Card signature for kid fx-2026 did not verify\./);
});
