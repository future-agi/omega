import { describe, expect, it } from "vitest";
import { authWorkerBase } from "./agent-server.js";
import { authWorkerEnvironment } from "./auth/python-auth.js";
import { mintServeToken, SERVE_TOKEN_ENV } from "./token.js";

describe("serve auth worker environment strips Neon gateway and provider credentials", () => {
  it("authWorkerBase drops NEON_*, model-provider API keys and serve credentials while keeping non-secret config", () => {
    const base = authWorkerBase(
      { projectPath: ".", port: 0, token: mintServeToken() },
      {
        PATH: "/usr/bin",
        APP_TENANT_MODE: "multi",
        NEON_AI_GATEWAY_TOKEN: "neon-token-fixture",
        NEON_AI_GATEWAY_BASE_URL: "https://neon.example.invalid",
        OPENAI_API_KEY: "openai-key-fixture",
        ANTHROPIC_API_KEY: "anthropic-key-fixture",
        GEMINI_API_KEY: "gemini-key-fixture",
        FI_API_KEY: "fi-key-fixture",
        [SERVE_TOKEN_ENV]: mintServeToken()
      }
    );

    expect(base.PATH).toBe("/usr/bin");
    expect(base.APP_TENANT_MODE).toBe("multi");
    expect(base.NEON_AI_GATEWAY_TOKEN).toBeUndefined();
    expect(base.NEON_AI_GATEWAY_BASE_URL).toBeUndefined();
    expect(base.OPENAI_API_KEY).toBeUndefined();
    expect(base.ANTHROPIC_API_KEY).toBeUndefined();
    expect(base.GEMINI_API_KEY).toBeUndefined();
    expect(base.FI_API_KEY).toBeUndefined();
    expect(base[SERVE_TOKEN_ENV]).toBeUndefined();
  });

  it("an auth worker built from authWorkerBase cannot pull NEON_AI_GATEWAY_TOKEN or provider keys from the server env", () => {
    const base = authWorkerBase(
      { projectPath: ".", port: 0, token: mintServeToken() },
      {
        PATH: "/usr/bin",
        NEON_AI_GATEWAY_TOKEN: "neon-token-fixture",
        OPENAI_API_KEY: "openai-key-fixture",
        CUSTOM_AUTH_AUDIENCE: "https://api.example.test"
      }
    );
    const workerEnv = authWorkerEnvironment(base, {
      NEON_AI_GATEWAY_TOKEN: "",
      OPENAI_API_KEY: "",
      CUSTOM_AUTH_AUDIENCE: "fallback"
    }, false);
    expect(workerEnv.NEON_AI_GATEWAY_TOKEN).toBe("");
    expect(workerEnv.OPENAI_API_KEY).toBe("");
    expect(workerEnv.CUSTOM_AUTH_AUDIENCE).toBe("https://api.example.test");
  });
});
