// Cohere live smoke. Runs only when COHERE_API_KEY or CO_API_KEY is set; skipped
// otherwise. The docs runner always skips it, even with the key set, so CI never calls Cohere.
//
//   COHERE_API_KEY=<value> node --import tsx --test examples/docs/integrations/models/live/cohere.live.test.ts
import { defineVendorSmoke } from "./vendor-smoke.ts";

defineVendorSmoke({
  vendor: "Cohere",
  file: "cohere",
  model: "cohere:command-a-03-2025",
  needs: [["COHERE_API_KEY", "CO_API_KEY"]],
  standIn: {"COHERE_API_KEY": "stand-in"},
  firstUrl: "https://api.cohere.com/v2/chat",
  structuredOutput: "none (the schema travels in the system prompt)"
});
