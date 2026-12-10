import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./secret-and-verify.ts";

test("no secret answers 503; a custom verify replaces the HMAC check; an unknown platform is 404", async () => {
  const { statuses } = await main();
  assert.deepEqual(statuses, { echoNoSecret: 503, crmBearer: 200, crmHmacOnly: 401, unknown: 404 });
});

test("registering a platform again replaces it at once, secret included", async () => {
  const { echoAfterRotation, platforms, configured } = await main();
  assert.equal(echoAfterRotation, 200);
  assert.deepEqual(platforms, ["echo", "crm"]);
  assert.deepEqual(configured, { echo: true, sms: false });
});
