// Anthropic live smoke. Runs only when ANTHROPIC_API_KEY is set; skipped
// otherwise. The docs runner always skips it, even with the key set, so CI never calls Anthropic.
//
//   ANTHROPIC_API_KEY=<value> node --import tsx --test examples/docs/integrations/models/live/anthropic.live.test.ts
import { defineVendorSmoke } from "./vendor-smoke.ts";

defineVendorSmoke({
  vendor: "Anthropic",
  file: "anthropic",
  model: "anthropic:claude-sonnet-4-6",
  needs: ["ANTHROPIC_API_KEY"],
  standIn: {"ANTHROPIC_API_KEY": "stand-in"},
  firstUrl: "https://api.anthropic.com/v1/messages",
  structuredOutput: "output_config.format"
});
