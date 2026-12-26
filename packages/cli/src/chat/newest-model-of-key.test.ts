import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { VENDOR_PROFILES } from "../connect/vendor-metadata.js";
import { beginWithNewest } from "./newest-model-of-key.js";
import { startModel } from "./start-default-model.js";

const scratch = mkdtempSync(path.join(tmpdir(), "omega-newest-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function computer(more: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const home = mkdtempSync(path.join(scratch, "home-"));
  mkdirSync(path.join(home, ".omega"));
  return { HOME: home, OMEGA_HOME: path.join(home, ".omega"), ...more };
}

const lists =
  (...ids: readonly string[]): typeof fetch =>
  async () =>
    Response.json({ object: "list", data: ids.map((id) => ({ id })) });

describe("the model a new key begins with", () => {
  for (const [where, more] of [
    ["at OpenAI", {}],
    ["at another address", { OPENAI_BASE_URL: "http://127.0.0.1:9/v1" }],
  ] as const) {
    it(`is the newest of the key's own list, and every later start takes it too (${where})`, async () => {
      const env = computer(more);
      const fetch = lists("gpt-4o", "gpt-9-made-up", "whisper-1");
      expect(await beginWithNewest({ vendor: "openai", key: "made-up", env, fetch })).toBe(
        "gpt-9-made-up",
      );
      expect(startModel("openai", "apiKey", env)).toBe("gpt-9-made-up");
    });
  }

  it("is Omega's own default when the list does not come", async () => {
    const env = computer();
    const before = startModel("openai", "apiKey", env);
    const never: typeof fetch = async () => await new Promise<Response>(() => undefined);
    expect(
      await beginWithNewest({ vendor: "openai", key: "made-up", env, fetch: never }),
    ).toBeUndefined();
    const refuses: typeof fetch = async () => new Response("{}", { status: 401 });
    expect(
      await beginWithNewest({ vendor: "openai", key: "made-up", env, fetch: refuses }),
    ).toBeUndefined();
    expect(startModel("openai", "apiKey", env)).toBe(before);
    expect(before).toBe(VENDOR_PROFILES.openai.defaultModel);
  });

  it("asks nobody when a variable names the model, and not for a company that passes on the models of others", async () => {
    const asked: typeof fetch = async () => {
      throw new Error("nobody may be asked here");
    };
    const env = computer({ OMEGA_OPENAI_MODEL: "gpt-5.5" });
    expect(
      await beginWithNewest({ vendor: "openai", key: "made-up", env, fetch: asked }),
    ).toBeUndefined();
    expect(startModel("openai", "apiKey", env)).toBe("gpt-5.5");
    expect(
      await beginWithNewest({
        vendor: "openrouter",
        key: "made-up",
        env: computer(),
        fetch: asked,
      }),
    ).toBeUndefined();
  });
});
