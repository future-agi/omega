// A model that models.dev marks as deprecated is used when the person names it: only its provider ends it.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { chatCommand } from "../chat-command.js";
import { useOwnOmegaHome } from "./own-omega-home.test-helper.js";

useOwnOmegaHome();

let top = "";
beforeEach(() => (top = mkdtempSync(path.join(tmpdir(), "omega-deprecated-named-"))));
afterEach(() => rmSync(top, { recursive: true, force: true }));

it("omega chat --model openai/<a deprecated model> asks OpenAI for it", async () => {
  const api = {
    openai: { id: "openai", models: { "gpt-4.1": { id: "gpt-4.1", status: "deprecated" } } },
  };
  writeFileSync(path.join(top, "models-dev.json"), JSON.stringify({ fetchedAt: Date.now(), api }));
  const asked: string[] = [];
  const fetch = (async (_url: unknown, init?: { body?: unknown }) => {
    asked.push((JSON.parse(String(init?.body ?? "{}")) as { model?: string }).model ?? "");
    return new Response(JSON.stringify({ error: { message: "stop here", type: "test" } }), {
      status: 400,
    });
  }) as typeof globalThis.fetch;
  let said = "";
  const write = (text: string): boolean => ((said += text), true);
  await chatCommand(
    ["-p", "hi", "--model", "openai/gpt-4.1", "--max-retries", "0", "--workspace", top],
    {
      env: { HOME: top, OMEGA_HOME: top, OPENAI_API_KEY: ["sk", "test", "1"].join("-") },
      fetch,
      stdout: { write },
      stderr: { write },
    },
  );
  expect(said).not.toContain("deprecated in the catalog");
  expect(asked).toContain("gpt-4.1");
}, 60_000);
