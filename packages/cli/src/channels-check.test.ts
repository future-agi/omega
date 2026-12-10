// `omega channels check --channels-config <file>`: one read-only identity call per entry of the file `omega serve` reads,
// against an injected fetch that answers as Slack, Telegram, WhatsApp and Microsoft identity do. No request leaves the machine.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WHATSAPP_GRAPH_API_VERSION } from "@omega/gateway";
import { channelsCommand } from "./channels-command.js";
import { formatChannelChecks } from "./channels-check.js";

const SLACK_VALUE = "synthetic-slack-bot-value-for-check-tests";
const TELEGRAM_VALUE = "123456:SYNTHETIC-bot-token-for-tests";
const TEAMS_VALUE = "synthetic-teams-app-value-for-check-tests";
const WHATSAPP_VALUE = "synthetic-whatsapp-access-value-for-check-tests";
const PLATFORM_TEXT = "user said: my-private-message-text";
const ENV: Record<string, string> = {
  SLACK_SIGNING_SECRET: "synthetic-slack-signing-value-0001", SLACK_BOT_TOKEN: SLACK_VALUE,
  TEAMS_APP_PASSWORD: TEAMS_VALUE,
  TELEGRAM_BOT_TOKEN: TELEGRAM_VALUE, TELEGRAM_WEBHOOK_SECRET: "synthetic-telegram-webhook-value",
  WHATSAPP_VERIFY_TOKEN: "synthetic-whatsapp-verify-value", WHATSAPP_APP_SECRET: "synthetic-whatsapp-app-value-0001",
  WHATSAPP_ACCESS_TOKEN: WHATSAPP_VALUE,
  GMAIL_CLIENT_ID: "synthetic-gmail-client-id", GMAIL_CLIENT_SECRET: "synthetic-gmail-client-value", GMAIL_REFRESH_TOKEN: "synthetic-gmail-refresh-value"
};

const ENTRIES = {
  gmail: {
    deploymentId: "support-deployment", entryId: "mail-support", address: "support@example.com", pushAudience: "omega-gmail-mail-support",
    pushServiceAccount: "push@mail-agent-123.iam.gserviceaccount.com", allowedSenders: ["@example.com"],
    clientIdRef: { env: "GMAIL_CLIENT_ID" }, clientSecretRef: { env: "GMAIL_CLIENT_SECRET" }, refreshTokenRef: { env: "GMAIL_REFRESH_TOKEN" }
  },
  slack: {
    deploymentId: "support-deployment", entryId: "slack-support", teamId: "T0123ABCD", appId: "A0123ABCD", botUserId: "U0123BOT",
    allowedChannels: ["C0123SUPPORT"], allowedUsers: ["U0123ADA"],
    signingSecretRef: { env: "SLACK_SIGNING_SECRET" }, botTokenRef: { env: "SLACK_BOT_TOKEN" }
  },
  teams: {
    deploymentId: "support-deployment", entryId: "teams-support", appId: "00000000-0000-0000-0000-00000000a99c", tenantId: "contoso.onmicrosoft.com",
    allowedTenants: ["11111111-2222-3333-4444-555555555555"], allowedUsers: [], appPasswordRef: { env: "TEAMS_APP_PASSWORD" }
  },
  telegram: {
    deploymentId: "support-deployment", entryId: "tg-support", allowedChats: ["123456789"],
    botTokenRef: { env: "TELEGRAM_BOT_TOKEN" }, secretTokenRef: { env: "TELEGRAM_WEBHOOK_SECRET" }
  },
  whatsapp: {
    deploymentId: "support-deployment", entryId: "wa-support", phoneNumberId: "109876543210", allowedNumbers: ["15550001111"],
    verifyTokenRef: { env: "WHATSAPP_VERIFY_TOKEN" }, appSecretRef: { env: "WHATSAPP_APP_SECRET" }, accessTokenRef: { env: "WHATSAPP_ACCESS_TOKEN" }
  }
};

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function configFile(kinds: ReadonlyArray<keyof typeof ENTRIES>): string {
  const dir = mkdtempSync(join(tmpdir(), "omega-channels-check-"));
  dirs.push(dir);
  const file = join(dir, "channels.json");
  writeFileSync(file, JSON.stringify(Object.fromEntries(kinds.map((kind) => [kind, [ENTRIES[kind]]]))));
  return file;
}

type Call = { url: string; method: string; headers: Record<string, string>; body: string; redirect: unknown; signal: boolean };
type Answer = { status?: number; body: unknown };

/** Platform answers for a configuration that matches: each override replaces one platform's reply. */
function platforms(overrides: Partial<Record<"slack" | "getMe" | "getWebhookInfo" | "whatsapp" | "teams", Answer>> = {}) {
  const calls: Call[] = [];
  const answer = (url: URL): Answer => {
    if (url.host === "slack.com" && url.pathname === "/api/auth.test") {
      return overrides.slack ?? { body: { ok: true, url: "https://acme.slack.com/", team: "Acme", user: "omega", team_id: "T0123ABCD", user_id: "U0123BOT", bot_id: "B0123BOT" } };
    }
    if (url.host === "api.telegram.org" && url.pathname.endsWith("/getMe")) {
      return overrides.getMe ?? { body: { ok: true, result: { id: 123456, is_bot: true, first_name: "Omega", username: "omega_support_bot" } } };
    }
    if (url.host === "api.telegram.org" && url.pathname.endsWith("/getWebhookInfo")) {
      return overrides.getWebhookInfo ?? { body: { ok: true, result: {
        url: "https://agents.example/channels/telegram/tg-support", has_custom_certificate: false, pending_update_count: 0, allowed_updates: ["message", "callback_query"]
      } } };
    }
    if (url.host === "graph.facebook.com") return overrides.whatsapp ?? { body: { id: "109876543210" } };
    if (url.host === "login.microsoftonline.com") return overrides.teams ?? { body: { token_type: "Bearer", expires_in: 3599, ext_expires_in: 3599, access_token: "synthetic-access-value" } };
    return { status: 404, body: { error: "unexpected request" } };
  };
  // Headers.forEach, not entries(): the cli tsconfig lib has DOM without DOM.Iterable.
  const headerRecord = (init: HeadersInit | undefined): Record<string, string> => {
    const out: Record<string, string> = {};
    new Headers(init).forEach((value, key) => { out[key] = value; });
    return out;
  };
  const fetch = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = String(input);
    calls.push({
      url, method: init.method ?? "GET", headers: headerRecord(init.headers),
      body: typeof init.body === "string" ? init.body : "", redirect: init.redirect, signal: init.signal instanceof AbortSignal
    });
    const reply = answer(new URL(url));
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200, headers: { "content-type": "application/json" } });
  };
  return { calls, fetch: fetch as typeof globalThis.fetch };
}

function capture(fetch: typeof globalThis.fetch, env: Record<string, string> = ENV) {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { stdout: (s: string) => { out.push(s); }, stderr: (s: string) => { err.push(s); }, env, fetch } };
}

const check = (file: string, ...extra: string[]) => ["check", "--channels-config", file, ...extra];
/** A failed line followed by its indented next action, the config path and the re-run command. */
const failedLine = (head: string, next: string, file: string) =>
  `${head}\n  next: ${next} (config ${file}); then run: omega channels check --channels-config ${file}\n`;

describe("omega channels check", () => {
  it("check reports identity_mismatch when auth.test names another team", async () => {
    const fake = platforms({ slack: { body: { ok: true, team: "Other", user: "omega", team_id: "T0OTHER99", user_id: "U0123BOT" } } });
    const { io, out, err } = capture(fake.fetch);
    await expect(channelsCommand(check(configFile(["slack"]), "--json"), io)).resolves.toBe(1);
    expect(err).toEqual([]);
    expect(JSON.parse(out.join(""))).toEqual({
      ok: false, entries: [{ kind: "slack", entryId: "slack-support", status: "failed", reason: "identity_mismatch" }]
    });
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]).toMatchObject({ url: "https://slack.com/api/auth.test", method: "POST", redirect: "error", signal: true });
    expect(fake.calls[0]!.headers.authorization).toBe(`Bearer ${SLACK_VALUE}`);

    // The bot user is part of the identity too: the right workspace with another app's token is a mismatch.
    const otherBot = platforms({ slack: { body: { ok: true, team_id: "T0123ABCD", user_id: "U0OTHERBOT" } } });
    const second = capture(otherBot.fetch);
    const slackFile = configFile(["slack"]);
    await expect(channelsCommand(check(slackFile), second.io)).resolves.toBe(1);
    expect(second.out.join("")).toBe(failedLine("slack slack-support failed identity_mismatch",
      "auth.test for SLACK_BOT_TOKEN reported team_id T0123ABCD and user_id U0OTHERBOT; the config has teamId T0123ABCD and botUserId U0123BOT. Set botUserId to the reported id, or put the token of the right bot in SLACK_BOT_TOKEN", slackFile));
    expect(second.out.join("")).not.toContain(SLACK_VALUE);
  });

  it("check reports a Telegram token for another bot", async () => {
    const fake = platforms({ getMe: { body: { ok: true, result: { id: 654321, is_bot: true, first_name: "Other", username: "other_bot" } } } });
    const { io, out, err } = capture(fake.fetch);
    await expect(channelsCommand(check(configFile(["telegram"]), "--json"), io)).resolves.toBe(1);
    expect(err).toEqual([]);
    expect(JSON.parse(out.join(""))).toEqual({
      ok: false, entries: [{ kind: "telegram", entryId: "tg-support", status: "failed", reason: "identity_mismatch" }]
    });
    expect(fake.calls[0]).toMatchObject({ url: `https://api.telegram.org/bot${TELEGRAM_VALUE}/getMe`, method: "GET", redirect: "error", signal: true });
    expect(out.join("")).not.toContain(TELEGRAM_VALUE);

    // A getMe answer without its result names no bot: the entry fails closed.
    const empty = platforms({ getMe: { body: { ok: true } } });
    const second = capture(empty.fetch);
    const tgFile = configFile(["telegram"]);
    await expect(channelsCommand(check(tgFile), second.io)).resolves.toBe(1);
    expect(second.out.join("")).toBe(failedLine("telegram tg-support failed identity_mismatch",
      "TELEGRAM_BOT_TOKEN holds a token for another bot; set it to the BotFather token of this entry's bot (the number before \":\" is the bot id getMe reports)", tgFile));
    expect(second.out.join("")).not.toContain(TELEGRAM_VALUE);
  });

  it("check reports webhook_mismatch for a webhook on another entry", async () => {
    const fake = platforms({ getWebhookInfo: { body: { ok: true, result: {
      url: "https://agents.example/channels/telegram/tg-sales", pending_update_count: 0, allowed_updates: ["message", "callback_query"]
    } } } });
    const { io, out } = capture(fake.fetch);
    const whFile = configFile(["telegram"]);
    const webhook = (file: string) => failedLine("telegram tg-support failed webhook_mismatch", "point the bot's webhook at https://<your-host>/channels/telegram/tg-support with allowed_updates message and callback_query (setWebhook)", file);
    await expect(channelsCommand(check(whFile), io)).resolves.toBe(1);
    expect(out.join("")).toBe(webhook(whFile));
    expect(fake.calls.map((call) => call.url)).toEqual([
      `https://api.telegram.org/bot${TELEGRAM_VALUE}/getMe`, `https://api.telegram.org/bot${TELEGRAM_VALUE}/getWebhookInfo`
    ]);
    expect(fake.calls.every((call) => call.method === "GET" && call.redirect === "error" && call.signal)).toBe(true);

    // A webhook on the right entry that leaves out approval button presses (callback_query) is a mismatch too.
    const narrow = platforms({ getWebhookInfo: { body: { ok: true, result: {
      url: "https://agents.example/channels/telegram/tg-support", pending_update_count: 0, allowed_updates: ["message"]
    } } } });
    const second = capture(narrow.fetch);
    await expect(channelsCommand(check(whFile), second.io)).resolves.toBe(1);
    expect(second.out.join("")).toBe(webhook(whFile));

    // No webhook set: Telegram reports an empty url.
    const none = platforms({ getWebhookInfo: { body: { ok: true, result: { url: "", pending_update_count: 0 } } } });
    const third = capture(none.fetch);
    await expect(channelsCommand(check(whFile), third.io)).resolves.toBe(1);
    expect(third.out.join("")).toBe(webhook(whFile));
  });

  it("check never prints a token or platform error text", async () => {
    const fake = platforms({
      slack: { body: { ok: false, error: "invalid_auth", warning: PLATFORM_TEXT } },
      getMe: { status: 401, body: { ok: false, error_code: 401, description: `${PLATFORM_TEXT} ${TELEGRAM_VALUE}` } },
      whatsapp: { status: 401, body: { error: { message: `${PLATFORM_TEXT} ${WHATSAPP_VALUE}`, type: "OAuthException", code: 190 } } },
      teams: { status: 401, body: { error: "invalid_client", error_description: `${PLATFORM_TEXT} ${TEAMS_VALUE}` } }
    });
    const file = configFile(["slack", "teams", "telegram", "whatsapp"]);
    const text = capture(fake.fetch);
    await expect(channelsCommand(check(file), text.io)).resolves.toBe(1);
    expect(text.out.join("")).toBe([
      failedLine("slack slack-support failed unauthorized", "the platform refused the credential in SLACK_BOT_TOKEN; set it to a current one for this entry", file),
      failedLine("teams teams-support failed unauthorized", "the platform refused the credential in TEAMS_APP_PASSWORD; set it to a current one for this entry", file),
      failedLine("telegram tg-support failed unauthorized", "the platform refused the credential in TELEGRAM_BOT_TOKEN; set it to a current one for this entry", file),
      failedLine("whatsapp wa-support failed unauthorized", "the platform refused the credential in WHATSAPP_ACCESS_TOKEN; set it to a current one for this entry", file)
    ].join(""));
    const json = capture(fake.fetch);
    await expect(channelsCommand(check(file, "--json"), json.io)).resolves.toBe(1);
    expect(JSON.parse(json.out.join(""))).toMatchObject({ ok: false });

    // A transport error whose message carries the request URL (with the Telegram token in its path) is not printed either.
    const thrown = async (input: string | URL | Request): Promise<Response> => { throw new TypeError(`fetch failed: ${String(input)} ${PLATFORM_TEXT}`); };
    const offline = capture(thrown as typeof globalThis.fetch);
    await expect(channelsCommand(check(file), offline.io)).resolves.toBe(1);
    expect(offline.out.join("")).toBe([
      failedLine("slack slack-support failed unreachable", "no usable answer from the platform; check the network, proxy and any stand-in origin, then re-run", file),
      failedLine("teams teams-support failed unreachable", "no usable answer from the platform; check the network, proxy and any stand-in origin, then re-run", file),
      failedLine("telegram tg-support failed unreachable", "no usable answer from the platform; check the network, proxy and any stand-in origin, then re-run", file),
      failedLine("whatsapp wa-support failed unreachable", "no usable answer from the platform; check the network, proxy and any stand-in origin, then re-run", file)
    ].join(""));

    for (const text_ of [...text.out, ...text.err, ...json.out, ...json.err, ...offline.out, ...offline.err]) {
      for (const value of [SLACK_VALUE, TELEGRAM_VALUE, TEAMS_VALUE, WHATSAPP_VALUE, PLATFORM_TEXT, "private-message", "api.telegram.org", "invalid_client", "OAuthException"]) {
        expect(text_).not.toContain(value);
      }
    }
  });

  it("check exits 1 on any failed entry and 0 when all pass", async () => {
    const file = configFile(["gmail", "slack", "teams", "telegram", "whatsapp"]);
    const fake = platforms();
    const { io, out, err } = capture(fake.fetch);
    await expect(channelsCommand(check(file), io)).resolves.toBe(0);
    expect(err).toEqual([]);
    expect(out.join("")).toBe([
      "gmail mail-support skipped",
      "slack slack-support ok",
      "teams teams-support ok",
      "telegram tg-support ok",
      "whatsapp wa-support ok", ""
    ].join("\n"));
    // One read-only call per entry (two for Telegram), each with redirect "error" and a timeout signal; Gmail makes none.
    expect(fake.calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      "POST https://slack.com/api/auth.test",
      "POST https://login.microsoftonline.com/contoso.onmicrosoft.com/oauth2/v2.0/token",
      `GET https://api.telegram.org/bot${TELEGRAM_VALUE}/getMe`,
      `GET https://api.telegram.org/bot${TELEGRAM_VALUE}/getWebhookInfo`,
      `GET https://graph.facebook.com/${WHATSAPP_GRAPH_API_VERSION}/109876543210?fields=id`
    ]);
    expect(fake.calls.every((call) => call.redirect === "error" && call.signal)).toBe(true);
    const teams = new URLSearchParams(fake.calls[1]!.body);
    expect(Object.fromEntries(teams.entries())).toEqual({
      grant_type: "client_credentials", client_id: "00000000-0000-0000-0000-00000000a99c", client_secret: TEAMS_VALUE, scope: "https://api.botframework.com/.default"
    });
    expect(fake.calls[4]!.headers.authorization).toBe(`Bearer ${WHATSAPP_VALUE}`);

    const json = capture(fake.fetch);
    await expect(channelsCommand(check(file, "--json"), json.io)).resolves.toBe(0);
    expect(JSON.parse(json.out.join(""))).toEqual({ ok: true, entries: [
      { kind: "gmail", entryId: "mail-support", status: "skipped", reason: null },
      { kind: "slack", entryId: "slack-support", status: "ok", reason: null },
      { kind: "teams", entryId: "teams-support", status: "ok", reason: null },
      { kind: "telegram", entryId: "tg-support", status: "ok", reason: null },
      { kind: "whatsapp", entryId: "wa-support", status: "ok", reason: null }
    ] });

    // One failed entry fails the run; the others are still checked and reported.
    const throttled = platforms({ whatsapp: { status: 503, body: { error: { message: "busy", code: 2 } } } });
    const failed = capture(throttled.fetch);
    await expect(channelsCommand(check(file), failed.io)).resolves.toBe(1);
    expect(failed.out.join("")).toBe([
      "gmail mail-support skipped\nslack slack-support ok\nteams teams-support ok\ntelegram tg-support ok\n",
      failedLine("whatsapp wa-support failed unreachable", "no usable answer from the platform; check the network, proxy and any stand-in origin, then re-run", file)
    ].join(""));
  });

  it("check names the Teams settings to check when no usable token is issued", async () => {
    const fake = platforms({ teams: { body: { token_type: "Bearer" } } });
    const { io, out } = capture(fake.fetch);
    const file = configFile(["teams"]);
    await expect(channelsCommand(check(file), io)).resolves.toBe(1);
    expect(out.join("")).toBe(failedLine("teams teams-support failed identity_mismatch",
      "Microsoft issued no usable token for appId 00000000-0000-0000-0000-00000000a99c; check appId, tenantId and TEAMS_APP_PASSWORD", file));
  });

  it("check reports a WhatsApp number the access token cannot reach", async () => {
    const fake = platforms({ whatsapp: { status: 400, body: { error: {
      message: "Unsupported get request. Object with ID '109876543210' does not exist", type: "GraphMethodException", code: 100, error_subcode: 33
    } } } });
    const { io, out } = capture(fake.fetch);
    const waFile = configFile(["whatsapp"]);
    const waLine = failedLine("whatsapp wa-support failed identity_mismatch", "WHATSAPP_ACCESS_TOKEN cannot read phoneNumberId 109876543210; set phoneNumberId to a number of the same business account as the token, or use that account's token", waFile);
    await expect(channelsCommand(check(waFile), io)).resolves.toBe(1);
    expect(out.join("")).toBe(waLine);
    expect(out.join("")).not.toContain("Unsupported");

    // A reply for another number is a mismatch as well.
    const other = platforms({ whatsapp: { body: { id: "100000000001" } } });
    const second = capture(other.fetch);
    await expect(channelsCommand(check(waFile), second.io)).resolves.toBe(1);
    expect(second.out.join("")).toBe(waLine);

    // A refusal without Graph's error object, and a success reply of null, fail closed too.
    for (const reply of [{ status: 403, body: {} }, { body: null }]) {
      const bare = capture(platforms({ whatsapp: reply }).fetch);
      await expect(channelsCommand(check(waFile), bare.io)).resolves.toBe(1);
      expect(bare.out.join("")).toBe(waLine);
    }
  });

  it("check refuses a missing or unreadable --channels-config with exit 2 and makes no request", async () => {
    const fake = platforms();
    const missing = capture(fake.fetch);
    await expect(channelsCommand(["check"], missing.io)).resolves.toBe(2);
    expect(missing.err).toEqual(["omega channels: Missing required flag: --channels-config\n"]);
    const unreadable = capture(fake.fetch);
    const file = join(tmpdir(), "omega-channels-check-absent", "channels.json");
    await expect(channelsCommand(check(file), unreadable.io)).resolves.toBe(2);
    expect(unreadable.err).toEqual([`omega channels: --channels-config: cannot read ${file}\n`]);
    // An unset credential variable is refused by the same reader omega serve uses, naming the variable and no value.
    const unset = capture(fake.fetch, { ...ENV, SLACK_BOT_TOKEN: "" });
    await expect(channelsCommand(check(configFile(["slack"])), unset.io)).resolves.toBe(2);
    expect(unset.err).toEqual(["omega channels: --channels-config: slack[0].botTokenRef.env names SLACK_BOT_TOKEN, which is not set\n"]);
    expect([...missing.out, ...unreadable.out, ...unset.out]).toEqual([]);
    expect(fake.calls).toEqual([]);
  });

  it("check is listed in omega channels --help", async () => {
    const { io, out } = capture(platforms().fetch);
    await expect(channelsCommand(["--help"], io)).resolves.toBe(0);
    expect(out.join("")).toContain("omega channels check --channels-config <file> [--json]");
  });

  // An entryId is file content. JSON.stringify leaves C1 controls (U+0080-U+009F) raw, and a terminal can read U+009B as
  // CSI, so the quoted id escapes them as \u escapes in the text and JSON forms alike; the JSON still parses to the same id.
  it("check prints C1 control characters in an entryId escaped", () => {
    const entryId = "wa\u0085next\u009b31m";
    const results = [{ kind: "whatsapp" as const, entryId, status: "ok" as const, reason: null }];
    const text = formatChannelChecks(results, false);
    expect(text).toBe('whatsapp "wa\\u0085next\\u009b31m" ok\n');
    const json = formatChannelChecks(results, true);
    expect(/[\u0080-\u009f]/u.test(text + json)).toBe(false);
    expect(json).toContain("wa\\u0085next\\u009b31m");
    expect(JSON.parse(json).entries[0].entryId).toBe(entryId);
  });
});
