import { describe, expect, it } from "vitest";
import {
  DEPRECATED_MANAGED_TUI_ACCOUNT_BEARER_ENV,
  MANAGED_TUI_AUTH_CONFIGURATION_REQUIRED_MESSAGE,
  MANAGED_TUI_BEARER_ENV,
  readManagedTuiBearer
} from "./managed-admission.js";

describe("managed TUI bearer configuration", () => {
  it("reads and trims the explicit managed bearer", () => {
    expect(readManagedTuiBearer({ [MANAGED_TUI_BEARER_ENV]: "  managed-secret  " })).toBe("managed-secret");
  });

  it("supports the deprecated account bearer as a fallback", () => {
    expect(
      readManagedTuiBearer({ [DEPRECATED_MANAGED_TUI_ACCOUNT_BEARER_ENV]: "legacy-secret" })
    ).toBe("legacy-secret");
    expect(
      readManagedTuiBearer({
        [MANAGED_TUI_BEARER_ENV]: "primary-secret",
        [DEPRECATED_MANAGED_TUI_ACCOUNT_BEARER_ENV]: "legacy-secret"
      })
    ).toBe("primary-secret");
  });

  it("does not accept broad daemon or provider credentials", () => {
    const env = {
      OMEGA_DAEMON_API_KEY: "operator-secret",
      OMEGA_MANAGED_API_KEY: "managed-static-secret",
      OMEGA_API_KEY: "broad-secret",
      OMEGA_SERVER_API_KEY: "server-secret"
    } as NodeJS.ProcessEnv;

    expect(readManagedTuiBearer(env)).toBeUndefined();
    expect(readManagedTuiBearer({ [MANAGED_TUI_BEARER_ENV]: "   " })).toBeUndefined();
  });

  it("uses a generic auth and configuration failure message", () => {
    expect(MANAGED_TUI_AUTH_CONFIGURATION_REQUIRED_MESSAGE).toBe(
      "managed authentication or endpoint configuration is unavailable"
    );
  });
});
