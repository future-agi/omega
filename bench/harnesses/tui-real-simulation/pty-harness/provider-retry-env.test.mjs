import assert from "node:assert/strict";
import test from "node:test";
import { harnessProviderRetryEnv } from "./provider-retry-env.mjs";

test("Codex harness runs keep one visible retry budget instead of multiplying it", () => {
  assert.deepEqual(harnessProviderRetryEnv("codex", { OMEGA_CODEX_FETCH_RETRIES: "20" }), {
    OMEGA_CODEX_FETCH_RETRIES: "0",
  });
  assert.deepEqual(harnessProviderRetryEnv("codex", { TUI_SIM_CODEX_FETCH_RETRIES: "3" }), {
    OMEGA_CODEX_FETCH_RETRIES: "3",
  });
  assert.deepEqual(harnessProviderRetryEnv("openai", { TUI_SIM_CODEX_FETCH_RETRIES: "3" }), {});
});
