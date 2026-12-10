// `omega serve --channels-config <file>`: Gmail channel config from a JSON file, passed to startAgentServer's `gmail`.
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mintServeToken, serveTokenDigest } from "@omega/agent-server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseServeArgs, serveCommand, serveHelp } from "./serve-command.js";

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const WATCH_TOPIC = "projects/mail-agent-123/topics/gmail-inbox";
const secret = () => randomBytes(24).toString("hex");
const entry = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  deploymentId: "mail-deployment", entryId: "greet", address: "agent@example.test",
  pushAudience: "https://deployment.example/channels/gmail/greet", pushServiceAccount: "push@fixture.iam.gserviceaccount.com",
  watchTopic: WATCH_TOPIC, allowedSenders: ["ada@example.test", "@trusted.example"],
  clientIdRef: { env: "FIXTURE_GMAIL_CLIENT_ID" }, clientSecretRef: { env: "FIXTURE_GMAIL_CLIENT_SECRET" },
  refreshTokenRef: { env: "FIXTURE_GMAIL_REFRESH_TOKEN" }, ...overrides
});
const credentials = () => ({ FIXTURE_GMAIL_CLIENT_ID: secret(), FIXTURE_GMAIL_CLIENT_SECRET: secret(), FIXTURE_GMAIL_REFRESH_TOKEN: secret() });
const telegramEntry = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  deploymentId: "mail-deployment", entryId: "telegram-greet", allowedChats: ["12345"],
  botTokenRef: { env: "FIXTURE_TELEGRAM_BOT_TOKEN" }, secretTokenRef: { env: "FIXTURE_TELEGRAM_SECRET_TOKEN" }, ...overrides
});
const telegramCredentials = () => ({ FIXTURE_TELEGRAM_BOT_TOKEN: `123456789:${secret()}`, FIXTURE_TELEGRAM_SECRET_TOKEN: secret() });

const dirs: string[] = [];
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.restoreAllMocks(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function configFile(content: unknown): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-serve-channels-")); dirs.push(dir);
  const file = path.join(dir, "channels.json");
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
  return file;
}
async function refused(content: unknown, env: Record<string, string> = credentials()) {
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  vi.stubEnv("OMEGA_SERVE_TOKEN", mintServeToken());
  const errors: string[] = [], printed: string[] = [];
  const store = path.join(path.dirname(configFile("{}")), "serve.sqlite");
  const code = await serveCommand(["--project", FIXTURE, "--port", "0", "--store", store, "--channels-config", configFile(content)],
    { print: line => printed.push(line), printError: line => errors.push(line) });
  return { code, error: errors.join("\n"), printed };
}

describe("omega serve --channels-config", () => {
  it("reads one Gmail mailbox with watchTopic into the gmail option, field for field", () => {
    const parsed = parseServeArgs(["--project", FIXTURE, "--channels-config", configFile({ gmail: [entry()] })], process.cwd(), credentials());
    expect(parsed.gmail).toEqual([entry()]);
    expect(serveHelp()).toContain("--channels-config");
    expect(serveHelp().split("\n")[0]).toContain("[--channels-config <path>]");
  });

  it("without the flag the parsed arguments carry no channel config", () => {
    const parsed = parseServeArgs(["--project", FIXTURE]);
    expect(Object.hasOwn(parsed, "gmail")).toBe(false);
  });

  it("serves the mailbox: the mount answers its route and registers the INBOX watch on watchTopic", { timeout: 60_000 }, async () => {
    const env = credentials();
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    vi.stubEnv("OMEGA_SERVE_TOKEN", mintServeToken());
    const accessToken = secret(), google: Array<{ url: URL; init?: RequestInit }> = [];
    const realFetch = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]") return realFetch(input, init);
      google.push({ url, ...(init === undefined ? {} : { init }) });
      if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: accessToken, expires_in: 3600 });
      if (url.pathname === "/gmail/v1/users/me/watch") return Response.json({ historyId: "100", expiration: String(Date.now() + 7 * 86_400_000) });
      if (url.pathname === "/gmail/v1/users/me/stop") return new Response(null, { status: 204 });
      return new Response(null, { status: 404 });
    });
    const lines: string[] = [], stop = new AbortController();
    const store = path.join(mkdtempSync(path.join(tmpdir(), "omega-serve-channels-store-")), "serve.sqlite"); dirs.push(path.dirname(store));
    const running = serveCommand(["--project", FIXTURE, "--port", "0", "--store", store, "--grace-ms", "0", "--channels-config", configFile({ gmail: [entry()] })],
      { print: line => lines.push(line), printError: line => lines.push(`ERR ${line}`), stop: stop.signal });
    try {
      await vi.waitFor(() => expect(google.some(call => call.url.pathname === "/gmail/v1/users/me/watch")).toBe(true), { timeout: 30_000, interval: 50 });
      const watch = google.find(call => call.url.pathname === "/gmail/v1/users/me/watch")!;
      expect(watch.url.href).toBe("https://gmail.googleapis.com/gmail/v1/users/me/watch");
      expect(new Headers(watch.init?.headers).get("authorization")).toBe(`Bearer ${accessToken}`);
      expect(JSON.parse(String(watch.init?.body))).toEqual({ topicName: WATCH_TOPIC, labelIds: ["INBOX"], labelFilterBehavior: "include" });
      await vi.waitFor(() => expect(lines.join("\n")).toMatch(/URL {5}http:\/\/127\.0\.0\.1:\d+/), { timeout: 30_000, interval: 50 });
      const base = /URL {5}(http:\/\/127\.0\.0\.1:\d+)/.exec(lines.join("\n"))![1]!;
      const push = await realFetch(`${base}/channels/gmail/greet`, { method: "POST", body: "{}" });
      expect(push.status).toBe(401);
    } finally {
      stop.abort();
      expect(await running).toBe(0);
    }
    expect(google.filter(call => call.url.pathname === "/gmail/v1/users/me/stop")).toHaveLength(1);
    const output = lines.join("\n");
    for (const value of [...Object.values(env), accessToken]) expect(output).not.toContain(value);
  });

  it("serves all five channels from one file: each mount answers its own route", { timeout: 60_000 }, async () => {
    const values = {
      ...credentials(), FIXTURE_SLACK_SIGNING_SECRET: secret(), FIXTURE_SLACK_BOT_TOKEN: `xoxb-${secret()}`, FIXTURE_TEAMS_APP_PASSWORD: secret(),
      FIXTURE_TELEGRAM_BOT_TOKEN: `123456789:${secret()}`, FIXTURE_TELEGRAM_SECRET_TOKEN: secret(),
      FIXTURE_WHATSAPP_VERIFY_TOKEN: secret(), FIXTURE_WHATSAPP_APP_SECRET: secret(), FIXTURE_WHATSAPP_ACCESS_TOKEN: secret()
    };
    for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value);
    const token = mintServeToken();
    vi.stubEnv("OMEGA_SERVE_TOKEN", token);
    const realFetch = globalThis.fetch, outbound: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]") return realFetch(input, init);
      outbound.push(url.href);
      return new Response(null, { status: 404 });
    });
    const { watchTopic: _watchTopic, ...mailbox } = entry({ entryId: "mail" });
    const file = configFile({
      gmail: [mailbox],
      slack: [{ deploymentId: "mail-deployment", entryId: "slack-greet", teamId: "T0001", appId: "A0001", botUserId: "U0BOT",
        allowedChannels: ["C0001"], allowedUsers: ["U0001"], signingSecretRef: { env: "FIXTURE_SLACK_SIGNING_SECRET" }, botTokenRef: { env: "FIXTURE_SLACK_BOT_TOKEN" } }],
      teams: [{ deploymentId: "mail-deployment", entryId: "teams-greet", appId: "00000000-0000-0000-0000-000000000001",
        allowedTenants: ["tenant-1"], allowedUsers: ["29:user-1"], appPasswordRef: { env: "FIXTURE_TEAMS_APP_PASSWORD" } }],
      telegram: [{ deploymentId: "mail-deployment", entryId: "telegram-greet", allowedChats: ["12345"],
        botTokenRef: { env: "FIXTURE_TELEGRAM_BOT_TOKEN" }, secretTokenRef: { env: "FIXTURE_TELEGRAM_SECRET_TOKEN" } }],
      whatsapp: [{ deploymentId: "mail-deployment", entryId: "whatsapp-greet", phoneNumberId: "1098765432", allowedNumbers: ["15550001111"],
        verifyTokenRef: { env: "FIXTURE_WHATSAPP_VERIFY_TOKEN" }, appSecretRef: { env: "FIXTURE_WHATSAPP_APP_SECRET" }, accessTokenRef: { env: "FIXTURE_WHATSAPP_ACCESS_TOKEN" } }]
    });
    const lines: string[] = [], stop = new AbortController();
    const store = path.join(mkdtempSync(path.join(tmpdir(), "omega-serve-channels-store-")), "serve.sqlite"); dirs.push(path.dirname(store));
    const running = serveCommand(["--project", FIXTURE, "--port", "0", "--store", store, "--grace-ms", "0", "--channels-config", file],
      { print: line => lines.push(line), printError: line => lines.push(`ERR ${line}`), stop: stop.signal });
    try {
      await vi.waitFor(() => expect(lines.join("\n")).toMatch(/URL {5}http:\/\/127\.0\.0\.1:\d+/), { timeout: 30_000, interval: 50 });
      const base = /URL {5}(http:\/\/127\.0\.0\.1:\d+)/.exec(lines.join("\n"))![1]!;
      // With the deployment token an unmounted route is Studio's 404; each mounted channel refuses the delivery with its own
      // check and its own error, so every route is the channel's.
      const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
      const unmounted = await realFetch(`${base}/channels/slack/not-in-the-file`, { method: "POST", headers, body: "{}" });
      await unmounted.body?.cancel();
      expect(unmounted.status).toBe(404);
      for (const [route, error] of [["gmail/mail", "Invalid push authentication"], ["slack/slack-greet", "Invalid signature"],
        ["teams/teams-greet", "Invalid Teams authentication"], ["telegram/telegram-greet", "Invalid Telegram authentication"],
        ["whatsapp/whatsapp-greet", "Invalid signature"]] as const) {
        const response = await realFetch(`${base}/channels/${route}`, { method: "POST", headers, body: "{}" });
        expect([route, response.status, await response.json()]).toEqual([route, 401, { error }]);
      }
      // WhatsApp's webhook verification answers with the challenge only for the verify token the file names.
      const challenge = await realFetch(`${base}/channels/whatsapp/whatsapp-greet?hub.mode=subscribe&hub.verify_token=${values.FIXTURE_WHATSAPP_VERIFY_TOKEN}&hub.challenge=4242`);
      expect([challenge.status, await challenge.text()]).toEqual([200, "4242"]);
    } finally {
      stop.abort();
      expect(await running).toBe(0);
    }
    expect(outbound).toEqual([]);
    const output = lines.join("\n");
    for (const value of Object.values(values)) expect(output).not.toContain(value);
  });

  it("maps a real channel validator's refusal at startup to exit 2: a Slack signing secret under 16 characters", async () => {
    const values = { ...credentials(), FIXTURE_SLACK_SIGNING_SECRET: "fifteen-chars!!", FIXTURE_SLACK_BOT_TOKEN: `xoxb-${secret()}` };
    const result = await refused({ slack: [{ deploymentId: "d", entryId: "slack-greet", teamId: "T1", appId: "A1", botUserId: "U1",
      allowedChannels: [], allowedUsers: [], signingSecretRef: { env: "FIXTURE_SLACK_SIGNING_SECRET" }, botTokenRef: { env: "FIXTURE_SLACK_BOT_TOKEN" } }] }, values);
    expect(result.code).toBe(2);
    expect(result.error).toContain("--channels-config: the Slack channel refused an entry: check that");
    expect(result.error).not.toContain("fifteen-chars!!");
  });

  // P3 #3: a managed revision maps a channel's own startup refusal like the plain path: exit 2 with the fields to check.
  it("maps a channel's refusal at managed-revision startup to exit 2 with the same hint as the plain path", { timeout: 60_000 }, async () => {
    const values = { ...credentials(), FIXTURE_SLACK_SIGNING_SECRET: "fifteen-chars!!", FIXTURE_SLACK_BOT_TOKEN: `xoxb-${secret()}` };
    for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value);
    vi.stubEnv("OMEGA_DEPLOY_NAME", "serve-channels-managed");
    vi.stubEnv("OMEGA_DEPLOY_REVISION", "2");
    vi.stubEnv("OMEGA_REVISION_CONTROL_DIGEST", serveTokenDigest(`revision-control-${secret()}`));
    const slack = [{ deploymentId: "d", entryId: "slack-greet", teamId: "T1", appId: "A1", botUserId: "U1",
      allowedChannels: [], allowedUsers: [], signingSecretRef: { env: "FIXTURE_SLACK_SIGNING_SECRET" }, botTokenRef: { env: "FIXTURE_SLACK_BOT_TOKEN" } }];
    const plain = await refused({ slack }, values);
    vi.stubEnv("OMEGA_SERVE_TOKEN", serveTokenDigest(mintServeToken()));
    const store = path.join(path.dirname(configFile("{}")), "serve.sqlite");
    const errors: string[] = [], stop = new AbortController();
    const code = await serveCommand(["--project", FIXTURE, "--port", "0", "--store", store, "--grace-ms", "0", "--channels-config", configFile({ slack }),
      "--revision-mode", "bootstrap", "--revision-control-port", "0", "--revision-admission-generation", "0"],
      { print: () => undefined, printError: line => errors.push(line), stop: stop.signal });
    expect(plain.code).toBe(2);
    expect(code).toBe(2);
    expect(errors.join("\n")).toBe(plain.error);
    expect(errors.join("\n")).toContain("--channels-config: the Slack channel refused an entry: check that");
    expect(errors.join("\n")).not.toContain("fifteen-chars!!");
  });

  it.each([false, true])("accepts telegram indicators: %s and passes it to the telegram option", (indicators) => {
    const parsed = parseServeArgs(["--project", FIXTURE, "--channels-config", configFile({ telegram: [telegramEntry({ indicators })] })], process.cwd(), telegramCredentials());
    expect(parsed.telegram).toEqual([telegramEntry({ indicators })]);
  });

  it("--channels-config accepts telegram allowedUsers and refuses a non-string item", async () => {
    const parsed = parseServeArgs(["--project", FIXTURE, "--channels-config", configFile({ telegram: [telegramEntry({ allowedUsers: ["7", "8"] })] })], process.cwd(), telegramCredentials());
    expect(parsed.telegram).toEqual([telegramEntry({ allowedUsers: ["7", "8"] })]);
    const result = await refused({ telegram: [telegramEntry({ allowedUsers: [7] })] }, telegramCredentials());
    expect(result.code).toBe(2); expect(result.error).toContain("telegram[0].allowedUsers must be an array of strings");
  });

  it.each(["no", 0, null])("refuses a telegram indicators value that is not a boolean (%s) with exit 2, naming the field", async (indicators) => {
    const result = await refused({ telegram: [telegramEntry({ indicators })] }, telegramCredentials());
    expect(result.code).toBe(2); expect(result.error).toContain("telegram[0].indicators, when given, must be true or false");
  });

  it("refuses an unknown top-level key with exit 2", async () => {
    const result = await refused({ gmail: [entry()], discord: [] });
    expect(result.code).toBe(2); expect(result.error).toContain("--channels-config"); expect(result.error).toContain("discord");
  });

  it("refuses an unknown mailbox field with exit 2", async () => {
    const result = await refused({ gmail: [entry({ label: "x" })] });
    expect(result.code).toBe(2); expect(result.error).toContain("gmail[0].label");
  });

  it.each([
    ["clientSecret", { clientSecret: "GOCSPX-inline" }],
    ["refreshToken", { refreshToken: "1//inline" }],
    ["clientIdRef.value", { clientIdRef: { env: "FIXTURE_GMAIL_CLIENT_ID", value: "inline" } }],
    ["clientSecretRef", { clientSecretRef: "GOCSPX-inline" }]
  ])("refuses an inline secret value (%s) with exit 2, never echoing it", async (field, overrides) => {
    const result = await refused({ gmail: [entry(overrides)] });
    expect(result.code).toBe(2); expect(result.error).toContain(`gmail[0].${field}`);
    expect(result.error).not.toMatch(/GOCSPX-inline|1\/\/inline|"inline"/);
  });

  it("refuses a watchTopic that is not a full Pub/Sub topic name with exit 2", async () => {
    const result = await refused({ gmail: [entry({ watchTopic: "gmail-inbox" })] });
    expect(result.code).toBe(2); expect(result.error).toContain("gmail[0].watchTopic"); expect(result.error).toContain("projects/<project-id>/topics/<topic-id>");
  });

  it("refuses two mailboxes with the same entryId with exit 2", async () => {
    const result = await refused({ gmail: [entry(), entry({ address: "other@example.test" })] });
    expect(result.code).toBe(2); expect(result.error).toContain("gmail[1].entryId"); expect(result.error).toContain("greet");
  });

  it("refuses a credential variable that is not set with exit 2, naming the variable", async () => {
    const env = credentials(); delete (env as Record<string, string>).FIXTURE_GMAIL_REFRESH_TOKEN;
    vi.stubEnv("FIXTURE_GMAIL_REFRESH_TOKEN", undefined);
    const result = await refused({ gmail: [entry()] }, env);
    expect(result.code).toBe(2); expect(result.error).toContain("FIXTURE_GMAIL_REFRESH_TOKEN");
  });

  it("refuses a field the Gmail channel's validator rejects with exit 2", async () => {
    const result = await refused({ gmail: [entry({ address: "not an address" })] });
    expect(result.code).toBe(2); expect(result.error).toContain("--channels-config");
  });

  it("refuses a missing file, malformed JSON and a non-array gmail with exit 2", async () => {
    for (const content of ["{not json", JSON.stringify({ gmail: entry() }), JSON.stringify([entry()])]) {
      const result = await refused(content);
      expect(result.code).toBe(2); expect(result.error).toContain("--channels-config");
    }
    const errors: string[] = [];
    const code = await serveCommand(["--project", FIXTURE, "--channels-config", path.join(tmpdir(), `omega-no-such-${secret()}.json`)],
      { print: () => undefined, printError: line => errors.push(line) });
    expect(code).toBe(2); expect(errors.join("\n")).toContain("--channels-config");
  });
});
