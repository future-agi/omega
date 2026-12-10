// Groq live smoke. Runs only when GROQ_API_KEY is set; skipped
// otherwise. The docs runner always skips it, even with the key set, so CI never calls Groq.
//
//   GROQ_API_KEY=<value> node --import tsx --test examples/docs/integrations/models/live/groq.live.test.ts
import { defineVendorSmoke } from "./vendor-smoke.ts";

defineVendorSmoke({
  vendor: "Groq",
  file: "groq",
  model: "groq:openai/gpt-oss-120b",
  needs: ["GROQ_API_KEY"],
  standIn: {"GROQ_API_KEY": "stand-in"},
  firstUrl: "https://api.groq.com/openai/v1/chat/completions",
  structuredOutput: "none (the schema travels in the system prompt)"
});
