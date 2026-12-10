// The vendors' own published examples pass the verifiers; any change to the body, or a replay
// outside Slack's window, is refused. The expected signatures are recomputed here with node:crypto,
// independently of @omega/gateway, so a typo in the example values cannot pass by accident.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { main } from "./vendor-vectors.ts";

test("Slack's and GitHub's published request examples verify; changed or replayed ones do not", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const checks = await main();
  assert.deepEqual(checks, {
    "slack: the published example": true,
    "slack: one byte changed": false,
    "slack: replayed 6 minutes later": false,
    "whatsapp: GitHub's published example": true,
    "whatsapp: one byte changed": false,
    "telegram: the token you set": true,
    "telegram: another token": false
  });
  assert.equal(log.mock.callCount(), 7);
});

test("the example values reproduce the vendors' signatures with plain node:crypto", () => {
  const source = readFileSync(new URL("./vendor-vectors.ts", import.meta.url), "utf8");
  const value = (name: string) => {
    const match = new RegExp(`${name}:\\s*((?:"[^"]*"\\s*\\+?\\s*)+)`).exec(source);
    assert.ok(match, `${name} is in the example`);
    return [...match[1]!.matchAll(/"([^"]*)"/g)].map((part) => part[1]).join("");
  };
  const slackSecret = /secret: "(8f74[^"]+)"/.exec(source)![1]!;
  const slackBody = value("body").startsWith("token=") ? value("body") : "";
  assert.equal(
    `v0=${createHmac("sha256", slackSecret).update(`v0:1531420618:${slackBody}`).digest("hex")}`,
    "v0=a2114d57b48eac39b9ad189dd8316235a7b4a8d21a10bd27519666489c69b503"
  );
  assert.equal(
    `sha256=${createHmac("sha256", "It's a Secret to Everybody").update("Hello, World!").digest("hex")}`,
    "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17"
  );
});
