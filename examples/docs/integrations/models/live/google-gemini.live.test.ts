// Gemini API live smoke. Runs only when GEMINI_API_KEY is set; skipped
// otherwise. The docs runner always skips it, even with the key set, so CI never calls Gemini API.
//
//   GEMINI_API_KEY=<value> node --import tsx --test examples/docs/integrations/models/live/google-gemini.live.test.ts
import { defineVendorSmoke } from "./vendor-smoke.ts";

defineVendorSmoke({
  vendor: "Gemini API",
  file: "google-gemini",
  model: "google:gemini-3.5-flash",
  needs: ["GEMINI_API_KEY"],
  standIn: {"GEMINI_API_KEY": "stand-in"},
  firstUrl: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
  structuredOutput: "none (the schema travels in the system prompt)"
});
