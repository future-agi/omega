// Mistral live smoke. Runs only when MISTRAL_API_KEY is set; skipped
// otherwise. The docs runner always skips it, even with the key set, so CI never calls Mistral.
//
//   MISTRAL_API_KEY=<value> node --import tsx --test examples/docs/integrations/models/live/mistral.live.test.ts
import { defineVendorSmoke } from "./vendor-smoke.ts";

defineVendorSmoke({
  vendor: "Mistral",
  file: "mistral",
  model: "mistral:mistral-large-latest",
  needs: ["MISTRAL_API_KEY"],
  standIn: {"MISTRAL_API_KEY": "stand-in"},
  firstUrl: "https://api.mistral.ai/v1/chat/completions",
  structuredOutput: "none (the schema travels in the system prompt)"
});
