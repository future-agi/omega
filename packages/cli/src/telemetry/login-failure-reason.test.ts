import { describe, expect, it } from "vitest";
import { classifyLoginFailureReason } from "../auth-command.js";
import { OAuthError, OAuthLoginCancelledError } from "../connect/oauth-flow.js";
import { LOGIN_FAILURE_REASONS, sanitizeTelemetryProperties } from "./schema.js";

describe("tui_login_completed closed-enum reason telemetry", () => {
  it("accepts every closed-enum reason and drops any free-form or unknown string", () => {
    for (const reason of LOGIN_FAILURE_REASONS) {
      const clean = sanitizeTelemetryProperties("tui_login_completed", {
        provider: "openai",
        auth_method: "oauth-browser",
        success: false,
        surface: "cli",
        reason,
      });
      expect(clean.reason).toBe(reason);
    }

    const freeText = sanitizeTelemetryProperties("tui_login_completed", {
      provider: "openai",
      auth_method: "oauth-browser",
      success: false,
      surface: "cli",
      reason: "raw error text with /Users/alice/secret",
    });
    expect(freeText.reason).toBeUndefined();
  });

  it("maps every sign-in error class to the closed enum", () => {
    expect(classifyLoginFailureReason(new OAuthLoginCancelledError())).toBe("cancelled");
    expect(
      classifyLoginFailureReason(
        Object.assign(new OAuthError("port 1455 already in use"), { code: "port_in_use" }),
      ),
    ).toBe("port_in_use");
    expect(
      classifyLoginFailureReason(
        Object.assign(new OAuthError("opener failed", 408), { code: "browser_not_opened" }),
      ),
    ).toBe("browser_not_opened");
    expect(classifyLoginFailureReason(new OAuthError("timed out waiting for callback", 408))).toBe(
      "code_expired",
    );
    expect(
      classifyLoginFailureReason(new OAuthError("authorization failed: access_denied", 403)),
    ).toBe("refused_by_vendor");
    expect(classifyLoginFailureReason(new TypeError("fetch failed"))).toBe("network");
    expect(
      classifyLoginFailureReason(Object.assign(new Error("permission denied"), { code: "EACCES" })),
    ).toBe("store_not_writable");
  });

  it("does not take a missing status from Object.prototype", () => {
    const error = new OAuthError("something else happened");
    Reflect.deleteProperty(error, "status");
    Object.defineProperty(Object.prototype, "status", { value: 403, configurable: true });
    try {
      expect(classifyLoginFailureReason(error)).toBeUndefined();
    } finally {
      Reflect.deleteProperty(Object.prototype, "status");
    }
  });
});
