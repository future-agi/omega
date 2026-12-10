/**
 * `omega gateway` config parsing (pure + tested). Turns CLI args + env into a validated gateway config:
 * which platform, the token, and the access allowlist. Default-DENY: the operator must pass `--allow <id>`
 * (every `--allow` occurrence, comma lists, and `TELEGRAM_ALLOWED_USERS` are merged). `--allow-all` is
 * parsed so the command can refuse it: every admitted message runs the chat agent's tools in the working
 * directory, so `gateway-command` wants each user named. It serves Telegram only; see `unservedPlatformError` for the rest.
 */
import { hasFlag, valueAfter } from "../chat/utils.js";
import { ECHO_PLATFORM, SLACK_PLATFORM, TEAMS_PLATFORM, WHATSAPP_PLATFORM, type MessageSource } from "@omega/gateway";

export interface GatewayConfig {
  readonly platform: string;
  readonly token?: string;
  readonly allowAll: boolean;
  readonly allowed: ReadonlySet<string>;
  /** Human-readable blockers; non-empty ⇒ don't start. */
  readonly errors: readonly string[];
}

function splitIds(raw: string | undefined): string[] {
  return (raw ?? "").split(",").map((s) => s.trim()).filter((s) => s.length > 0);
}

/** Every value that follows `flag` (a repeated flag keeps ALL of its values, not just the first). */
function valuesAfter(args: readonly string[], flag: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length - 1; i += 1) {
    const value = args[i + 1]!;
    if (args[i] === flag && !value.startsWith("--")) { values.push(value); }
  }
  return values;
}

export function parseGatewayConfig(args: readonly string[], env: NodeJS.ProcessEnv): GatewayConfig {
  const platform = (valueAfter(args, "--platform") ?? "telegram").toLowerCase();
  const token = (env.TELEGRAM_BOT_TOKEN ?? "").trim() || undefined;
  const allowAll = hasFlag(args, "--allow-all");
  const allowed = new Set<string>([...valuesAfter(args, "--allow").flatMap(splitIds), ...splitIds(env.TELEGRAM_ALLOWED_USERS)]);

  const errors: string[] = [];
  if (platform !== "telegram") {
    errors.push(unservedPlatformError(platform));
  }
  if (platform === "telegram" && token === undefined) {
    errors.push("set TELEGRAM_BOT_TOKEN — create a bot with @BotFather and paste its token.");
  }
  if (platform === "telegram") {
    const raw = [...valuesAfter(args, "--allow"), ...((env.TELEGRAM_ALLOWED_USERS ?? "").trim().length > 0 ? [env.TELEGRAM_ALLOWED_USERS!] : [])].flatMap((v) => v.split(",").map((s) => s.trim()));
    const bad = raw.filter((id) => !/^[1-9][0-9]*$/u.test(id));
    for (const id of new Set(bad)) {
      errors.push(id.length === 0
        ? "an allowlist entry is empty (a stray comma?): name each Telegram user by a plain positive integer id."
        : `allowlist entry "${id}" is not a Telegram user id: use a plain positive integer, with no sign, leading zero or other characters.`);
    }
  }
  if (!allowAll && allowed.size === 0) {
    errors.push("pass --allow <your-telegram-user-id> (or set TELEGRAM_ALLOWED_USERS) — the Telegram users this bot answers.");
  }
  return { platform, ...(token !== undefined ? { token } : {}), allowAll, allowed, errors };
}

/** Build the gateway's access predicate from a config (allow-all, else allowlist by user id). */
export function gatewayIsAllowed(config: GatewayConfig): (source: MessageSource) => boolean {
  if (config.allowAll) {
    return () => true;
  }
  return (source) => config.allowed.has(source.userId);
}

/** The platforms `@omega/gateway` has a webhook adapter for, which this command does not serve. */
export const GATEWAY_LIBRARY_ONLY_PLATFORMS: readonly string[] = [SLACK_PLATFORM, WHATSAPP_PLATFORM, TEAMS_PLATFORM, ECHO_PLATFORM];

/** The refusal for any platform but telegram: what this command serves, and whether the library has an adapter. */
export function unservedPlatformError(platform: string): string {
  const served = `platform "${platform}" is not served by omega gateway, which serves only "telegram".`;
  return GATEWAY_LIBRARY_ONLY_PLATFORMS.includes(platform)
    ? `${served} The @omega/gateway library has a "${platform}" adapter, which a webhook server you run yourself can mount.`
    : `${served} No "${platform}" adapter ships in @omega/gateway.`;
}
