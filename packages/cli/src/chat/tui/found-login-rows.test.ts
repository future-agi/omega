import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { setManagedSettingsSystemPathForTests } from "../managed-settings.js";
import { foundLoginRefusal } from "./found-login-rows.js";

afterEach(() => setManagedSettingsSystemPathForTests(undefined));

it("a found sign-in that managed settings refuse is refused, and every other one is not", () => {
  const home = mkdtempSync(path.join(tmpdir(), "omega-found-login-"));
  try {
    const policy = path.join(home, "managed.json");
    writeFileSync(policy, JSON.stringify({ auth: { allowedProviders: ["anthropic"] } }));
    expect(foundLoginRefusal("codex", { HOME: home })).toBeUndefined();
    setManagedSettingsSystemPathForTests(policy);
    expect(foundLoginRefusal("codex", { HOME: home })).toBeDefined();
    expect(foundLoginRefusal("claude-code", { HOME: home })).toBeUndefined();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
