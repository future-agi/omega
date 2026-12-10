// `omega serve --channels-config <file>` for Slack, Teams, Telegram and WhatsApp: each kind is read like `gmail` and
// reaches startAgentServer's option of the same name. startAgentServer is replaced here so the exact options are seen;
// serve-command.channels-config.test.ts starts the real server with all five kinds.
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mintServeToken, type AgentServerOptions } from "@omega/agent-server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const started = vi.hoisted(() => ({ options: [] as unknown[], refusal: undefined as Error | undefined }));
vi.mock("@omega/agent-server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@omega/agent-server")>();
  return {
    ...actual,
    startAgentServer: async (options: unknown) => {
      started.options.push(options);
      throw started.refusal ?? new Error("fixture: startAgentServer stops here");
    }
  };
});
vi.mock("@omega/gateway", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@omega/gateway")>();
  return { ...actual, createGmailWatch: vi.fn(actual.createGmailWatch) };
});
const { createGmailWatch } = await import("@omega/gateway");
const { parseServeArgs, serveCommand } = await import("./serve-command.js");

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const secret = () => randomBytes(24).toString("hex");

const ENTRIES = {
  gmail: () => ({
    deploymentId: "dep", entryId: "mail", address: "agent@example.test", pushAudience: "https://deployment.example/channels/gmail/mail",
    pushServiceAccount: "push@fixture.iam.gserviceaccount.com", allowedSenders: ["ada@example.test"],
    clientIdRef: { env: "FIXTURE_GMAIL_CLIENT_ID" }, clientSecretRef: { env: "FIXTURE_GMAIL_CLIENT_SECRET" }, refreshTokenRef: { env: "FIXTURE_GMAIL_REFRESH_TOKEN" }
  }),
  slack: () => ({
    deploymentId: "dep", entryId: "slack-greet", teamId: "T0001", appId: "A0001", botUserId: "U0BOT",
    allowedChannels: ["C0001"], allowedUsers: ["U0001", "U0002"], allowDirectMessages: true, approvers: ["U0001"],
    signingSecretRef: { env: "FIXTURE_SLACK_SIGNING_SECRET" }, botTokenRef: { env: "FIXTURE_SLACK_BOT_TOKEN" }
  }),
  teams: () => ({
    deploymentId: "dep", entryId: "teams-greet", appId: "00000000-0000-0000-0000-000000000001", tenantId: "contoso.onmicrosoft.com",
    allowedTenants: ["tenant-1"], allowedUsers: ["29:user-1"], approvers: [],
    appPasswordRef: { env: "FIXTURE_TEAMS_APP_PASSWORD" }
  }),
  telegram: () => ({
    deploymentId: "dep", entryId: "telegram-greet", allowedChats: ["12345", "-100200"],
    botTokenRef: { env: "FIXTURE_TELEGRAM_BOT_TOKEN" }, secretTokenRef: { env: "FIXTURE_TELEGRAM_SECRET_TOKEN" }
  }),
  whatsapp: () => ({
    deploymentId: "dep", entryId: "whatsapp-greet", phoneNumberId: "1098765432", allowedNumbers: ["15550001111"], approvers: ["15550001111"],
    verifyTokenRef: { env: "FIXTURE_WHATSAPP_VERIFY_TOKEN" }, appSecretRef: { env: "FIXTURE_WHATSAPP_APP_SECRET" },
    accessTokenRef: { env: "FIXTURE_WHATSAPP_ACCESS_TOKEN" }
  })
} as const;
type Kind = keyof typeof ENTRIES;
const KINDS = Object.keys(ENTRIES) as Kind[];
const NEW_KINDS: Kind[] = ["slack", "teams", "telegram", "whatsapp"];
const credentials = (): Record<string, string> => ({
  FIXTURE_GMAIL_CLIENT_ID: secret(), FIXTURE_GMAIL_CLIENT_SECRET: secret(), FIXTURE_GMAIL_REFRESH_TOKEN: secret(),
  FIXTURE_SLACK_SIGNING_SECRET: secret(), FIXTURE_SLACK_BOT_TOKEN: `xoxb-${secret()}`, FIXTURE_TEAMS_APP_PASSWORD: secret(),
  FIXTURE_TELEGRAM_BOT_TOKEN: `123456789:${secret()}`, FIXTURE_TELEGRAM_SECRET_TOKEN: secret(),
  FIXTURE_WHATSAPP_VERIFY_TOKEN: secret(), FIXTURE_WHATSAPP_APP_SECRET: secret(), FIXTURE_WHATSAPP_ACCESS_TOKEN: secret()
});
// A field each kind's validator in agent-server would refuse, though the file's shape is right.
const CHANNEL_REFUSALS: Record<Exclude<Kind, "gmail">, string> = {
  slack: "Slack channel operation failed", teams: "Teams channel operation failed",
  telegram: "Telegram channel operation failed", whatsapp: "WhatsApp channel operation failed"
};

const dirs: string[] = [];
beforeEach(() => { vi.mocked(createGmailWatch).mockClear(); started.options.length = 0; started.refusal = undefined; });
afterEach(() => { vi.unstubAllEnvs(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function configFile(content: unknown): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-serve-channels-all-")); dirs.push(dir);
  const file = path.join(dir, "channels.json");
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
  return file;
}
async function serve(content: unknown, env: Record<string, string> = credentials()) {
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  vi.stubEnv("OMEGA_SERVE_TOKEN", mintServeToken());
  const errors: string[] = [], printed: string[] = [];
  const store = path.join(path.dirname(configFile("{}")), "serve.sqlite");
  let code: number | undefined, thrown: unknown;
  try {
    code = await serveCommand(["--project", FIXTURE, "--port", "0", "--store", store, "--channels-config", configFile(content)],
      { print: line => printed.push(line), printError: line => errors.push(line) });
  } catch (error) { thrown = error; }
  return { code, thrown, error: errors.join("\n"), printed, env };
}
const withEntry = (kind: Kind, overrides: Record<string, unknown> = {}) => ({ [kind]: [{ ...ENTRIES[kind](), ...overrides }] });

describe("omega serve --channels-config: Slack, Teams, Telegram and WhatsApp", () => {
  it.each(NEW_KINDS)("reads one %s entry into the option of the same name, field for field", (kind) => {
    const parsed = parseServeArgs(["--project", FIXTURE, "--channels-config", configFile(withEntry(kind))], process.cwd(), credentials());
    expect((parsed as unknown as Record<string, unknown>)[kind]).toEqual([ENTRIES[kind]()]);
    for (const other of KINDS) if (other !== kind) expect(Object.hasOwn(parsed, other)).toBe(false);
  });

  it.each(NEW_KINDS)("passes one %s entry to startAgentServer with the right options", async (kind) => {
    const result = await serve(withEntry(kind));
    expect(result.thrown).toBeInstanceOf(Error);
    expect(started.options).toHaveLength(1);
    const options = started.options[0] as AgentServerOptions & Record<string, unknown>;
    expect(options[kind]).toEqual([ENTRIES[kind]()]);
    for (const other of KINDS) if (other !== kind) expect(Object.hasOwn(options, other)).toBe(false);
    // The options carry variable names only; no credential value reaches them or the output.
    const seen = JSON.stringify(options[kind]) + result.error + result.printed.join("\n");
    for (const value of Object.values(result.env)) expect(seen).not.toContain(value);
  });

  it.each([
    ["slack", { indicators: false, indicatorReaction: "hourglass_flowing_sand", assistantThreads: true }],
    ["teams", { indicators: false }], ["whatsapp", { indicators: false }]
  ] as const)("passes the working-indicator keys of a %s entry to startAgentServer unchanged", async (kind, extra) => {
    const result = await serve(withEntry(kind, extra));
    expect(result.thrown).toBeInstanceOf(Error);
    const options = started.options[0] as AgentServerOptions & Record<string, unknown>;
    expect(options[kind]).toEqual([{ ...ENTRIES[kind](), ...extra }]);
  });

  it.each([
    ["slack", "indicators", "yes"], ["slack", "assistantThreads", 1], ["slack", "indicatorReaction", 7],
    ["teams", "indicators", "no"], ["whatsapp", "indicators", 0]
  ] as const)("refuses a %s working-indicator key of the wrong type (%s) with exit 2, naming it", async (kind, field, value) => {
    const result = await serve(withEntry(kind, { [field]: value }));
    expect(result.code).toBe(2); expect(result.error).toContain(`${kind}[0].${field}`);
    expect(started.options).toHaveLength(0);
  });

  it.each([
    ["gmail", "plain"], ["slack", "markdown"], ["slack", "plain"], ["telegram", "plain"], ["whatsapp", "markdown"]
  ] as const)("passes format of a %s entry (%s) to startAgentServer unchanged", async (kind, format) => {
    const result = await serve(withEntry(kind, { format }));
    expect(result.thrown).toBeInstanceOf(Error);
    const options = started.options[0] as AgentServerOptions & Record<string, unknown>;
    expect(options[kind]).toEqual([{ ...ENTRIES[kind](), format }]);
  });

  it.each([
    ["gmail", "html"], ["slack", "html"], ["telegram", "HTML"], ["whatsapp", "rich"]
  ] as const)("refuses a %s format other than markdown or plain (%s) with exit 2, naming it", async (kind, value) => {
    const result = await serve(withEntry(kind, { format: value }));
    expect(result.code).toBe(2); expect(result.error).toContain(`${kind}[0].format must be "markdown" or "plain"`);
    expect(started.options).toHaveLength(0);
  });

  it("passes a file with all five channels to startAgentServer, each under its own option", async () => {
    const file = Object.fromEntries(KINDS.map(kind => [kind, [ENTRIES[kind]()]]));
    const parsed = parseServeArgs(["--project", FIXTURE, "--channels-config", configFile(file)], process.cwd(), credentials());
    for (const kind of KINDS) expect((parsed as unknown as Record<string, unknown>)[kind]).toEqual([ENTRIES[kind]()]);
    await serve(file);
    const options = started.options[0] as AgentServerOptions & Record<string, unknown>;
    for (const kind of KINDS) expect(options[kind]).toEqual([ENTRIES[kind]()]);
  });

  it("takes several entries of one kind in file order", () => {
    const parsed = parseServeArgs(["--project", FIXTURE, "--channels-config", configFile({
      telegram: [ENTRIES.telegram(), { ...ENTRIES.telegram(), entryId: "telegram-two" }]
    })], process.cwd(), credentials());
    expect(parsed.telegram?.map(entry => entry.entryId)).toEqual(["telegram-greet", "telegram-two"]);
  });

  it.each(NEW_KINDS)("refuses an unknown %s field with exit 2, naming it", async (kind) => {
    const result = await serve(withEntry(kind, { label: "x" }));
    expect(result.code).toBe(2); expect(result.error).toContain(`--channels-config: ${kind}[0].label is not a`);
    expect(started.options).toHaveLength(0);
  });

  it("refuses apiBaseUrl: a file never redirects where the Slack bot token goes", async () => {
    const result = await serve(withEntry("slack", { apiBaseUrl: "https://attacker.example/api/" }));
    expect(result.code).toBe(2); expect(result.error).toContain("slack[0].apiBaseUrl");
    expect(result.error).not.toContain("attacker.example");
  });

  it.each([
    ["slack", "signingSecret", "slack-inline-value"], ["slack", "botToken", "xoxb-inline-value"],
    ["teams", "appPassword", "teams-inline-value"], ["telegram", "botToken", "1:telegram-inline-value"],
    ["telegram", "secretToken", "telegram-inline-secret"], ["whatsapp", "accessToken", "EAAG-inline-value"],
    ["whatsapp", "appSecret", "whatsapp-inline-value"], ["whatsapp", "verifyToken", "verify-inline-value"]
  ] as const)("refuses an inline %s secret (%s) with exit 2, never echoing it", async (kind, field, value) => {
    const result = await serve(withEntry(kind, { [field]: value }));
    expect(result.code).toBe(2); expect(result.error).toContain(`${kind}[0].${field} looks like an inline secret`);
    expect(result.error).not.toContain(value);
  });

  it.each([
    ["slack", "botTokenRef", "xoxb-inline-value"], ["teams", "appPasswordRef", "teams-inline-value"],
    ["telegram", "secretTokenRef", "telegram-inline-secret"], ["whatsapp", "appSecretRef", "whatsapp-inline-value"]
  ] as const)("refuses a %s credential ref (%s) given as a value, never echoing it", async (kind, field, value) => {
    for (const wrong of [value, { env: "FIXTURE_X", value }]) {
      const result = await serve(withEntry(kind, { [field]: wrong }));
      expect(result.code).toBe(2); expect(result.error).toContain(`${kind}[0].${field}`);
      expect(result.error).not.toContain(value);
    }
  });

  it.each([
    ["slack", "signingSecretRef", "FIXTURE_SLACK_SIGNING_SECRET"], ["teams", "appPasswordRef", "FIXTURE_TEAMS_APP_PASSWORD"],
    ["telegram", "botTokenRef", "FIXTURE_TELEGRAM_BOT_TOKEN"], ["whatsapp", "verifyTokenRef", "FIXTURE_WHATSAPP_VERIFY_TOKEN"]
  ] as const)("refuses a %s credential variable that is not set (%s) with exit 2, naming the variable", async (kind, field, name) => {
    const env = credentials(); delete env[name];
    vi.stubEnv(name, undefined);
    const result = await serve(withEntry(kind), env);
    expect(result.code).toBe(2); expect(result.error).toContain(`${kind}[0].${field}.env names ${name}, which is not set`);
  });

  it.each([
    ["slack", "teamId", 7], ["slack", "allowedUsers", "U0001"], ["slack", "allowDirectMessages", "yes"], ["slack", "approvers", [1]],
    ["teams", "appId", ""], ["teams", "allowedTenants", [null]], ["teams", "tenantId", 3],
    ["telegram", "allowedChats", [12345]], ["telegram", "deploymentId", null],
    ["whatsapp", "phoneNumberId", 1098765432], ["whatsapp", "allowedNumbers", undefined], ["whatsapp", "approvers", "15550001111"]
  ] as const)("refuses a %s field of the wrong type (%s) with exit 2, naming it", async (kind, field, value) => {
    const entry: Record<string, unknown> = { ...ENTRIES[kind]() };
    if (value === undefined) delete entry[field]; else entry[field] = value;
    const result = await serve({ [kind]: [entry] });
    expect(result.code).toBe(2); expect(result.error).toContain(`${kind}[0].${field}`);
  });

  it("reads an optional Slack allowedBots list, and refuses one that is not an array of strings as it refuses allowedUsers", async () => {
    const parsed = parseServeArgs(["--project", FIXTURE, "--channels-config", configFile(withEntry("slack", { allowedBots: ["B0001", "B0002"] }))],
      process.cwd(), credentials());
    expect((parsed as unknown as { slack: unknown }).slack).toEqual([{ ...ENTRIES.slack(), allowedBots: ["B0001", "B0002"] }]);
    for (const value of ["B0001", [1], [null], { 0: "B0001" }, null, true]) {
      const users = await serve(withEntry("slack", { allowedUsers: value }));
      const bots = await serve(withEntry("slack", { allowedBots: value }));
      expect([users.code, bots.code]).toEqual([2, 2]);
      const line = (error: string, field: string) => error.split("\n").find(text => text.includes(`slack[0].${field}`));
      expect(line(users.error, "allowedUsers")).toContain("slack[0].allowedUsers must be an array of strings");
      expect(line(bots.error, "allowedBots")).toBe(line(users.error, "allowedUsers")!.replace("slack[0].allowedUsers", "slack[0].allowedBots"));
    }
    expect(started.options).toHaveLength(0);
  });

  it("refuses an empty bot id in a Slack allowedBots list with exit 2, naming the field", async () => {
    for (const allowedBots of [[""], ["B0001", ""]]) {
      const result = await serve(withEntry("slack", { allowedBots }));
      expect(result.code).toBe(2); expect(result.error).toContain("slack[0].allowedBots must hold non-empty bot ids");
    }
    expect(started.options).toHaveLength(0);
  });

  it.each([
    ["slack", "botTokenRef"], ["teams", "appPasswordRef"], ["telegram", "secretTokenRef"], ["whatsapp", "accessTokenRef"]
  ] as const)("refuses a %s ref (%s) whose env is not a variable name, or names an empty variable, with exit 2", async (kind, field) => {
    for (const env of ["", "1BAD", "BAD-NAME", 7]) {
      const result = await serve(withEntry(kind, { [field]: { env } }));
      expect(result.code).toBe(2); expect(result.error).toContain(`${kind}[0].${field}.env must be an environment variable name`);
    }
    const values = credentials(), name = (ENTRIES[kind]() as unknown as Record<string, { env: string }>)[field]!.env;
    values[name] = "";
    const result = await serve(withEntry(kind), values);
    expect(result.code).toBe(2); expect(result.error).toContain(`${kind}[0].${field}.env names ${name}, which is not set`);
  });

  it("refuses allowedServiceHosts: a file never widens where the Teams bot's access token goes (lens #5807 P2)", async () => {
    for (const hosts of [["*.com"], ["attacker.example"], ["smba.trafficmanager.net"]]) {
      const result = await serve(withEntry("teams", { allowedServiceHosts: hosts }));
      expect(result.code).toBe(2); expect(result.error).toContain("teams[0].allowedServiceHosts is not a Teams channel field");
      expect(result.error).not.toContain("attacker.example");
    }
    expect(started.options).toHaveLength(0);
  });

  // Node passes NODE_V8_COVERAGE to every child process, so a credential there would reach the project worker (lens #5807 P2).
  it.each([
    ["gmail", "clientSecretRef"], ["slack", "botTokenRef"], ["teams", "appPasswordRef"], ["telegram", "secretTokenRef"], ["whatsapp", "accessTokenRef"]
  ] as const)("refuses a %s ref naming NODE_V8_COVERAGE (%s), naming the field", async (kind, ref) => {
    for (const env of ["NODE_V8_COVERAGE", "node_v8_coverage"]) {
      const result = await serve(withEntry(kind, { [ref]: { env } }), { ...credentials(), [env]: secret() });
      expect(result.code).toBe(2); expect(result.error).toContain(`${kind}[0].${ref}.env names ${env}, which Node.js passes to every child process`);
    }
    expect(started.options).toHaveLength(0);
  });

  // P3 #1: the scrub deletes a named variable from the project environment, so a ref to PATH, HOME, NODE_* or OMEGA_* would
  // also send that value to the platform (OMEGA_SERVE_TOKEN is the deployment bearer).
  it.each([
    ["slack", "botTokenRef"], ["gmail", "refreshTokenRef"], ["teams", "appPasswordRef"], ["telegram", "botTokenRef"], ["whatsapp", "verifyTokenRef"]
  ] as const)("refuses a %s ref (%s) naming PATH, home, NODE_OPTIONS, node_foo or OMEGA_SERVE_TOKEN, naming the field and never the value", async (kind, ref) => {
    for (const name of ["PATH", "home", "NODE_OPTIONS", "node_foo", "OMEGA_SERVE_TOKEN", "Omega_Anything"]) {
      const value = `value-of-${secret()}`;
      const result = await serve(withEntry(kind, { [ref]: { env: name } }), { ...credentials(), [name]: value });
      expect(result.code, name).toBe(2); expect(result.error, name).toContain(`${kind}[0].${ref}.env names ${name}`);
      expect(result.error).not.toContain(value);
    }
    expect(started.options).toHaveLength(0);
  });

  it("still accepts an ordinary variable name such as SLACK_BOT_TOKEN_A", async () => {
    const env = { ...credentials(), SLACK_BOT_TOKEN_A: `xoxb-${secret()}` };
    const result = await serve(withEntry("slack", { botTokenRef: { env: "SLACK_BOT_TOKEN_A" } }), env);
    expect(result.thrown).toBeInstanceOf(Error); // reaches the stubbed startAgentServer
    expect(started.options).toHaveLength(1);
  });

  // P3 #4: a config path that is not a small regular file is refused before anything is read.
  async function refusedFile(target: string) {
    for (const [name, value] of Object.entries(credentials())) vi.stubEnv(name, value);
    vi.stubEnv("OMEGA_SERVE_TOKEN", mintServeToken());
    const errors: string[] = [];
    const code = await serveCommand(["--project", FIXTURE, "--port", "0", "--channels-config", target], { print: () => undefined, printError: line => errors.push(line) });
    return { code, error: errors.join("\n") };
  }
  it("refuses a directory with exit 2: cannot read, no content echoed", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-serve-channels-kinds-")); dirs.push(dir);
    const result = await refusedFile(dir);
    expect(result.code).toBe(2); expect(result.error).toContain(`--channels-config: cannot read ${dir}`);
  });
  it("refuses a file over 1 MiB with exit 2: cannot read, no content echoed", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-serve-channels-kinds-")); dirs.push(dir);
    const big = path.join(dir, "big.json");
    writeFileSync(big, JSON.stringify({ slack: [ENTRIES.slack()], pad: "x".repeat(1024 * 1024) }));
    const result = await refusedFile(big);
    expect(result.code).toBe(2); expect(result.error).toContain(`--channels-config: cannot read ${big}`);
    expect(result.error).not.toContain("xxxx");
    expect(started.options).toHaveLength(0);
  });
  // A blocking read of a FIFO never returns (on BASE this test hangs the worker instead of failing): statSync must come first.
  it("refuses a FIFO with exit 2 without opening it", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "omega-serve-channels-kinds-")); dirs.push(dir);
    const fifo = path.join(dir, "channels.fifo");
    execFileSync("mkfifo", [fifo]);
    const result = await refusedFile(fifo);
    expect(result.code).toBe(2); expect(result.error).toContain(`--channels-config: cannot read ${fifo}`);
  });

  it("accepts a file of exactly 1 MiB", () => {
    const body = JSON.stringify({ slack: [ENTRIES.slack()] });
    const file = configFile(body + " ".repeat(1024 * 1024 - body.length));
    expect(statSync(file).size).toBe(1024 * 1024);
    expect(parseServeArgs(["--project", FIXTURE, "--channels-config", file], process.cwd(), credentials()).slack).toHaveLength(1);
  });

  // P3 #6: the topic is checked by a pure validator: no watch, so no fetch and no timer, is created.
  it("refuses an invalid watchTopic with exit 2 and creates no fetch or timer", async () => {
    const fetchSpy = vi.fn(), timers = vi.spyOn(globalThis, "setTimeout");
    vi.stubGlobal("fetch", fetchSpy);
    const before = timers.mock.calls.length;
    const result = await serve(withEntry("gmail", { watchTopic: "gmail-inbox" }));
    expect(result.code).toBe(2); expect(result.error).toContain("gmail[0].watchTopic"); expect(result.error).toContain("projects/<project-id>/topics/<topic-id>");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(timers.mock.calls.length).toBe(before);
    expect(vi.mocked(createGmailWatch)).not.toHaveBeenCalled();
  });

  // P3 #7: `auth` is a secret-looking part only as a whole word part, or as `authorization`.
  it("calls an unknown key `author` not a field, and still calls authToken an inline secret", async () => {
    let result = await serve(withEntry("slack", { author: "x" }));
    expect(result.code).toBe(2); expect(result.error).toContain("slack[0].author is not a Slack channel field");
    expect(result.error).not.toContain("inline secret");
    for (const key of ["authToken", "auth", "x-auth", "my_auth_key", "authorization", "Authorization"]) {
      result = await serve(withEntry("slack", { [key]: "v" }));
      expect(result.error, key).toContain(`slack[0].${key} looks like an inline secret`);
    }
    for (const key of ["authority", "coauthor", "authors"]) {
      result = await serve(withEntry("slack", { [key]: "v" }));
      expect(result.error, key).toContain(`slack[0].${key} is not a Slack channel field`);
    }
  });

  it("refuses `{ \"slack\": [] }` as an empty array and a __proto__ key in an entry or a ref by name", async () => {
    let result = await serve({ slack: [] });
    expect(result.code).toBe(2); expect(result.error).toContain("slack must be a non-empty array");
    const entryText = JSON.stringify(ENTRIES.slack()).slice(0, -1) + ',"__proto__":{"x":1}}';
    result = await serve(`{"slack":[${entryText}]}`);
    expect(result.code).toBe(2); expect(result.error).toContain("slack[0].__proto__");
    const refText = JSON.stringify(ENTRIES.slack()).replace('{"env":"FIXTURE_SLACK_BOT_TOKEN"}', '{"env":"FIXTURE_SLACK_BOT_TOKEN","__proto__":{"x":1}}');
    result = await serve(`{"slack":[${refText}]}`);
    expect(result.code).toBe(2); expect(result.error).toContain("slack[0].botTokenRef.__proto__");
  });

  it.each(NEW_KINDS)("refuses a missing %s credential ref with exit 2", async (kind) => {
    const entry: Record<string, unknown> = { ...ENTRIES[kind]() };
    const ref = Object.keys(entry).find(key => key.endsWith("Ref"))!;
    delete entry[ref];
    const result = await serve({ [kind]: [entry] });
    expect(result.code).toBe(2); expect(result.error).toContain(`${kind}[0].${ref} is required`);
  });

  it.each(NEW_KINDS)("refuses an empty or non-array %s with exit 2", async (kind) => {
    for (const value of [[], ENTRIES[kind](), null]) {
      const result = await serve({ [kind]: value });
      expect(result.code).toBe(2); expect(result.error).toContain(`--channels-config: ${kind} must be a non-empty array`);
    }
  });

  it("refuses an entryId used twice within one kind or across kinds, naming both", async () => {
    let result = await serve({ whatsapp: [ENTRIES.whatsapp(), { ...ENTRIES.whatsapp(), phoneNumberId: "1098765433" }] });
    expect(result.code).toBe(2); expect(result.error).toContain('whatsapp[1].entryId "whatsapp-greet" is already used by whatsapp[0]');
    result = await serve({ slack: [ENTRIES.slack()], telegram: [{ ...ENTRIES.telegram(), entryId: "slack-greet" }] });
    expect(result.code).toBe(2); expect(result.error).toContain('telegram[0].entryId "slack-greet" is already used by slack[0]');
    result = await serve({ gmail: [ENTRIES.gmail()], teams: [{ ...ENTRIES.teams(), entryId: "mail" }] });
    expect(result.code).toBe(2); expect(result.error).toContain('teams[0].entryId "mail" is already used by gmail[0]');
    expect(started.options).toHaveLength(0);
  });

  it("refuses a file that names no channel, and still refuses an unknown top-level key", async () => {
    let result = await serve({});
    expect(result.code).toBe(2); expect(result.error).toContain("configures no channel");
    result = await serve({ ...withEntry("slack"), discord: [] });
    expect(result.code).toBe(2); expect(result.error).toContain('unknown key "discord"');
    for (const kind of KINDS) expect(result.error).toContain(`"${kind}"`);
  });

  it("reads own properties only: a __proto__ key in the file is an unknown key, not a prototype", async () => {
    const result = await serve(`{ "slack": ${JSON.stringify([ENTRIES.slack()])}, "__proto__": { "teams": [] } }`);
    expect(result.code).toBe(2); expect(result.error).toContain('unknown key "__proto__"');
  });

  it.each(NEW_KINDS)("turns the %s channel's own refusal at startup into exit 2 with the fields to check", async (kind) => {
    started.refusal = new Error(CHANNEL_REFUSALS[kind as Exclude<Kind, "gmail">]);
    const result = await serve(withEntry(kind));
    expect(result.thrown).toBeUndefined();
    expect(result.code).toBe(2);
    expect(result.error).toMatch(new RegExp(`^--channels-config: the ${{ gmail: "Gmail", slack: "Slack", teams: "Teams", telegram: "Telegram", whatsapp: "WhatsApp" }[kind]} channel refused an entry: check `));
    expect(result.error).toContain("entryId");
  });

  it("does not map a channel's refusal when that channel is not in the file", async () => {
    started.refusal = new Error("Slack channel operation failed");
    const result = await serve(withEntry("telegram"));
    expect(result.thrown).toBe(started.refusal);
  });
});
