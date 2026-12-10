import { checkServeChannels, formatChannelChecks } from "./channels-check.js";
import { OmegaCliUsageError } from "./cli-strict-flags.js";
import { ownField, regExpTest } from "./own-fields.js";
import { readServeChannelsConfig } from "./serve-channels-config.js";
import { TELEGRAM_APPROVALS_ALLOWED_UPDATES } from "@omega/agent-server";
import { gmailPushManifest, slackAppManifest, teamsAppManifest, teamsMessagingEndpoint, whatsappWebhookManifest } from "@omega/gateway";

const USAGE = `Usage:
  omega channels manifest slack --base-url <https url> --entry <entryId> --name <display name> [--description <text>] [--no-dms] [--no-approvals]
  omega channels manifest teams --base-url <https url> --entry <entryId> --name <name> --app-id <GUID> --developer-name <name> --developer-url <https url> --privacy-url <https url> --terms-url <https url> [--description <text>] [--version x.y.z] [--scope personal|team|groupChat ...]
  omega channels manifest whatsapp --url <https webhook url> --verify-token-env <NAME> [--json]
  omega channels manifest gmail --url <https push url> --topic <projects/P/topics/T> --push-service-account <email> [--audience <value>] [--json]
  omega channels setup telegram --url <https webhook url> --token-env <NAME> --secret-env <NAME> [--json]
  omega channels check --channels-config <file> [--json]
  omega channels --help
`;

const TELEGRAM_API = "https://api.telegram.org";
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
// Node passes this variable to every child process, so a credential may not be read from it.
const RESERVED_ENV = ["NODE_V8_COVERAGE"];

/** Parses `--flag value` pairs (and bare `--json`) against an allowed set; a repeat, an unknown flag or a missing value is a usage error. */
function pairs(args: readonly string[], allowed: readonly string[]): Map<string, string> {
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index] ?? "";
    if (flag !== "--json" && !allowed.includes(flag)) throw new TypeError(`Unknown flag: ${flag}`);
    if (values.has(flag)) throw new TypeError(`Flag ${flag} may only be provided once`);
    if (flag === "--json") { values.set(flag, ""); continue; }
    const value = args[++index];
    if (value === undefined || value.startsWith("--") || value.trim() === "") throw new TypeError(`Missing value for ${flag}`);
    values.set(flag, value);
  }
  return values;
}

function webhookUrl(value: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new TypeError("--url must be an absolute HTTPS URL"); }
  if (url.protocol !== "https:" || !/^https:\/\//i.test(value) || /[\s\\]/.test(value) ||
    url.username !== "" || url.password !== "" || value.includes("?") || value.includes("#")) {
    throw new TypeError("--url must be an absolute HTTPS URL without query, fragment or credentials");
  }
  return url;
}

/** The value of the environment variable a flag names; refuses a bad name, a reserved name, a missing or an empty variable, never echoing a value. */
function fromEnv(flag: string, name: string, env: Readonly<Record<string, string | undefined>>): string {
  if (!regExpTest(ENV_NAME, name) || RESERVED_ENV.includes(name.toUpperCase())) throw new TypeError(`${flag} must name an environment variable`);
  const value = Object.hasOwn(env, name) ? env[name] : undefined;
  if (value === undefined || value === "") throw new TypeError(`Environment variable ${name} (${flag}) is not set or is empty`);
  return value;
}

type ChannelsIo = {
  stdout?: (s: string) => void; stderr?: (s: string) => void; env?: Readonly<Record<string, string | undefined>>; telegramApiBase?: string;
  /** The transport `check` uses for its identity calls; offline tests pass a fake. */
  fetch?: typeof fetch;
};

/**
 * `check --channels-config <file> [--json]`: reads the file with omega serve's own reader (a refusal is a usage error, exit
 * 2), then makes one read-only identity call per entry. Exit 0 when no entry failed, 1 when any did.
 */
async function channelsCheck(args: readonly string[], io: Required<Pick<ChannelsIo, "stdout">> & ChannelsIo): Promise<number> {
  const values = pairs(args, ["--channels-config"]);
  const file = values.get("--channels-config");
  if (file === undefined) throw new TypeError("Missing required flag: --channels-config");
  const env = ownField(io, "env") ?? process.env;
  const config = readServeChannelsConfig(file, env);
  const results = await checkServeChannels(config, env, ownField(io, "fetch") ?? globalThis.fetch);
  io.stdout(formatChannelChecks(results, values.has("--json"), file));
  return results.some((result) => result.status === "failed") ? 1 : 0;
}

async function telegramSetup(args: readonly string[], io: Required<Pick<ChannelsIo, "stdout" | "stderr">> & ChannelsIo): Promise<number> {
  const values = pairs(args, ["--url", "--token-env", "--secret-env"]);
  const need = (flag: string): string => {
    const value = values.get(flag);
    if (value === undefined) throw new TypeError(`Missing required flag: ${flag}`);
    return value;
  };
  webhookUrl(need("--url"));
  const env = io.env ?? process.env;
  const token = fromEnv("--token-env", need("--token-env"), env);
  const secret = fromEnv("--secret-env", need("--secret-env"), env);
  const base = io.telegramApiBase ?? TELEGRAM_API;
  const call = async (method: string, init?: RequestInit): Promise<Record<string, unknown> | undefined> => {
    // Neither a transport error nor Telegram's own description is printed: either can carry the token or user content.
    try {
      const response = await fetch(`${base}/bot${token}/${method}`, init);
      const body: unknown = await response.json();
      return body !== null && typeof body === "object" ? body as Record<string, unknown> : undefined;
    } catch { return undefined; }
  };
  const field = (value: Record<string, unknown> | undefined, key: string): unknown => value !== undefined && Object.hasOwn(value, key) ? value[key] : undefined;
  const set = await call("setWebhook", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ url: need("--url"), secret_token: secret, allowed_updates: [...TELEGRAM_APPROVALS_ALLOWED_UPDATES], drop_pending_updates: false })
  });
  if (field(set, "ok") !== true) {
    const code = field(set, "error_code");
    io.stderr(`omega channels: Telegram did not accept setWebhook${typeof code === "number" ? ` (error code ${String(code)})` : ""}\n`);
    return 1;
  }
  const infoReply = await call("getWebhookInfo");
  const info = field(infoReply, "ok") === true ? field(infoReply, "result") : undefined;
  if (info === null || typeof info !== "object") {
    io.stderr("omega channels: Telegram did not answer getWebhookInfo\n");
    return 1;
  }
  const record = info as Record<string, unknown>;
  const reported = field(record, "url");
  let host: string | null = null, path: string | null = null;
  if (typeof reported === "string") { try { const url = new URL(reported); host = url.host; path = url.pathname; } catch { /* reported as null */ } }
  const pending = field(record, "pending_update_count");
  const errorDate = field(record, "last_error_date");
  const result = {
    host, path, matches: reported === need("--url"),
    pendingUpdates: typeof pending === "number" ? pending : 0,
    lastErrorDate: typeof errorDate === "number" && Number.isFinite(errorDate) ? new Date(errorDate * 1000).toISOString() : null
  };
  if (values.has("--json")) io.stdout(`${JSON.stringify(result, null, 2)}\n`);
  else {
    io.stdout([
      `Webhook: ${result.host ?? "none"}${result.path ?? ""} (${result.matches ? "matches the requested URL" : "does not match the requested URL"})`,
      `Pending updates: ${String(result.pendingUpdates)}`,
      `Last error: ${result.lastErrorDate ?? "none"}`, ""
    ].join("\n"));
  }
  return result.matches ? 0 : 1;
}

function whatsappManifestCommand(args: readonly string[], io: Required<Pick<ChannelsIo, "stdout">>): number {
  const values = pairs(args, ["--url", "--verify-token-env"]);
  const need = (flag: string): string => {
    const value = values.get(flag);
    if (value === undefined) throw new TypeError(`Missing required flag: ${flag}`);
    return value;
  };
  const manifest = whatsappWebhookManifest({ url: need("--url"), verifyTokenEnv: need("--verify-token-env") }) as {
    callbackUrl: string; verifyTokenEnv: string; webhookFields: string[];
  };
  if (values.has("--json")) io.stdout(`${JSON.stringify(manifest, null, 2)}\n`);
  else {
    io.stdout([
      "In the Meta app dashboard (WhatsApp > Configuration > Webhook):",
      `  Callback URL: ${manifest.callbackUrl}`,
      `  Verify token: the value of ${manifest.verifyTokenEnv} (set it in the environment; it is never printed)`,
      `  Subscribe to webhook fields: ${manifest.webhookFields.join(", ")}`,
      "For omega serve, the whatsapp entry of --channels-config needs deploymentId, entryId, phoneNumberId, allowedNumbers,",
      `  verifyTokenRef ({ "env": "${manifest.verifyTokenEnv}" }), appSecretRef and accessTokenRef (each { "env": <variable name> }).`, ""
    ].join("\n"));
  }
  return 0;
}

// A word the shell reads as itself; anything else is printed single-quoted.
const SHELL_PLAIN = /^[A-Za-z0-9@%+=:,./_-]+$/;
const shellWord = (value: string): string => regExpTest(SHELL_PLAIN, value) ? value : `'${value.replaceAll("'", "'\\''")}'`;

function gmailManifestCommand(args: readonly string[], io: Required<Pick<ChannelsIo, "stdout">>): number {
  const values = pairs(args, ["--url", "--topic", "--push-service-account", "--audience"]);
  const need = (flag: string): string => {
    const value = values.get(flag);
    if (value === undefined) throw new TypeError(`Missing required flag: ${flag}`);
    return value;
  };
  const audience = values.get("--audience");
  const manifest = gmailPushManifest({
    url: need("--url"), topic: need("--topic"), pushServiceAccount: need("--push-service-account"),
    ...(audience !== undefined ? { audience } : {})
  }) as {
    watchTopic: string;
    publisherGrant: { topic: string; member: string; role: string };
    pushSubscription: { name: string; topic: string; pushEndpoint: string; oidcToken: { serviceAccountEmail: string; audience: string } };
    serveOptions: { channelsConfig: string; entry: Record<string, unknown> };
  };
  if (values.has("--json")) io.stdout(`${JSON.stringify(manifest, null, 2)}\n`);
  else {
    const grant = manifest.publisherGrant, subscription = manifest.pushSubscription;
    io.stdout([
      "In Google Cloud (gcloud, once per mailbox; Gmail publishes to the topic, Pub/Sub pushes to the server):",
      `  gcloud pubsub topics create ${shellWord(manifest.watchTopic)}`,
      `  gcloud pubsub topics add-iam-policy-binding ${shellWord(grant.topic)} --member=${shellWord(grant.member)} --role=${shellWord(grant.role)}`,
      `  gcloud pubsub subscriptions create ${shellWord(subscription.name)} --topic=${shellWord(subscription.topic)}` +
        ` --push-endpoint=${shellWord(subscription.pushEndpoint)} --push-auth-service-account=${shellWord(subscription.oidcToken.serviceAccountEmail)}` +
        ` --push-auth-token-audience=${shellWord(subscription.oidcToken.audience)}`,
      `Whoever runs the subscription command needs iam.serviceAccounts.actAs on ${subscription.oidcToken.serviceAccountEmail}.`,
      "For omega serve, add this entry to the \"gmail\" array of --channels-config, then set deploymentId, address,",
      "allowedSenders and the three credential variable names (each { \"env\": <variable name> }):",
      JSON.stringify(manifest.serveOptions.entry, null, 2), ""
    ].join("\n"));
  }
  return 0;
}

export async function channelsCommand(
  args: string[],
  io: ChannelsIo = {}
): Promise<number> {
  const stdout = io.stdout ?? ((text: string) => { process.stdout.write(text); });
  const stderr = io.stderr ?? ((text: string) => { process.stderr.write(text); });
  if (args.includes("--help")) {
    stdout(USAGE);
    return 0;
  }
  const platform = args[1];
  if (args[0] === "check") {
    try {
      return await channelsCheck(args.slice(1), { ...io, stdout, stderr });
    } catch (error) {
      if (!(error instanceof TypeError) && !(error instanceof OmegaCliUsageError)) throw error;
      stderr(`omega channels: ${error.message.replace(/[\r\n]+/g, " ")}\n`);
      return 2;
    }
  }
  if ((args[0] === "setup" && platform === "telegram") || (args[0] === "manifest" && (platform === "whatsapp" || platform === "gmail"))) {
    try {
      if (args[0] === "setup") return await telegramSetup(args.slice(2), { ...io, stdout, stderr });
      return platform === "gmail" ? gmailManifestCommand(args.slice(2), { stdout }) : whatsappManifestCommand(args.slice(2), { stdout });
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      stderr(`omega channels: ${error.message.replace(/[\r\n]+/g, " ")}\n`);
      return 2;
    }
  }
  if (args[0] !== "manifest" || (platform !== "slack" && platform !== "teams")) {
    stderr(USAGE);
    return 2;
  }

  try {
    const allowedFlags = new Set([
      "--base-url", "--entry", "--name", "--description",
      ...(platform === "slack"
        ? ["--no-dms", "--no-approvals"]
        : ["--app-id", "--developer-name", "--developer-url", "--privacy-url", "--terms-url", "--version", "--scope"])
    ]);
    const values = new Map<string, string>();
    const scopes: Array<"personal" | "team" | "groupChat"> = [];
    for (let index = 2; index < args.length; index += 1) {
      const flag = args[index] ?? "";
      if (!allowedFlags.has(flag)) throw new TypeError(`Unknown flag: ${flag}`);
      if (values.has(flag)) throw new TypeError(`Flag ${flag} may only be provided once`);
      if (flag === "--no-dms" || flag === "--no-approvals") {
        values.set(flag, "");
        continue;
      }
      const value = args[++index];
      if (value === undefined || value.startsWith("--") || value.trim() === "") {
        throw new TypeError(`Missing value for ${flag}`);
      }
      if (flag === "--scope") {
        if (value !== "personal" && value !== "team" && value !== "groupChat") {
          throw new TypeError("--scope must be personal, team or groupChat");
        }
        scopes.push(value);
      } else {
        values.set(flag, value);
      }
    }
    const required = (flag: string): string => {
      const value = values.get(flag);
      if (value === undefined) throw new TypeError(`Missing required flag: ${flag}`);
      return value;
    };
    const description = values.get("--description");
    const common = {
      baseUrl: required("--base-url"),
      entryId: required("--entry"),
      name: required("--name"),
      ...(description !== undefined ? { description } : {})
    };
    let manifest: Record<string, unknown>;
    let endpoint: string | undefined;
    if (platform === "slack") {
      manifest = slackAppManifest({
        ...common,
        directMessages: !values.has("--no-dms"),
        approvals: !values.has("--no-approvals")
      });
    } else {
      const version = values.get("--version");
      manifest = teamsAppManifest({
        ...common,
        appId: required("--app-id"),
        developer: {
          name: required("--developer-name"),
          websiteUrl: required("--developer-url"),
          privacyUrl: required("--privacy-url"),
          termsOfUseUrl: required("--terms-url")
        },
        ...(version !== undefined ? { version } : {}),
        ...(scopes.length > 0 ? { scopes } : {})
      });
      endpoint = teamsMessagingEndpoint(common.baseUrl, common.entryId);
    }
    stdout(`${JSON.stringify(manifest, null, 2)}\n`);
    if (endpoint !== undefined) stderr(`Messaging endpoint: ${endpoint}\n`);
    return 0;
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
    stderr(`omega channels: ${error.message.replace(/[\r\n]+/g, " ")}\n`);
    return 2;
  }
}
