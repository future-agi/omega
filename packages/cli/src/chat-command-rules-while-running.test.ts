import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chatCommand } from "./chat-command.js";
import { setManagedSettingsSystemPathForTests } from "./chat/managed-settings.js";

/** Company rules that are written while a chat in lines runs. No request leaves the test. */
describe("a rule that changes while the chat runs", () => {
  const dirs: string[] = [];
  afterEach(() => {
    setManagedSettingsSystemPathForTests(undefined);
    vi.unstubAllGlobals();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  /** A chat on Groq that reads `steps`: a line for the chat, or the settings the company writes before the next line. */
  async function chat(steps: readonly (string | object)[], args: readonly string[] = []) {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-line-rules-"));
    dirs.push(dir);
    const file = path.join(dir, "managed-settings.json");
    setManagedSettingsSystemPathForTests(file);
    const sent: string[] = [];
    vi.stubGlobal("fetch", (async (input: RequestInfo | URL, init?: RequestInit) => {
      const { hostname } = new URL(String(input instanceof Request ? input.url : input));
      if (typeof init?.body !== "string") throw new Error(`blocked in this test: ${hostname}`);
      sent.push(`${hostname} ${(JSON.parse(init.body) as { readonly model?: string }).model}`);
      return Response.json({ error: { message: "stub" } }, { status: 400 });
    }) as typeof fetch);
    const out: string[] = [];
    await chatCommand(
      [
        "--no-tui",
        "--backend",
        "groq",
        "--model",
        "llama-3.3-70b-versatile",
        "--max-retries",
        "0",
        "--trust-directory",
        "trusted",
        ...args,
      ],
      {
        isTty: false,
        workspace: dir,
        memory: new InMemoryMemoryStore(),
        sessionStore: new InMemoryDurableRunStore(),
        env: {
          PATH: process.env.PATH ?? "",
          HOME: dir,
          OMEGA_HOME: path.join(dir, ".omega"),
          GROQ_API_KEY: "test-groq",
          OMEGA_MODELS_DEV_REFRESH: "0",
        },
        sleep: async () => {},
        stdout: { write: (chunk: string) => (out.push(String(chunk)), true) } as never,
        stderr: { write: (chunk: string) => (out.push(String(chunk)), true) } as never,
        stdin: (async function* () {
          for (const step of steps) {
            if (typeof step === "string") yield `${step}\n`;
            else writeFileSync(file, JSON.stringify(step));
          }
        })() as never,
      },
    );
    return { sent: [...new Set(sent)], out: out.join("") };
  }
  const LLAMA = "api.groq.com llama-3.3-70b-versatile";
  const WORDS =
    'Blocked by managed settings: Model "llama-3.3-70b-versatile" is blocked by managed policy (models.denylist). Nothing was sent.';

  it("fails the next message with the rule, and sends nothing", async () => {
    const denied = { models: { denylist: ["llama-3.3-*"] } };
    const { sent, out } = await chat([denied, { models: {} }, "one", "/exit"]);
    expect(sent, out).toEqual([LLAMA]);
    const stopped = await chat(["/help", denied, "one", "two", "/exit"]);
    expect(stopped.sent, stopped.out).toEqual([]);
    expect(stopped.out.replace(/\s+/gu, " ")).toContain(WORDS);
    const json = await chat(["/help", denied, "one", "/exit"], ["--json"]);
    expect(json.sent, json.out).toEqual([]);
    expect(json.out).toContain("Nothing was sent.");
  }, 90_000);

  it("goes on with a permitted model that /model names, and asks about that one too", async () => {
    const { sent, out } = await chat([
      "one",
      { models: { denylist: ["llama-3.3-*"] } },
      "two",
      "/model openai/gpt-oss-120b",
      "three",
      { auth: { allowedProviders: ["mistral"] } },
      "four",
      "/exit",
    ]);
    expect(sent, out).toEqual([LLAMA, "api.groq.com openai/gpt-oss-120b"]);
    expect(out.replace(/\s+/gu, " ")).toContain(WORDS);
    expect(out).toContain('Provider "groq" is not permitted');
  }, 90_000);
});
