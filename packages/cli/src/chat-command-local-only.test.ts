/** OMEGA_LOCAL_ONLY in the line chat: nothing goes to a provider elsewhere, and a server of one's own still answers. */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryDurableRunStore, InMemoryMemoryStore } from "@omega/core";
import { chatCommand } from "./chat-command.js";
import { RedactedSecret } from "./connect/redacted-secret.js";
import { OmegaConnectStore } from "./connect/store.js";

let home: string;
let server: Server;
let own: string;
/** The models one's own server was asked for, and the hosts elsewhere that something was sent to. */
let asked: string[];
let elsewhere: string[];

beforeEach(async () => {
  home = mkdtempSync(path.join(tmpdir(), "omega-line-local-only-"));
  mkdirSync(path.join(home, "work"));
  asked = [];
  elsewhere = [];
  const item = {
    type: "message",
    id: "m1",
    status: "completed",
    role: "assistant",
    content: [{ type: "output_text", text: "from this machine", annotations: [] }],
  };
  const events = [
    {
      type: "response.output_text.delta",
      item_id: "m1",
      output_index: 0,
      delta: "from this machine",
    },
    {
      type: "response.completed",
      response: { id: "r1", object: "response", status: "completed", output: [item] },
    },
  ];
  server = createServer((request, response) => {
    let text = "";
    request.on("data", (piece: Buffer) => (text += piece.toString()));
    request.on("end", () => {
      if (request.method === "POST")
        asked.push(String((JSON.parse(text) as { model?: string }).model));
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
      );
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  own = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const real = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    if (["127.0.0.1", "localhost"].includes(url.hostname)) return await real(input, init);
    if ((init?.method ?? "GET") === "POST") elsewhere.push(url.host);
    return new Response(JSON.stringify({ error: { message: "nobody is here" } }), { status: 400 });
  });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  rmSync(home, { recursive: true, force: true });
});

const envOf = (more: Record<string, string>): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH ?? "/usr/bin:/bin",
  HOME: home,
  OMEGA_HOME: path.join(home, ".omega"),
  OMEGA_TELEMETRY: "0",
  OMEGA_NO_UPDATE_CHECK: "1",
  OMEGA_LOCAL_ONLY: "1",
  ...more,
});

async function chat(
  args: readonly string[],
  more: Record<string, string>,
  lines: readonly string[] = ["hello", "/exit"],
) {
  let said = "";
  const write = (text: string): boolean => ((said += text), true);
  const code = await chatCommand([...args, "--max-retries", "0"], {
    stdout: { write } as never,
    stderr: { write } as never,
    isTty: false,
    color: false,
    env: envOf(more),
    workspace: path.join(home, "work"),
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    sleep: async () => {},
    stdin: (async function* () {
      for (const line of lines) yield `${line}\n`;
    })() as never,
  });
  return { code, said };
}

const KEY = { OPENAI_API_KEY: "not-a-real-key" };
const LOCKED = "OMEGA_LOCAL_ONLY=1";

describe("the line chat in local-only mode", () => {
  it("does not start on a provider elsewhere, and sends nothing", async () => {
    const { code, said } = await chat(["--backend", "openai", "--model", "gpt-5.2"], KEY);
    expect(said).toContain(LOCKED);
    expect(code).toBe(2);
    expect(elsewhere).toEqual([]);
  }, 60_000);

  it("sends the same message there when the setting is off", async () => {
    await chat(["--backend", "openai", "--model", "gpt-5.2"], { ...KEY, OMEGA_LOCAL_ONLY: "0" });
    expect(elsewhere).toContain("api.openai.com");
  }, 60_000);

  it("says so as one JSON record under --json", async () => {
    const { code, said } = await chat(["--json", "--backend", "openai", "--model", "gpt-5.2"], KEY);
    const record = said.split("\n").find((line) => line.startsWith("{") && line.includes(LOCKED));
    expect(JSON.parse(record ?? "{}")).toMatchObject({ ok: false });
    expect(code).toBe(2);
    expect(elsewhere).toEqual([]);
  }, 60_000);

  it("works with a key at a server of one's own", async () => {
    const { code, said } = await chat(["--backend", "openai", "--model", "gpt-5.2"], {
      ...KEY,
      OPENAI_BASE_URL: own,
    });
    expect(said).toContain("from this machine");
    expect(code).toBe(0);
    expect(asked).toContain("gpt-5.2");
    expect(elsewhere).toEqual([]);
  }, 60_000);

  it("is not taken in by an address that only looks like this computer", async () => {
    const { code, said } = await chat(["--backend", "openai", "--model", "gpt-5.2"], {
      ...KEY,
      OPENAI_BASE_URL: "https://localhost.example.com/v1",
    });
    expect(said).toContain(LOCKED);
    expect(code).toBe(2);
    expect(elsewhere).toEqual([]);
  }, 60_000);

  it("does not start with a ChatGPT sign-in alone, which goes to its provider past the address", async () => {
    const env = envOf({ OPENAI_BASE_URL: own });
    const store = new OmegaConnectStore({ dir: env.OMEGA_HOME!, env });
    await store.acknowledgeTos("2026-01-01T00:00:00.000Z", "openai");
    await store.setCredential({
      vendor: "openai",
      authMode: "oauth",
      secret: new RedactedSecret("not-a-real-token", "openai-oauth"),
      source: "login",
      meta: { chatgptAccountId: "acct_test" },
    });
    const { code, said } = await chat(["--backend", "openai", "--model", "gpt-5.2"], {
      OPENAI_BASE_URL: own,
    });
    expect(said).toContain(LOCKED);
    expect(code).toBe(2);
    expect([asked, elsewhere]).toEqual([[], []]);
  }, 60_000);

  it("does not start on Ollama when OLLAMA_HOST is a computer elsewhere", async () => {
    const { code, said } = await chat(["--backend", "ollama", "--model", "small"], {
      OLLAMA_HOST: "https://models.example.com",
    });
    expect(said).toContain(LOCKED);
    expect(code).toBe(2);
    expect(elsewhere).toEqual([]);
  }, 60_000);

  it.each([
    ["1", []],
    ["0", ["api.anthropic.com"]],
  ])(
    "after /model names a provider elsewhere, with the setting at %s, that one gets: %j",
    async (setting, sentTo) => {
      const env = { ANTHROPIC_API_KEY: "not-a-real-key", OMEGA_LOCAL_ONLY: setting };
      const { said } = await chat(["--backend", "echo"], env, [
        "hello",
        "/model anthropic",
        "and now this",
        "/exit",
      ]);
      expect([...new Set(elsewhere)]).toEqual(sentTo);
      if (setting === "1") expect(said).toContain("The chat stays on echo."); // refused at the switch
      if (setting === "1")
        expect(said.replace(/\s+/gu, " ")).toContain(
          "Remote chat is disabled by local-only mode (OMEGA_LOCAL_ONLY=1). Choose Ollama/LM Studio or unset OMEGA_LOCAL_ONLY.",
        );
      else expect(said).not.toContain(LOCKED);
    },
    60_000,
  );

  it("chooses for --model auto only what stays here", async () => {
    const env = { ...KEY, OPENAI_BASE_URL: own, ANTHROPIC_API_KEY: "not-a-real-key" };
    const { said } = await chat(["--model", "auto"], env, [
      "refactor the retry loop for race conditions",
      "/exit",
    ]);
    expect(asked.length, said).toBeGreaterThan(0);
    expect(elsewhere).toEqual([]);
  }, 60_000);

  it("keeps the offline echo, which sends nothing", async () => {
    const { code, said } = await chat(["--backend", "echo"], {});
    expect(code, said).toBe(0);
    expect(said).not.toContain(LOCKED);
  }, 60_000);
});
