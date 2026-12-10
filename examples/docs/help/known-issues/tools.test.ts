// Known issues, "Tools and MCP": each test asserts what the code does today. Its name says what a user
// should expect instead, then what happens today.
import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveSearchProvider } from "@omega/core";

test("the Google search fallback note names the missing variable (fixed: it used to always name GOOGLE_SEARCH_API_KEY)", () => {
  const missingCx = resolveSearchProvider({ env: { OMEGA_SEARCH_PROVIDER: "google", GOOGLE_SEARCH_API_KEY: "key" } });
  assert.equal(missingCx.providerId, "duckduckgo");
  assert.equal(
    missingCx.note,
    "web_search: using duckduckgo (keyless) — set GOOGLE_SEARCH_CX for Google Programmable Search."
  );
});
