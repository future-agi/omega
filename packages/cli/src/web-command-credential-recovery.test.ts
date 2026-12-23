import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loginCommand } from "./auth-command.js";
import { chatProviderVendor } from "./chat/provider-catalog.js";
import { createWebChatServer, type WebChatServerHandle } from "./web-command.js";

// Setup proof only: synthetic credentials, no chat turn and no provider authentication probe.
describe("omega web — credential recovery", () => {
  let home: string;
  let env: NodeJS.ProcessEnv;
  let handle: WebChatServerHandle | undefined;
  const loopbackFetch = globalThis.fetch;
  const providerFetch = vi.fn<typeof fetch>();

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "omega-web-recovery-"));
    env = { OMEGA_HOME: home };
    providerFetch.mockReset().mockRejectedValue(new Error("Provider requests are forbidden during setup"));
    vi.stubGlobal("fetch", providerFetch);
    vi.stubEnv("OMEGA_FI_TRACING", "off");
    vi.stubEnv("OMEGA_MODELS_DEV_REFRESH", "0");
  });

  afterEach(async () => {
    try {
      await handle?.close();
      handle = undefined;
      await rm(home, { recursive: true, force: true });
      expect(providerFetch).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  async function overviewModel(): Promise<string> {
    // Use the real fetch only for the server's loopback overview; all application fetches stay blocked.
    const response = await loopbackFetch(`${handle!.url}/api/overview`, { headers: { cookie: handle!.cookie } });
    expect(response.status).toBe(200);
    const body = await response.json() as { overview: { model: string } };
    return body.overview.model;
  }

  function loginIo() {
    const messages: string[] = [];
    const output = { write: (text: string) => { messages.push(text); return true; } };
    return { env, isTty: false, stdout: output, stderr: output, messages };
  }

  it("native-only Cohere names the missing variable and starts after setting it, not after login", async () => {
    expect(chatProviderVendor("cohere")).toBeUndefined();
    await expect(createWebChatServer({ backend: "cohere", model: "command-a", env }))
      .rejects.toThrow("No cohere credential found. Set COHERE_API_KEY or CO_API_KEY.");

    const io = loginIo();
    expect(await loginCommand(["cohere", "--api-key"], io)).toBe(2);
    expect(io.messages.join("").split("\n")[0]).toBe("Unsupported vendor: the vendor name given (not shown). Nothing was written; your stored credentials are unchanged.");
    expect(io.messages.join("")).toContain("Supported vendors:");
    expect(io.messages.join("")).not.toContain("cohere");

    handle = await createWebChatServer({
      backend: "cohere", model: "command-a", env: { ...env, COHERE_API_KEY: "synthetic-cohere-setup-only" }
    });
    expect(await overviewModel()).toBe("cohere:command-a");
  });

  it("Connect OpenAI names the missing credential and starts after an API-key login", async () => {
    expect(chatProviderVendor("openai")).toBe("openai");
    await expect(createWebChatServer({ backend: "openai", env }))
      .rejects.toThrow(/No openai credential[\s\S]*omega login/);

    const io = loginIo();
    const syntheticKey = "synthetic-openai-setup-only";
    expect(await loginCommand(["openai", "--api-key", "--key", syntheticKey], io)).toBe(0);
    expect(io.messages.join("")).not.toContain(syntheticKey);
    handle = await createWebChatServer({ backend: "openai", env });
    expect(await overviewModel()).toBe("gpt-6.2-sol");
  });
});
