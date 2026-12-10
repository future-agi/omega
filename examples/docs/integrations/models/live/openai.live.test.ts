// OpenAI live smoke. Runs only with OPENAI_API_KEY set; skipped otherwise. The docs runner always
// skips it, even with the key set, so CI never calls OpenAI.
//
//   OPENAI_API_KEY=<key> node --import tsx --test examples/docs/integrations/models/live/openai.live.test.ts
import { defineVendorSmoke } from "./vendor-smoke.ts";

defineVendorSmoke({
  vendor: "OpenAI",
  file: "openai",
  model: "openai:gpt-4o-mini",
  needs: ["OPENAI_API_KEY"],
  standIn: { OPENAI_API_KEY: "stand-in" },
  firstUrl: "https://api.openai.com/v1/responses",
  structuredOutput: "text.format"
});
