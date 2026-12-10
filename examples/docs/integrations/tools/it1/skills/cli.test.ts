// `omega skill verify` on a signed artifact: without the key the signature is only present (exit 3),
// with the right key it verifies, with another key the artifact is blocked, and an Ed25519-signed
// artifact verifies with the publisher's public key alone.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./cli.ts";

test("omega skill verify, with no key, the signing key and another key", async () => {
  assert.deepEqual(await main(), [
    "$ omega skill verify refunds.artifact.json",
    "skill artifact 'refunds' passed checks; signature present, NOT cryptographically verified (set OMEGA_SKILL_SIGNING_KEY or pass --public-key)",
    "(exit 3)",
    "$ OMEGA_SKILL_SIGNING_KEY=demo-signing-key omega skill verify refunds.artifact.json",
    "skill artifact 'refunds' verified OK",
    "(exit 0)",
    "$ OMEGA_SKILL_SIGNING_KEY=another-key omega skill verify refunds.artifact.json",
    "skill artifact 'refunds' BLOCKED: skill artifact signature verification failed (untrusted key or tampered content)",
    "(exit 1)",
    "$ omega skill verify refunds.ed25519.json --public-key publisher.pub.pem",
    "skill artifact 'refunds' verified OK",
    "(exit 0)"
  ]);
});
