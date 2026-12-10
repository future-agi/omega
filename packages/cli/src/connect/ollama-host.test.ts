import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { markTestFetch } from "@omega/core/testing";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { resolveChatBackend } from "../chat/backend-resolution.js";
import { expandBackendModelArgument } from "../chat-command/launch-args.js";
import { OmegaConnectStore } from "./store.js";
import { RedactedSecret } from "./redacted-secret.js";
import { OLLAMA_LOCAL_BASE_URL, ollamaHostBaseUrl } from "./ollama-host.js";
import { VENDOR_PROFILES } from "./backend.js";

/**
 * `omega chat --help` presents `--backend ollama --model <m>`, `--model ollama:<m>` and `--model ollama/<m>` as one
 * choice. The slash form went through the model registry, which ignored OLLAMA_HOST: with OLLAMA_HOST at another
 * server, it called localhost:11434 and was answered by a different Ollama. Each spelling must call the same URL
 * with the same key.
 */
const home = mkdtempSync(path.join(tmpdir(), "omega-ollama-host-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());

const REPLY = { id: "x", choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };

/** Resolve one spelling as `omega chat` does, run one turn against a stub, and return what the stub saw. */
async function called(args: readonly string[], env: Record<string, string>): Promise<{ url: string; auth: string | null; model: unknown }> {
  const seen: Array<{ url: string; auth: string | null; model: unknown }> = [];
  // Marked as a test's stand-in: a provider built with no `fetch` calls no other replaced global fetch.
  vi.stubGlobal("fetch", markTestFetch((async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    seen.push({ url: String(input), auth: headers.get("authorization"), model: JSON.parse(String(init?.body ?? "{}")).model });
    return new Response(JSON.stringify(REPLY), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch));
  const resolved = await resolveChatBackend({ env: { HOME: home, OMEGA_HOME: home, ...env } as NodeJS.ProcessEnv }, expandBackendModelArgument(args));
  if (!resolved.ok) throw new Error(resolved.message);
  await resolved.provider.generate({ messages: [{ role: "user", content: "hi" }] } as never);
  expect(seen, JSON.stringify(args)).toHaveLength(1);
  return seen[0]!;
}

const SPELLINGS = [
  ["--backend", "ollama", "--model", "stubmodel"],
  ["--model", "ollama:stubmodel"],
  ["--model", "ollama/stubmodel"]
] as const;

describe("every spelling of an Ollama model reaches the same server", () => {
  it("reads OLLAMA_HOST the way Ollama does, and keeps the local address when it is unset or blank", () => {
    expect(OLLAMA_LOCAL_BASE_URL).toBe(VENDOR_PROFILES.ollama.baseUrl);
    expect(ollamaHostBaseUrl({})).toBeUndefined();
    expect(ollamaHostBaseUrl({ OLLAMA_HOST: "  " })).toBeUndefined();
    expect(ollamaHostBaseUrl({ OLLAMA_HOST: "gpu-box:8080" })).toBe("http://gpu-box:8080/v1");
    expect(ollamaHostBaseUrl({ OLLAMA_HOST: "https://ollama.example/" })).toBe("https://ollama.example/v1");
    expect(ollamaHostBaseUrl({ OLLAMA_HOST: "http://gpu-box:8080/v1" })).toBe("http://gpu-box:8080/v1");
  });

  it("with OLLAMA_HOST set, --backend ollama, ollama:<m> and ollama/<m> call it, with the model id alone", async () => {
    for (const args of SPELLINGS) {
      const seen = await called(args, { OLLAMA_HOST: "127.0.0.1:18931" });
      expect(seen.url, args.join(" ")).toBe("http://127.0.0.1:18931/v1/chat/completions");
      expect(seen.model, args.join(" ")).toBe("stubmodel");
    }
  });

  it("with OLLAMA_HOST unset, all three call localhost:11434", async () => {
    for (const args of SPELLINGS) {
      expect((await called(args, {})).url, args.join(" ")).toBe("http://localhost:11434/v1/chat/completions");
    }
  });

  it("a key stored with `omega login ollama --api-key` is sent by all three", async () => {
    await new OmegaConnectStore({ dir: home }).setCredential({
      vendor: "ollama",
      authMode: "apiKey",
      secret: new RedactedSecret("stub-key-123", "ollama-apiKey"),
      source: "manual"
    });
    for (const args of SPELLINGS) {
      expect((await called(args, { OLLAMA_HOST: "127.0.0.1:18931" })).auth, args.join(" ")).toBe("Bearer stub-key-123");
    }
  });
});
