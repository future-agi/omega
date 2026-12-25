/**
 * Line mode says when a key from the environment is used instead of the saved account: once on stderr when the chat
 * starts, and in `/status` for the route the chat is on now. The context window is the same however the chat starts.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { chatCommand } from "./chat-command.js";
import { resetModelRegistryCache } from "./connect/model-registry-overlay.js";

const OPENAI_NOTE =
  "using OPENAI_API_KEY from the environment; your saved default account is not used";
const ANTHROPIC_NOTE =
  "using ANTHROPIC_API_KEY from the environment; your saved default account is not used";
let home: string;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-line-credential-"));
  vi.stubEnv("OMEGA_HOME", home);
  // Every model answers "stub-ok"; nothing leaves the process.
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    return url.includes("/messages")
      ? new Response(
          [
            { type: "message_start", message: { id: "m", role: "assistant", content: [] } },
            { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
            {
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text: "stub-ok" },
            },
            { type: "content_block_stop", index: 0 },
            {
              type: "message_delta",
              delta: { stop_reason: "end_turn" },
              usage: { output_tokens: 2 },
            },
            { type: "message_stop" },
          ]
            .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
            .join(""),
          { headers: { "content-type": "text/event-stream" } },
        )
      : Response.json({
          id: "c",
          object: "chat.completion",
          choices: [
            { index: 0, message: { role: "assistant", content: "stub-ok" }, finish_reason: "stop" },
          ],
          usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
        });
  });
});

afterEach(() => {
  resetModelRegistryCache();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function save(...vendors: readonly string[]): void {
  const credentials = Object.fromEntries(
    vendors.map((vendor) => [vendor, { secret: `saved-${vendor}-key`, source: "manual" }]),
  );
  writeFileSync(path.join(home, "connect.json"), JSON.stringify({ credentials }), { mode: 0o600 });
}

/** Runs the lines in one chat. A function between them changes the environment the chat sees. */
async function chat(
  args: readonly string[],
  keys: Record<string, string>,
  lines: readonly (string | ((env: NodeJS.ProcessEnv) => void))[],
): Promise<{ readonly out: string; readonly err: string }> {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, OMEGA_HOME: home, ...keys };
  const [out, err]: [string[], string[]] = [[], []];
  const code = await chatCommand([...args, "--no-tui", "--trust-directory", "trusted"], {
    isTty: false,
    workspace: home,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    env,
    sleep: async () => {},
    stdout: { write: (chunk: string) => (out.push(String(chunk)), true) } as never,
    stderr: { write: (chunk: string) => (err.push(String(chunk)), true) } as never,
    stdin: (async function* () {
      for (const line of [...lines, "/exit"]) {
        if (typeof line === "string") yield `${line}\n`;
        else line(env);
      }
    })() as never,
  });
  expect(code, out.join("")).toBe(0);
  return { out: out.join(""), err: err.join("") };
}

const count = (text: string, part: string): number => text.split(part).length - 1;

describe("line mode names a key that replaces the saved account", () => {
  for (const args of [
    ["--backend", "openai"],
    ["--model", "openai/gpt-4o"],
    ["--model", "auto"],
  ]) {
    it(`${args.join(" ")}: once at the start and in /status`, async () => {
      save("openai");
      const { out, err } = await chat(args, { OPENAI_API_KEY: "environment-key" }, ["/status"]);
      expect(count(err, OPENAI_NOTE)).toBe(1);
      expect(count(out, `auth source: ${OPENAI_NOTE}`)).toBe(1);
      expect(out + err).not.toMatch(/environment-key|saved-openai-key/u);
    }, 60_000);
  }

  it("says nothing to a person with one key", async () => {
    const only = await chat(["--backend", "openai"], { OPENAI_API_KEY: "environment-key" }, [
      "/status",
    ]);
    expect(only.out + only.err).not.toMatch(/auth source|saved default/u);
    save("openai");
    const saved = await chat(["--backend", "openai"], {}, ["/status"]);
    expect(saved.out + saved.err).not.toMatch(/auth source|saved default/u);
  }, 60_000);

  it("follows /model to the credential the new route uses", async () => {
    save("openai");
    const { out, err } = await chat(["--backend", "openai"], {}, [
      "/status",
      (env) => {
        env.OPENAI_API_KEY = "environment-key";
      },
      "/status",
      "/model gpt-4.1-mini",
      "/status",
    ]);
    expect(err).not.toContain(OPENAI_NOTE);
    // The key arrived before the second /status, but the chat only uses it from the switch on.
    expect(count(out, `auth source: ${OPENAI_NOTE}`)).toBe(1);
    expect(out.indexOf("auth source:")).toBeGreaterThan(out.indexOf("gpt-4.1-mini"));
  }, 60_000);

  it("follows --model auto to another vendor", async () => {
    save("openai");
    const { out, err } = await chat(["--model", "auto"], {}, [
      "/status",
      (env) => {
        save("openai", "anthropic");
        env.ANTHROPIC_API_KEY = "environment-key";
      },
      "hi",
      "/status",
    ]);
    expect(err).not.toMatch(/saved default/u);
    expect(out).toMatch(/auto model: \S+ \(anthropic\)/u);
    expect(count(out, `auth source: ${ANTHROPIC_NOTE}`)).toBe(1);
    expect(out.indexOf("auth source:")).toBeGreaterThan(out.indexOf("stub-ok"));
  }, 60_000);
});

describe("the context window does not depend on how the chat starts", () => {
  for (const args of [
    ["--backend", "openai", "--model", "gpt-4o"],
    ["--model", "openai/gpt-4o"],
  ]) {
    it(`${args.join(" ")}: /model and /context name the window from models.json`, async () => {
      writeFileSync(
        path.join(home, "models.json"),
        JSON.stringify({
          version: 1,
          models: [{ id: "gpt-4o", provider: "openai", contextWindow: 50_000 }],
        }),
      );
      resetModelRegistryCache();
      const { out } = await chat(args, { OPENAI_API_KEY: "environment-key" }, [
        "/model",
        "/context",
      ]);
      expect(out).toMatch(/context {2}: 50000 tokens \(models\.json\)/u);
      expect(out).toMatch(/context window {2}: 50000 tokens \(models\.json\)/u);
    }, 60_000);
  }

  for (const args of [
    ["--backend", "team-vllm"],
    ["--model", "team-vllm/qwen-x"],
  ]) {
    it(`${args.join(" ")}, a provider of your own: every command names the window from models.json`, async () => {
      const provider = {
        id: "team-vllm",
        kind: "openai-compatible",
        baseUrl: "http://127.0.0.1:9/v1",
        apiKeyEnv: "TEAM_KEY",
        defaultModel: "qwen-x",
      };
      writeFileSync(path.join(home, "providers.json"), JSON.stringify({ providers: [provider] }));
      writeFileSync(
        path.join(home, "models.json"),
        JSON.stringify({
          version: 1,
          models: [{ id: "qwen-x", provider: "team-vllm", contextWindow: 33_000 }],
        }),
      );
      resetModelRegistryCache();
      const { out } = await chat(args, { TEAM_KEY: "stand-in" }, [
        "/model",
        "/model --json",
        "/context",
        "/config",
      ]);
      expect(out).toMatch(/context {2}: 33000 tokens \(models\.json\)/u);
      expect(out).toContain('"contextWindow":33000,"contextWindowSource":"overlay"');
      expect(out).toMatch(/context window {2}: 33000 tokens \(models\.json\)/u);
      expect(out).toMatch(/context window {5}: 33k tokens \(models\.json\)/u);
      expect(out).not.toMatch(/128k|128000/u);
    }, 60_000);
  }
});
