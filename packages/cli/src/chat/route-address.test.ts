import { describe, expect, it } from "vitest";
import { remoteChatRouteBlockReason } from "./durable-turn.js";
import { localOnlyRefusesRoute, routeAddress } from "./route-address.js";

const LOCAL = "http://127.0.0.1:8000/v1";
const REMOTE = "https://models.example/v1";

describe("local-only mode and the address a person set for a model route", () => {
  it.each([
    ["openai", "OPENAI_BASE_URL"],
    ["anthropic", "ANTHROPIC_BASE_URL"],
    ["gateway", "OMEGA_MODEL_BASE_URL"],
  ])("lets %s start when %s is an address on this machine", (vendor, name) => {
    const reason = (address: string | undefined) => {
      const env = { OMEGA_LOCAL_ONLY: "1", [name]: address };
      return remoteChatRouteBlockReason({ address: routeAddress(vendor, {}, env), env });
    };
    expect(reason(LOCAL)).toBeUndefined();
    expect(reason(REMOTE)).toContain("Remote chat is disabled");
    expect(reason(undefined)).toContain("Remote chat is disabled");
  });

  it("does not take the address for a sign-in, which goes to the vendor, another vendor or an unknown route", () => {
    const env = { OMEGA_LOCAL_ONLY: "1", OPENAI_BASE_URL: LOCAL };
    expect(routeAddress("openai", { authMode: "oauth" }, env)).toBeUndefined();
    expect(routeAddress("groq", {}, env)).toBeUndefined();
    expect(routeAddress("openai", undefined, env)).toBeUndefined();
  });

  it("takes the address beside a ChatGPT sign-in when the key is set, because then the key is used", () => {
    const env = { OPENAI_BASE_URL: LOCAL, OPENAI_API_KEY: "fake" };
    expect(routeAddress("openai", { authMode: "oauth" }, env)).toBe(LOCAL);
    expect(
      routeAddress("openai", { authMode: "oauth" }, { ...env, OPENAI_API_KEY: " " }),
    ).toBeUndefined();
    expect(routeAddress("openai-chatgpt", { authMode: "oauth" }, env)).toBeUndefined();
    expect(routeAddress("openai-chatgpt", {}, env)).toBeUndefined();
    expect(
      routeAddress("anthropic", { authMode: "oauth" }, { ...env, ANTHROPIC_BASE_URL: LOCAL }),
    ).toBeUndefined();
  });

  it("refuses a route by the address its requests go to, and no route without the setting", () => {
    const env = { OMEGA_LOCAL_ONLY: "1", OPENAI_BASE_URL: LOCAL };
    expect(localOnlyRefusesRoute("openai", {}, env)).toBe(false);
    expect(localOnlyRefusesRoute("openai", { authMode: "oauth" }, env)).toBe(true);
    expect(localOnlyRefusesRoute("anthropic", {}, env)).toBe(true);
    expect(localOnlyRefusesRoute("anthropic", {}, { OMEGA_OFFLINE: "1" })).toBe(false);
  });
});
