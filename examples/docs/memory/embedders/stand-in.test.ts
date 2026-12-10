// The recording `fetch` the per-vendor embedder examples use: it records each request and never reveals
// the credential, only its scheme.
import assert from "node:assert/strict";
import { test } from "node:test";
import { describeCall, standInFetch } from "./stand-in.ts";

test("standInFetch records the URL, the auth header and the JSON body, and answers", async () => {
  const standIn = standInFetch((url) => ({ echoed: url }));
  const response = await standIn.fetch("https://example.test/embed", {
    method: "POST",
    headers: { authorization: "Bearer secret-value", "content-type": "application/json" },
    body: JSON.stringify({ model: "m", texts: ["a", "b"] })
  });
  assert.deepEqual(await response.json(), { echoed: "https://example.test/embed" });
  assert.equal(standIn.calls.length, 1);
  assert.equal(standIn.calls[0]?.authorization, "Bearer secret-value");
  const described = describeCall(standIn.calls[0]!);
  assert.ok(described.includes("auth Bearer, 2 texts"), described);
  assert.ok(!described.includes("secret-value"), "the credential is never printed");
});

test("a form body is recorded as a form, with no texts", async () => {
  const standIn = standInFetch(() => ({}));
  await standIn.fetch("https://example.test/token", { method: "POST", body: "grant_type=x" });
  assert.equal(standIn.calls[0]?.body.form, "grant_type=x");
  assert.ok(describeCall(standIn.calls[0]!).includes("auth none, 0 texts"));
});

test("a credential in a form body is never printed", async () => {
  const standIn = standInFetch(() => ({}));
  await standIn.fetch("https://example.test/token", { method: "POST", body: "grant_type=x&apikey=FAKE-SECRET-123&token=T0K" });
  const described = describeCall(standIn.calls[0]!);
  assert.ok(!described.includes("FAKE-SECRET-123") && !described.includes("T0K"), described);
});
