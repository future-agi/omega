import { describe, expect, it } from "vitest";
import { resolveBackendProvider } from "./backend-provider.js";
import { OMEGA_LOCAL_ONLY_REFUSAL, localOnlyRemoteRefusal } from "./local-only-guard.js";

describe("local-only remote guard", () => {
  it("blocks remote providers and allows local providers or loopback endpoints", () => {
    expect(
      localOnlyRemoteRefusal({ env: { OMEGA_LOCAL_ONLY: "1" }, provider: "openai" }),
    ).toContain("OMEGA_LOCAL_ONLY=1");
    expect(
      localOnlyRemoteRefusal({ env: { OMEGA_LOCAL_ONLY: "1" }, provider: "echo" }),
    ).toBeUndefined();
    expect(
      localOnlyRemoteRefusal({ env: { OMEGA_LOCAL_ONLY: "1" }, provider: "ollama" }),
    ).toBeUndefined();
    expect(
      localOnlyRemoteRefusal({
        env: { OMEGA_LOCAL_ONLY: "1", OLLAMA_HOST: "https://remote.example" },
        provider: "ollama",
      }),
    ).toContain("OMEGA_LOCAL_ONLY=1");
    expect(
      localOnlyRemoteRefusal({
        env: { OMEGA_LOCAL_ONLY: "1" },
        baseUrl: "http://127.0.0.1:8080/v1",
      }),
    ).toBeUndefined();
    expect(localOnlyRemoteRefusal({ env: {}, provider: "openai" })).toBeUndefined();
  });

  // `omega workflow run` takes --base-url for --provider, and hands every argument to the --backend resolver, which sends
  // to the vendor's own address whatever --base-url says.
  it("refuses a remote --backend even when a loopback --base-url stands beside it", async () => {
    const env = { OMEGA_LOCAL_ONLY: "1", OPENAI_API_KEY: "sk-test" };
    const args = [
      "--backend",
      "openai",
      "--model",
      "gpt-5.5",
      "--base-url",
      "http://127.0.0.1:9/v1",
    ];
    expect(await resolveBackendProvider(args, env)).toEqual({
      ok: false,
      message: OMEGA_LOCAL_ONLY_REFUSAL,
    });
  });
});
