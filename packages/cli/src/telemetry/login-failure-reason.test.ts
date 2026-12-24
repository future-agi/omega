import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  authCommand,
  classifyLoginFailureReason,
  PromptInterruptedError,
} from "../auth-command.js";
import { OAuthError, OAuthLoginCancelledError } from "../connect/oauth-flow.js";
import { OmegaConnectStore } from "../connect/store.js";
import { getTelemetryClient } from "./client.js";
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

  it("keeps the reason when the key is asked for again", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "omega-login-reason-"));
    const env = { HOME: home, OMEGA_HOME: home, OMEGA_TELEMETRY: "0" };
    const capture = vi.spyOn(getTelemetryClient({ env }), "capture").mockReturnValue(undefined);
    const login = async (answers: string[]) => {
      capture.mockClear();
      const exit = await authCommand(["login", "openai"], {
        stdout: { write: () => true },
        env,
        store: new OmegaConnectStore({ dir: home }),
        isTty: true,
        keyAttempts: 3,
        prompt: async () => {
          const answer = answers.shift();
          if (answer === undefined) throw new PromptInterruptedError("SIGINT");
          return answer;
        },
        fetch: (async (_url: unknown, init?: RequestInit) => {
          const key = (init?.headers as Record<string, string>).authorization;
          return new Response("{}", { status: key === "Bearer sk-test-right" ? 200 : 401 });
        }) as typeof fetch,
      });
      expect(capture).toHaveBeenCalledTimes(1);
      const { success, reason } = capture.mock.calls[0]![1] as Record<string, unknown>;
      return { exit, success, reason };
    };
    try {
      const refused = { exit: 1, success: false, reason: "refused_by_vendor" };
      expect(await login(["sk-test-wrong", ""])).toEqual(refused);
      expect(await login(["sk-test-wrong", "sk-test-wrong", "sk-test-wrong"])).toEqual(refused);
      expect(await login(["sk-test-wrong", "sk-test-right"])).toEqual({ exit: 0, success: true });
      expect(await login(["sk-test-wrong"])).toEqual({
        exit: 130,
        success: false,
        reason: "cancelled",
      });
    } finally {
      capture.mockRestore();
      rmSync(home, { recursive: true, force: true });
    }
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
