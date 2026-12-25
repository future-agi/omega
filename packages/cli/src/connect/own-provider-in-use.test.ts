import { afterEach, describe, expect, it, vi } from "vitest";
import {
  chatProviderBackendId,
  chatProviderCatalogEntryForBackend,
  chatProviderInUse,
} from "../chat/provider-catalog-data.js";
import { setOwnProviderInUse, withOwnProviderInUse } from "./own-provider-in-use.js";
import { vendorForBackend } from "./vendor-metadata.js";

afterEach(() => {
  setOwnProviderInUse(undefined);
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("a provider of the person's own that has another name of one of Omega's backends", () => {
  it("is the one its name means while the chat runs on it, and only then", () => {
    expect(vendorForBackend("claude")).toBe("anthropic");
    chatProviderInUse("claude");
    expect(vendorForBackend(" Claude ")).toBeUndefined();
    expect(chatProviderCatalogEntryForBackend("claude")).toBeUndefined();
    expect(chatProviderBackendId("claude")).toBe("claude");
    expect(vendorForBackend("anthropic")).toBe("anthropic");
    expect(vendorForBackend("codex")).toBe("openai");
    chatProviderInUse("openai");
    expect(vendorForBackend("claude")).toBe("anthropic");
  });

  it("is named to the chat that /cd or /restart starts, when that one is started on it", () => {
    const named = (...args: string[]) => withOwnProviderInUse(args, { A: "1" });
    expect(named("--backend", "claude")).toEqual({ A: "1" });
    chatProviderInUse("claude");
    const own = { A: "1", OMEGA_CHAT_OWN_PROVIDER: "claude" };
    expect(named("--backend", "claude", "--model", "m1")).toEqual(own);
    expect(named("--backend=claude")).toEqual(own);
    expect(named("--backend", "anthropic")).toEqual({ A: "1" });
    expect(named("--model", "m1")).toEqual({ A: "1" });
  });

  it("is read once at the start, and nothing the chat runs inherits it", async () => {
    vi.stubEnv("OMEGA_CHAT_OWN_PROVIDER", "claude");
    vi.resetModules();
    const { vendorForBackend: afterRestart } = await import("./vendor-metadata.js");
    expect(afterRestart("claude")).toBeUndefined();
    expect(process.env.OMEGA_CHAT_OWN_PROVIDER).toBeUndefined();
  });
});
