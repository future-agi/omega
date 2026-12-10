// `omega channels setup telegram` and `omega channels manifest whatsapp`: deterministic CLI tests against a loopback Telegram fake.
import { WHATSAPP_WEBHOOK_FIELDS, whatsappWebhookManifest } from "@omega/gateway";
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { channelsCommand } from "./channels-command.js";
import { promisesJsonOutput } from "./cli-main.js";

const TOKEN = "123456:SYNTHETIC-bot-token-for-tests";
const SECRET = "synthetic-webhook-secret-0001";
const URL_OK = "https://agents.example/channels/telegram/support";
const ERROR_TEXT = "user said: my-private-message-text";
const ERROR_DATE = 1_700_000_000;

type Seen = { method: string; path: string; body: string };
const servers: Server[] = [];
afterEach(async () => { for (const server of servers.splice(0)) await new Promise((done) => server.close(done)); });

async function fake(info: Record<string, unknown> = {}) {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      seen.push({ method: req.method ?? "", path: req.url ?? "", body: Buffer.concat(chunks).toString("utf8") });
      res.setHeader("content-type", "application/json");
      if (req.url?.endsWith("/setWebhook")) res.end(JSON.stringify({ ok: true, result: true }));
      else res.end(JSON.stringify({ ok: true, result: {
        url: URL_OK, has_custom_certificate: false, pending_update_count: 3, last_error_date: ERROR_DATE, last_error_message: ERROR_TEXT, ...info
      } }));
    });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const { port } = server.address() as { port: number };
  return { seen, base: `http://127.0.0.1:${port}` };
}

function capture(env: Record<string, string | undefined>, telegramApiBase?: string) {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { stdout: (s: string) => { out.push(s); }, stderr: (s: string) => { err.push(s); }, env, ...(telegramApiBase === undefined ? {} : { telegramApiBase }) } };
}
const ENV = { TG_TOKEN: TOKEN, TG_SECRET: SECRET };
const args = (...extra: string[]) => ["setup", "telegram", "--url", URL_OK, "--token-env", "TG_TOKEN", "--secret-env", "TG_SECRET", ...extra];

describe("omega channels setup telegram", () => {
  // The webhook is for omega serve's Telegram mount, which handles messages AND approval button presses (callback_query):
  // the setup must ask Telegram for both, or Approve/Reject never reach the mount (cross-lane note, lens #6810).
  it("sends setWebhook with exactly the url, secret_token, the serve mount's update kinds (message and callback_query) and drop_pending_updates false, then reads the webhook back", async () => {
    const { seen, base } = await fake();
    const { io, out, err } = capture(ENV, base);
    await expect(channelsCommand(args(), io)).resolves.toBe(0);
    expect(seen.map((call) => `${call.method} ${call.path}`)).toEqual([`POST /bot${TOKEN}/setWebhook`, `GET /bot${TOKEN}/getWebhookInfo`]);
    expect(JSON.parse(seen[0]!.body)).toEqual({ url: URL_OK, secret_token: SECRET, allowed_updates: ["message", "callback_query"], drop_pending_updates: false });
    expect(err).toEqual([]);
    expect(out.join("")).toMatch(/agents\.example/);
  });

  it("prints a value-free result in --json: host, path, match, pending count and the last error date only", async () => {
    const { base } = await fake();
    const { io, out, err } = capture(ENV, base);
    await expect(channelsCommand(args("--json"), io)).resolves.toBe(0);
    expect(JSON.parse(out.join(""))).toEqual({
      host: "agents.example", path: "/channels/telegram/support", matches: true, pendingUpdates: 3, lastErrorDate: new Date(ERROR_DATE * 1000).toISOString()
    });
    for (const text of [...out, ...err]) {
      expect(text).not.toContain(TOKEN);
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain(ERROR_TEXT);
      expect(text).not.toContain("private-message");
    }
  });

  it("keeps the token and secret out of text output and errors too", async () => {
    const { base } = await fake();
    const { io, out, err } = capture(ENV, base);
    await channelsCommand(args(), io);
    expect([...out, ...err].join("")).not.toMatch(/SYNTHETIC|private-message/);
    const refused = capture(ENV, "http://127.0.0.1:1");
    expect(await channelsCommand(args(), refused.io)).toBe(1);
    expect([...refused.out, ...refused.err].join("")).not.toContain(TOKEN);
  });

  it("reports a webhook that does not match as exit 1, value-free", async () => {
    const { base } = await fake({ url: "https://other.example/elsewhere" });
    const { io, out, err } = capture(ENV, base);
    await expect(channelsCommand(args("--json"), io)).resolves.toBe(1);
    expect(JSON.parse(out.join(""))).toMatchObject({ host: "other.example", path: "/elsewhere", matches: false });
    expect([...out, ...err].join("")).not.toContain(ERROR_TEXT);
  });

  it("reports no last error as null", async () => {
    const { base } = await fake({ last_error_date: undefined, last_error_message: undefined });
    const { io, out } = capture(ENV, base);
    await expect(channelsCommand(args("--json"), io)).resolves.toBe(0);
    expect(JSON.parse(out.join(""))).toMatchObject({ lastErrorDate: null });
  });

  it.each([
    ["http", ["--url", "http://agents.example/hook"]],
    ["userinfo", ["--url", "https://u:p@agents.example/hook"]],
    ["query", ["--url", "https://agents.example/hook?a=1"]],
    ["fragment", ["--url", "https://agents.example/hook#x"]],
    ["a missing url", ["--url"]]
  ])("refuses %s with exit 2 before any request", async (_name, override) => {
    const { seen, base } = await fake();
    const { io, err } = capture(ENV, base);
    const argv = ["setup", "telegram", ...override, "--token-env", "TG_TOKEN", "--secret-env", "TG_SECRET"];
    await expect(channelsCommand(argv, io)).resolves.toBe(2);
    expect(seen).toEqual([]);
    expect(err.join("")).toMatch(/^omega channels: /);
  });

  it.each([
    ["a missing token variable", { TG_SECRET: SECRET }],
    ["an empty token variable", { TG_TOKEN: "", TG_SECRET: SECRET }],
    ["a missing secret variable", { TG_TOKEN: TOKEN }],
    ["an empty secret variable", { TG_TOKEN: TOKEN, TG_SECRET: "" }]
  ])("refuses %s with exit 2 before any request, naming the variable but not a value", async (_name, env) => {
    const { seen, base } = await fake();
    const { io, err } = capture(env, base);
    await expect(channelsCommand(args(), io)).resolves.toBe(2);
    expect(seen).toEqual([]);
    expect(err.join("")).toMatch(/TG_(TOKEN|SECRET)/);
    expect(err.join("")).not.toContain(TOKEN);
  });

  it("takes no token or secret value on the command line", async () => {
    const { seen, base } = await fake();
    const { io, err } = capture(ENV, base);
    await expect(channelsCommand([...args(), "--token", TOKEN], io)).resolves.toBe(2);
    expect(seen).toEqual([]);
    expect(err.join("")).not.toContain(TOKEN);
  });

  it("is JSON on stdout only with --json", () => {
    expect(promisesJsonOutput(["channels", ...args("--json")])).toBe(true);
    expect(promisesJsonOutput(["channels", ...args()])).toBe(false);
    expect(promisesJsonOutput(["channels", "setup", "telegram", "--help"])).toBe(false);
  });
});

describe("omega channels manifest whatsapp", () => {
  const argv = ["manifest", "whatsapp", "--url", "https://agents.example/channels/whatsapp/support", "--verify-token-env", "WA_VERIFY"];

  it("prints the builder's manifest as --json, the verify token by name only", async () => {
    const { io, out, err } = capture({ WA_VERIFY: "synthetic-verify-token-value" });
    await expect(channelsCommand([...argv, "--json"], io)).resolves.toBe(0);
    const expected = whatsappWebhookManifest({ url: "https://agents.example/channels/whatsapp/support", verifyTokenEnv: "WA_VERIFY" });
    expect(JSON.parse(out.join(""))).toEqual(expected);
    expect(JSON.parse(out.join("")).webhookFields).toEqual([...WHATSAPP_WEBHOOK_FIELDS]);
    expect([...out, ...err].join("")).not.toContain("synthetic-verify-token-value");
    expect(err).toEqual([]);
  });

  it("prints readable text without --json, with the callback URL, the variable name and the fields", async () => {
    const { io, out } = capture({ WA_VERIFY: "synthetic-verify-token-value" });
    await expect(channelsCommand(argv, io)).resolves.toBe(0);
    const text = out.join("");
    expect(text).toContain("https://agents.example/channels/whatsapp/support");
    expect(text).toContain("WA_VERIFY");
    expect(text).toContain("messages");
    expect(text).not.toContain("synthetic-verify-token-value");
  });

  it.each([
    ["http", ["--url", "http://agents.example/x"]],
    ["a query", ["--url", "https://agents.example/x?a=1"]],
    ["a bad variable name", ["--verify-token-env", "1 bad"]]
  ])("refuses %s with exit 2", async (_name, override) => {
    const { io, err } = capture({});
    const merged = [...argv];
    for (let i = 0; i < override.length; i += 2) merged[merged.indexOf(override[i]!) + 1] = override[i + 1]!;
    await expect(channelsCommand(merged, io)).resolves.toBe(2);
    expect(err.join("")).toMatch(/^omega channels: /);
  });

  it("keeps --json as the JSON promise and --help as text", () => {
    expect(promisesJsonOutput(["channels", ...argv, "--json"])).toBe(true);
    expect(promisesJsonOutput(["channels", ...argv, "--help"])).toBe(false);
  });
});

describe("omega channels usage", () => {
  it("lists every platform and subcommand, and keeps refusing unknown combinations", async () => {
    const help = capture({});
    await expect(channelsCommand(["--help"], help.io)).resolves.toBe(0);
    const usage = help.out.join("");
    for (const line of ["manifest slack", "manifest teams", "manifest whatsapp", "setup telegram"]) expect(usage).toContain(line);
    for (const bad of [["setup", "slack"], ["manifest", "telegram"], ["setup"], ["manifest", "whatsapp", "--bogus"]]) {
      const run = capture({});
      await expect(channelsCommand(bad, run.io)).resolves.toBe(2);
    }
  });
});
