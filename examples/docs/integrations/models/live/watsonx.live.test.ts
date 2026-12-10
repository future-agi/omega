// IBM watsonx.ai live smoke. Runs only when WATSONX_AI_APIKEY, WATSONX_AI_PROJECT_ID are set; skipped
// otherwise. The docs runner always skips it, even with them set, so CI never calls IBM watsonx.ai.
//
//   WATSONX_AI_APIKEY=<value> WATSONX_AI_PROJECT_ID=<value> node --import tsx --test examples/docs/integrations/models/live/watsonx.live.test.ts
import { defineVendorSmoke } from "./vendor-smoke.ts";

defineVendorSmoke({
  vendor: "IBM watsonx.ai",
  file: "watsonx",
  model: "watsonx:ibm/granite-4-h-small",
  needs: ["WATSONX_AI_APIKEY", "WATSONX_AI_PROJECT_ID"],
  hide: ["WATSONX_AI_PROJECT_ID", "WATSONX_AI_URL"],
  standIn: {"WATSONX_AI_APIKEY": "stand-in", "WATSONX_AI_PROJECT_ID": "stand-in-project"},
  firstUrl: "https://iam.cloud.ibm.com/identity/token",
  standInReply: (url) => (url.startsWith("https://iam.cloud.ibm.com/") ? { access_token: "stand-in-token", expires_in: 3600 } : undefined),
  structuredOutput: "none (the schema travels in the system prompt)"
});
