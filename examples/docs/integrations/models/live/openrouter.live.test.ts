// OpenRouter live smoke. Runs only when OPENROUTER_API_KEY is set; skipped
// otherwise. The docs runner always skips it, even with the key set, so CI never calls OpenRouter.
//
//   OPENROUTER_API_KEY=<value> node --import tsx --test examples/docs/integrations/models/live/openrouter.live.test.ts
import { defineVendorSmoke } from "./vendor-smoke.ts";

defineVendorSmoke({
  vendor: "OpenRouter",
  file: "openrouter",
  model: "openrouter:qwen/qwen3-coder",
  needs: ["OPENROUTER_API_KEY"],
  // Without a cap OpenRouter reserves the model's whole output (65,536 tokens) and answers 402 on a small balance.
  maxOutputTokens: 1024,
  standIn: {"OPENROUTER_API_KEY": "stand-in"},
  firstUrl: "https://openrouter.ai/api/v1/chat/completions",
  structuredOutput: "none (the schema travels in the system prompt)"
});
