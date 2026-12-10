// SAP AI Core live smoke. Runs only when AICORE_SERVICE_KEY is set; skipped otherwise. The docs runner
// always skips it, even with the key set, so CI never calls SAP AI Core.
//
//   AICORE_SERVICE_KEY=<value> node --import tsx --test examples/docs/integrations/models/live/sap-ai-core.live.test.ts
//   The service key names the token host (`url`) and the API host (`serviceurls.AI_API_URL`). A
//   recording replaces them with <AICORE_AUTH_HOST> and <AICORE_API_HOST>, and its client id with
//   <AICORE_CLIENT_ID>. The client secret travels in a form body, which a recording does not keep.
import assert from "node:assert/strict";
import { test } from "node:test";
import { defineVendorSmoke, hider } from "./vendor-smoke.ts";

/** The values inside AICORE_SERVICE_KEY that a recording hides, by label. */
export function serviceKeyValues(env: Record<string, string | undefined>): Record<string, string> {
  try {
    const key = JSON.parse(env.AICORE_SERVICE_KEY ?? "") as { clientid?: string; url?: string; serviceurls?: { AI_API_URL?: string } };
    const host = (url: string | undefined) => (url === undefined ? "" : new URL(url).host);
    return { AICORE_AUTH_HOST: host(key.url), AICORE_API_HOST: host(key.serviceurls?.AI_API_URL), AICORE_CLIENT_ID: key.clientid ?? "" };
  } catch {
    return {};
  }
}

const STAND_IN_KEY = { clientid: "sb-stand-in!b1|aicore!b540", clientsecret: "stand-in", url: "https://auth.example.com/", serviceurls: { AI_API_URL: "https://api.ai.example.com" } };

test("SAP AI Core recording hides the service key's hosts and client id", () => {
  const hide = hider(["AICORE_RESOURCE_GROUP"], {}, serviceKeyValues({ AICORE_SERVICE_KEY: JSON.stringify(STAND_IN_KEY) }));
  assert.equal(hide("https://auth.example.com/oauth/token"), "https://<AICORE_AUTH_HOST>/oauth/token");
  assert.equal(
    hide('{"resources":[{"id":"d1","deploymentUrl":"https://api.ai.example.com/v2/inference/deployments/d1"}]}'),
    '{"resources":[{"id":"d1","deploymentUrl":"https://<AICORE_API_HOST>/v2/inference/deployments/d1"}]}'
  );
  assert.equal(hide('{"access_token":"eyJ.x","jti":"abc","scope":"sb-stand-in!b1|aicore!b540.read"}'), '{"access_token":"<redacted>","jti":"<redacted>","scope":"<AICORE_CLIENT_ID>.read"}');
  assert.deepEqual(serviceKeyValues({}), {});
});

defineVendorSmoke({
  vendor: "SAP AI Core",
  file: "sap-ai-core",
  model: "sap-ai-core:anthropic--claude-4.5-sonnet",
  needs: ["AICORE_SERVICE_KEY"],
  hide: ["AICORE_RESOURCE_GROUP"],
  hideValues: serviceKeyValues,
  standIn: {"AICORE_SERVICE_KEY": "{\"clientid\": \"stand-in\", \"clientsecret\": \"stand-in\", \"url\": \"https://auth.example.com\", \"serviceurls\": {\"AI_API_URL\": \"https://api.ai.example.com\"}}"},
  firstUrl: "https://auth.example.com/oauth/token",
  standInReply: (url) =>
    url.endsWith("/oauth/token") ? { access_token: "stand-in-token", expires_in: 3600 }
    : url.includes("/v2/lm/deployments") ? { resources: [{ id: "d-stand-in", status: "RUNNING" }] }
    : undefined,
  structuredOutput: "none (the schema travels in the system prompt)"
});
