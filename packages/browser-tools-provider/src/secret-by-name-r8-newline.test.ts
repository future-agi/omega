import { describe, expect, it } from "vitest";

import { configureSecrets, OMEGA_BROWSER_SECRET_NOT_AVAILABLE_ERROR, resolveSecretValue } from "./secret-by-name.js";

/** Made-up values: no real credential. */
function ownerAnswering(value: string): object {
  const owner = {};
  configureSecrets(owner, { secretResolver: () => value });
  return owner;
}

describe("browser secrets: a value that spans lines is refused", () => {
  it("refuses a resolver value that holds a line feed, and types nothing", async () => {
    await expect(resolveSecretValue(ownerAnswering("made-up-first-line\nmade-up-second-line"), "site_key", "https://fixture.test"))
      .rejects.toThrow(OMEGA_BROWSER_SECRET_NOT_AVAILABLE_ERROR);
  });

  it("refuses a resolver value that holds a carriage return", async () => {
    await expect(resolveSecretValue(ownerAnswering("made-up-first-line\rmade-up-second-line"), "site_key", "https://fixture.test"))
      .rejects.toThrow(OMEGA_BROWSER_SECRET_NOT_AVAILABLE_ERROR);
  });

  it("refuses a _totp seed that holds a line break", async () => {
    await expect(resolveSecretValue(ownerAnswering("JBSWY3DPEHPK3PXP\n"), "site_totp", "https://fixture.test"))
      .rejects.toThrow(OMEGA_BROWSER_SECRET_NOT_AVAILABLE_ERROR);
  });

  it("still resolves a one-line value", async () => {
    await expect(resolveSecretValue(ownerAnswering("made-up-one-line-value"), "site_key", "https://fixture.test"))
      .resolves.toBe("made-up-one-line-value");
  });
});
