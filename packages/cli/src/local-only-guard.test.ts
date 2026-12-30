import { describe, expect, it } from "vitest";
import { localOnlyRemoteRefusal } from "./local-only-guard.js";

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
});
