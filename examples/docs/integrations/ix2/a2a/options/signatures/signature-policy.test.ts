// enforce with the publisher's key sends; with another key it refuses before sending; each
// verification option fails the card it should.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./signature-policy.ts";
import { SECRET, main as output } from "./signature-policy-output.ts";
import { octJwk, signCard } from "./sign-card.ts";

test("signature policy and verification options", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { peer } = await output();
  assert.deepEqual(log.mock.calls.map((call) => String(call.arguments[0])), [
    "enforce, the publisher's key: sent; verified fx-2026",
    "enforce, another key: refused before sending: signature_mismatch",
    "unsigned, requireSignature ok false; issues: signature_required",
    "only ES256 allowed         ok false; issues: algorithm_not_allowed",
    "key revoked                ok false; issues: key_revoked",
    "key expired                ok false; issues: key_expired",
    "key pinned to RS256        refused: A2AClientError",
    "as of 2026-01-01           ok true; issues: none"
  ]);
  assert.equal(peer.rpc().length, 1, "only the trusted card was sent to");
  assert.equal(octJwk("k", SECRET).kty, "oct");
  assert.ok(Array.isArray(signCard({ name: "x" }, { kid: "k", secret: SECRET }).signatures));
  assert.equal(typeof main, "function");
});
