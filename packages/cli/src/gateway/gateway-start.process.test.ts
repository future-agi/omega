import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RedactedSecret } from "../connect/redacted-secret.js";
import { OmegaConnectStore } from "../connect/store.js";

/** The built command with a Bot API stub and a model stub on 127.0.0.1: what a bot does whose chat cannot start. */
const cli = resolve(import.meta.dirname, "../../dist/index.js");
const TURN_SECONDS = 15;
const SEEN_BOUND_MS = 60_000;

const open: Array<{ close(): void }> = [];
afterEach(() => {
  for (const item of open.splice(0).reverse()) item.close();
});

const json = (res: ServerResponse, value: unknown): void => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(value));
};

async function listen(server: Server): Promise<string> {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  open.push({
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function seen(what: string, check: () => boolean): Promise<void> {
  const end = Date.now() + SEEN_BOUND_MS;
  while (!check()) {
    if (Date.now() > end) throw new Error(`not seen in time: ${what}`);
    await new Promise((done) => setTimeout(done, 50));
  }
}

async function startWorld() {
  const pending: Array<{ update_id: number; message: object }> = [];
  const sent: string[] = [];
  const telegramCalls: string[] = [];
  let modelCalls = 0;
  const telegram = await listen(
    createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://stub");
      const method = url.pathname.split("/").at(-1) ?? "";
      telegramCalls.push(method);
      let body = "";
      req.on("data", (chunk) => (body += String(chunk)));
      req.on("end", () => {
        if (method === "getMe") return json(res, { ok: true, result: { id: 1, is_bot: true } });
        if (method === "getUpdates") {
          const offset = Number(url.searchParams.get("offset"));
          while (pending[0] !== undefined && pending[0].update_id < offset) pending.shift();
          setTimeout(() => json(res, { ok: true, result: pending }), 50);
          return;
        }
        if (method === "sendMessage") sent.push((JSON.parse(body) as { text: string }).text);
        json(res, { ok: true, result: { message_id: 1 } });
      });
    }),
  );
  const model = await listen(
    createServer((req, res) => {
      req.resume().on("end", () => {
        if (req.method !== "POST") return json(res, { data: [{ id: "gpt-5.2" }] });
        modelCalls += 1;
        const item = {
          type: "message",
          id: "m",
          status: "completed",
          role: "assistant",
          content: [{ type: "output_text", text: "Here I am.", annotations: [] }],
        };
        const usage = { input_tokens: 1, output_tokens: 1, total_tokens: 2 };
        const response = {
          id: "r",
          object: "response",
          status: "completed",
          model: "gpt-5.2",
          output: [item],
          usage,
        };
        res.writeHead(200, { "content-type": "text/event-stream" });
        const events = [
          {
            type: "response.created",
            response: { ...response, status: "in_progress", output: [] },
          },
          { type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
          {
            type: "response.output_text.delta",
            item_id: "m",
            output_index: 0,
            content_index: 0,
            delta: "Here I am.",
          },
          { type: "response.output_item.done", output_index: 0, item },
          { type: "response.completed", response },
        ];
        for (const event of events)
          res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
        res.end();
      });
    }),
  );
  const root = mkdtempSync(join(tmpdir(), "omega-gateway-start-"));
  open.push({ close: () => rmSync(root, { recursive: true, force: true }) });
  for (const name of ["bot", "home"]) mkdirSync(join(root, name));
  const env = {
    PATH: process.env.PATH,
    HOME: join(root, "home"),
    OMEGA_HOME: join(root, "home", ".omega"),
    TMPDIR: root,
    OMEGA_TELEMETRY: "0",
    DO_NOT_TRACK: "1",
    TELEGRAM_BOT_TOKEN: "1:stub",
  };
  // Sends the Bot API's fixed origin to the stub; everything else in the process is the real thing.
  const preload = `data:text/javascript,${encodeURIComponent(`const real = globalThis.fetch;
    globalThis.fetch = (input, init) => real(String(input?.url ?? input).replace("https://api.telegram.org", ${JSON.stringify(telegram)}), init);`)}`;
  return {
    sent,
    telegramCalls,
    modelCalls: () => modelCalls,
    model: `${model}/v1`,
    message: (id: number, text: string) => {
      pending.push({
        update_id: id,
        message: { message_id: id * 10, from: { id: 42 }, chat: { id: 42, type: "private" }, text },
      });
    },
    /** A ChatGPT sign-in: its requests go to the vendor, whatever OPENAI_BASE_URL says. */
    signIn: async () => {
      const store = new OmegaConnectStore({ dir: env.OMEGA_HOME, env });
      await store.acknowledgeTos("2026-01-01T00:00:00.000Z", "openai");
      await store.setCredential({
        vendor: "openai",
        authMode: "oauth",
        secret: new RedactedSecret("not-a-real-token", "openai-oauth"),
        source: "login",
        meta: { chatgptAccountId: "acct_test" },
      });
    },
    saveKey: (settings: Record<string, string>) =>
      spawnSync(process.execPath, [cli, "providers", "add", "openai", "--key-stdin", "--default"], {
        cwd: join(root, "bot"),
        env: { ...env, ...settings },
        input: "not-a-real-key\n",
        encoding: "utf8",
      }),
    start(settings: Record<string, string>, model = ["--backend", "openai", "--model", "gpt-5.2"]) {
      const args = ["--platform", "telegram", "--allow", "42", ...model];
      const bot: ChildProcess = spawn(
        process.execPath,
        ["--import", preload, cli, "gateway", ...args, "--turn-timeout", String(TURN_SECONDS)],
        { cwd: join(root, "bot"), stdio: ["ignore", "pipe", "pipe"], env: { ...env, ...settings } },
      );
      const said = { out: "", err: "", code: undefined as number | null | undefined };
      open.push({ close: () => void bot.kill("SIGKILL") });
      bot.stdout!.setEncoding("utf8").on("data", (chunk: string) => (said.out += chunk));
      bot.stderr!.setEncoding("utf8").on("data", (chunk: string) => (said.err += chunk));
      bot.once("close", (code) => (said.code = code));
      return said;
    },
  };
}

describe("omega gateway when its chat cannot start", () => {
  it("goes live without a key, says so on stderr, and answers once a key is saved", async () => {
    const world = await startWorld();
    const settings = { OPENAI_BASE_URL: world.model };
    const bot = world.start(settings);
    await seen(
      "the live line",
      () => bot.out.includes("live on telegram") || bot.code !== undefined,
    );
    expect(bot.code).toBeUndefined();
    expect(bot.err).toContain("the chat cannot start yet, so this bot cannot answer");
    expect(bot.err).toContain("restart omega gateway");
    expect(bot.out).not.toContain("cannot start");
    world.message(1, "hello");
    await seen("the end of the first message", () => world.sent.length === 1);
    expect(world.sent[0]).not.toBe("Here I am.");
    expect(world.saveKey(settings).status).toBe(0);
    world.message(2, "hello again");
    await seen("the answer", () => world.sent.length === 2);
    expect(world.sent[1]).toBe("Here I am.");
  }, 180_000);

  it.each([
    ["a remote model", { OPENAI_API_KEY: "not-a-real-key" }, "OMEGA_LOCAL_ONLY"],
    ["no key", {}, "openai"],
  ])(
    "does not go live in local-only mode with %s: it prints the reason and exits 1",
    async (_what, settings, reason) => {
      const world = await startWorld();
      const bot = world.start({ OMEGA_LOCAL_ONLY: "1", ...settings });
      await seen("the exit", () => bot.code !== undefined || bot.out.includes("live on telegram"));
      expect(bot.out).not.toContain("live on telegram");
      expect(bot.code).toBe(1);
      expect(bot.err).toContain("the chat cannot start, so the bot does not go live");
      expect(bot.err.toLowerCase()).toContain(reason.toLowerCase());
      expect(world.telegramCalls).toEqual([]);
      expect(world.modelCalls()).toBe(0);
    },
    90_000,
  );

  it("does not take OPENAI_BASE_URL for the address of a sign-in, which goes to the vendor", async () => {
    const world = await startWorld();
    await world.signIn();
    const bot = world.start({ OMEGA_LOCAL_ONLY: "1", OPENAI_BASE_URL: world.model });
    await seen("the exit", () => bot.code !== undefined || bot.out.includes("live on telegram"));
    expect(bot.out).not.toContain("live on telegram");
    expect(bot.code).toBe(1);
    expect(bot.err).toContain("OMEGA_LOCAL_ONLY");
    expect(world.telegramCalls).toEqual([]);
    expect(world.modelCalls()).toBe(0);
  }, 90_000);

  it.each([
    ["no model server", ["--backend", "echo"], "hello"],
    ["a vendor's client set to a server on this machine", undefined, "Here I am."],
  ])(
    "goes live in local-only mode with %s, and answers",
    async (_what, model, answer) => {
      const world = await startWorld();
      const bot = world.start(
        { OMEGA_LOCAL_ONLY: "1", OPENAI_BASE_URL: world.model, OPENAI_API_KEY: "not-a-real-key" },
        model,
      );
      await seen(
        "the live line",
        () => bot.out.includes("live on telegram") || bot.code !== undefined,
      );
      expect(bot.err).not.toContain("cannot start");
      world.message(1, "hello");
      await seen("the answer", () => world.sent.length === 1);
      expect(world.sent[0]).toContain(answer);
    },
    120_000,
  );
});
