/**
 * `OMEGA_LOCAL_ONLY`: the words of the person reach only a model on this computer or in its private network. `omega chat` asks
 * where a provider sends in `chat/durable-turn.ts`; every command that builds a provider asks here, through `model-policy.ts`.
 * This module stays small, because the start of the CLI loads it.
 */
import { describeModelRoute } from "@omega/core";

export const OMEGA_LOCAL_ONLY_ENV = "OMEGA_LOCAL_ONLY" as const;

type Values = Readonly<Record<string, string | undefined>>;

/** Whether local-only mode is on: every value of `OMEGA_LOCAL_ONLY` but `0`, `false`, `no` and `off` turns it on. */
export function localOnlyModeOn(env: Values = process.env): boolean {
  const value = env[OMEGA_LOCAL_ONLY_ENV]?.trim().toLowerCase();
  return value !== undefined && value !== "" && !["0", "false", "no", "off"].includes(value);
}

/** Whether a model server at `address` is this computer or one of its private network, judged by the host of the parsed address. */
export function isLocalModelAddress(address: string): boolean {
  if (!URL.canParse(address.trim())) return false;
  const host = new URL(address.trim()).hostname
    .toLowerCase()
    .replace(/^\[|\]$/gu, "")
    .replace(/\.$/u, "");
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host === "0.0.0.0"
  )
    return true;
  if (!host.includes(":")) return isPrivateIpv4(host);
  if (host === "::" || host === "::1" || /^(?:f[cd]|fe[89ab])/u.test(host)) return true;
  // An IPv4 address inside an IPv6 one: URL parsing writes ::ffff:127.0.0.1 as ::ffff:7f00:1.
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(host);
  if (mapped === null) return false;
  const [high, low] = [Number.parseInt(mapped[1]!, 16), Number.parseInt(mapped[2]!, 16)];
  return isPrivateIpv4(`${high >>> 8}.${high & 255}.${low >>> 8}.${low & 255}`);
}

function isPrivateIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/u.test(part) || Number(part) > 255))
    return false;
  const [first, second] = [Number(parts[0]), Number(parts[1])];
  return (
    first === 10 ||
    first === 127 ||
    (first === 169 && second === 254) ||
    (first === 192 && second === 168) ||
    (first === 172 && second >= 16 && second <= 31)
  );
}

/** What a command says that would send to another computer. */
export const LOCAL_ONLY_REFUSAL =
  "This model does not run on this computer, and local-only mode is on (OMEGA_LOCAL_ONLY). Nothing was sent. Choose Ollama or LM Studio, or unset OMEGA_LOCAL_ONLY.";

/**
 * Why local-only mode refuses a model that a command is about to use, or undefined when it may. `address` is where the command
 * was told to send. Without one it is where core sends for that vendor. A place that nobody can name is refused, and so is a
 * sign-in, which goes to its provider whatever address stands beside it.
 */
export function localOnlyCommandRefusal(
  env: Values,
  model: string,
  vendor: string | undefined,
  {
    address,
    isSignIn = false,
  }: { readonly address?: string | undefined; readonly isSignIn?: boolean } = {},
): string | undefined {
  if (!localOnlyModeOn(env)) return undefined;
  if ((vendor ?? model).trim().toLowerCase() === "echo") return undefined;
  const place = isSignIn ? undefined : (address ?? requestAddress(env, model, vendor));
  return place !== undefined && isLocalModelAddress(place) ? undefined : LOCAL_ONLY_REFUSAL;
}

function requestAddress(
  env: Values,
  model: string,
  vendor: string | undefined,
): string | undefined {
  try {
    return describeModelRoute(vendor === undefined ? model : `${vendor.trim()}:any`, { env })
      .requestUrl;
  } catch {
    return undefined;
  }
}
