import { describe, expect, it } from "vitest";
import { localServerStartLine } from "./local-server-start-line.js";

/** What fetch throws for a connection that ends like this. */
const failed = (code: string): Error =>
  new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) });
/** An Ollama with these models, or one that does not run. */
const ollama =
  (models: readonly string[] | undefined): typeof fetch =>
  async (input) => {
    if (models === undefined) throw failed("ECONNREFUSED");
    if (String(input).endsWith("/api/tags"))
      return Response.json({ models: models.map((name) => ({ name, capabilities: ["tools"] })) });
    return Response.json({ capabilities: ["completion", "tools"] });
  };
const env = { OLLAMA_HOST: "http://127.0.0.1:11434" };
const line = (models: readonly string[] | undefined, model = "qwen3:8b", vendor = "ollama") =>
  localServerStartLine({ vendor, model, env, fetch: ollama(models) });

describe("the start of a chat on a model server of this computer", () => {
  it("says nothing when the server has the model, and nothing about a company", async () => {
    expect(await line(["qwen3:8b"])).toBeUndefined();
    expect(await line(["llama3.3:latest"], "llama3.3")).toBeUndefined();
    const nobody: typeof fetch = async () => {
      throw new Error("nobody may be asked here");
    };
    for (const vendor of ["openai", "my-service", undefined])
      expect(
        await localServerStartLine({ vendor, model: "x", env, fetch: nobody }),
      ).toBeUndefined();
  });

  it("says that the server does not run, and how to start it", async () => {
    expect(await line(undefined)).toBe(
      "Ollama is not running at http://127.0.0.1:11434. Open the Ollama app or run `ollama serve`, then write your message.",
    );
    expect(await line(undefined, "x", "lmstudio")).toMatch(
      /^LM Studio is not running at http\S+\. Start its server in LM Studio or run `lms server start`, then write your message\.$/u,
    );
  });

  it("says nothing of a server that may only be slow, busy, or not understood", async () => {
    const ask = (fetch: typeof globalThis.fetch, host = env.OLLAMA_HOST) =>
      localServerStartLine({ vendor: "ollama", model: "x", env: { OLLAMA_HOST: host }, fetch });
    const slow: typeof fetch = async (_input, init) =>
      await new Promise((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    expect(await ask(slow)).toBeUndefined();
    expect(await ask(async () => await Promise.reject(failed("ECONNRESET")))).toBeUndefined();
    expect(await ask(globalThis.fetch, "http://me:secret@127.0.0.1:11434")).toBeUndefined();
    expect(await ask(async () => await Promise.reject(failed("ENOTFOUND")))).toContain(
      "is not running",
    );
  });

  it("says that the server has no model, and which command loads one", async () => {
    expect(await line([])).toMatch(
      /^Ollama has no model yet\. `ollama pull qwen3:\S+` loads one \([\d.]+ [GM]B to download.*\)\. Then choose it with \/model\.$/u,
    );
  });

  it("says that the server does not have the model of the settings", async () => {
    expect(await line(["gemma3:4b"])).toBe(
      "Ollama does not have qwen3:8b. Choose one that it has with /model, or run `ollama pull qwen3:8b`.",
    );
  });
});
