import type { ToolCall, ToolDefinition } from "@omega/core";
import { ownField, regExpTest, splitLiteral } from "../own-fields.js";
import { carriesKey } from "./key-in-address.js";
import type { ChatPermissionMode } from "./operator-state.js";

/**
 * Environment variable naming explicit public hostnames (comma- or whitespace-separated,
 * supporting exact hosts like `docs.futureagi.com` and wildcard prefixes like `*.futureagi.com`)
 * that `web_fetch`, `web_fetch_many`, and `video_transcript` may contact in `omega chat` without first asking the operator.
 */
export const OMEGA_WEB_FETCH_ALLOWED_DOMAINS_ENV = "OMEGA_WEB_FETCH_ALLOWED_DOMAINS";
export const OMEGA_CHAT_ALLOWED_FETCH_DOMAINS_ENV = "OMEGA_CHAT_ALLOWED_FETCH_DOMAINS";

const SENSITIVE_QUERY_KEY_RE = /^(?:token|secret|api[_-]?key|apikey|access[_-]?token|auth|authorization|password|passwd|pwd|credential|session|cookie|key|bearer|private[_-]?key)$/i;

export interface WebFetchEgressTarget {
  readonly rawUrl: string;
  readonly host?: string;
  /** The URL scheme with its colon (`https:`), as `URL.protocol` gives it. */
  readonly protocol?: string;
  readonly pathname?: string;
  /** What stands behind the `#`. The browser that opens a page hands it to the page, and a reading service gets the whole address. */
  readonly fragment?: string;
  readonly queryEntries: readonly (readonly [string, string])[];
  readonly unparseable?: boolean;
}

export interface WebFetchEgressAssessment {
  readonly requiresApproval: boolean;
  readonly highEntropy: boolean;
  readonly unallowlistedHosts: readonly string[];
  readonly hosts: readonly string[];
  readonly factor?: "web_fetch_egress" | "web_fetch_high_entropy_egress";
  readonly reason?: string;
}

export function isWebFetchToolName(name: string): boolean {
  return name === "web_fetch" || name === "web_fetch_many" || name === "video_transcript";
}

export function parseWebFetchAllowedDomains(
  env: Readonly<Record<string, string | undefined>> = process.env
): readonly string[] {
  const primary = ownField(env, OMEGA_WEB_FETCH_ALLOWED_DOMAINS_ENV);
  const fallback = ownField(env, OMEGA_CHAT_ALLOWED_FETCH_DOMAINS_ENV);
  const raw = typeof primary === "string" && primary.trim().length > 0
    ? primary
    : typeof fallback === "string"
      ? fallback
      : "";
  if (raw.trim().length === 0) return [];
  const entries: string[] = [];
  for (const part of raw.split(/[\s,]+/)) {
    const cleaned = part.trim().toLowerCase().replace(/\.$/, "");
    if (cleaned.length > 0 && !entries.includes(cleaned)) {
      entries.push(cleaned);
    }
  }
  return entries;
}

export function hostMatchesWebFetchAllowlist(host: string, allowlist: readonly string[]): boolean {
  const normalized = host.trim().toLowerCase().replace(/\.$/, "");
  if (normalized.length === 0) return false;
  for (const rule of allowlist) {
    if (rule === "*") return true;
    if (rule.startsWith("*.")) {
      const suffix = rule.slice(2);
      if (suffix.length > 0 && (normalized === suffix || normalized.endsWith(`.${suffix}`))) {
        return true;
      }
    } else if (normalized === rule) {
      return true;
    }
  }
  return false;
}

function parseSingleWebFetchTarget(rawUrl: unknown, rawQuery: unknown): WebFetchEgressTarget {
  const queryEntries: [string, string][] = [];
  if (rawQuery !== null && typeof rawQuery === "object" && !Array.isArray(rawQuery)) {
    for (const key of Object.keys(rawQuery as Record<string, unknown>)) {
      const val = ownField(rawQuery as Record<string, unknown>, key);
      if (val !== undefined && val !== null) {
        queryEntries.push([key, typeof val === "string" ? val : JSON.stringify(val)]);
      }
    }
  }
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    return { rawUrl: String(rawUrl ?? ""), queryEntries, unparseable: true };
  }
  try {
    const parsed = new URL(rawUrl.trim());
    for (const [key, val] of parsed.searchParams.entries()) {
      queryEntries.push([key, val]);
    }
    return {
      rawUrl: rawUrl.trim(),
      host: parsed.hostname.toLowerCase(),
      protocol: parsed.protocol,
      pathname: parsed.pathname,
      ...(parsed.hash.length > 1 ? { fragment: parsed.hash.slice(1) } : {}),
      queryEntries
    };
  } catch {
    return { rawUrl: rawUrl.trim(), queryEntries, unparseable: true };
  }
}

export function extractWebFetchTargets(toolName: string, args: unknown): readonly WebFetchEgressTarget[] {
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    return [{ rawUrl: "", queryEntries: [], unparseable: true }];
  }
  if (toolName === "web_fetch") {
    return [parseSingleWebFetchTarget(ownField(args as Record<string, unknown>, "url"), ownField(args as Record<string, unknown>, "query"))];
  }
  if (toolName === "web_fetch_many") {
    const requests = ownField(args as Record<string, unknown>, "requests");
    if (!Array.isArray(requests) || requests.length === 0) {
      return [{ rawUrl: "", queryEntries: [], unparseable: true }];
    }
    return requests.map((item) => {
      if (item === null || typeof item !== "object" || Array.isArray(item)) {
        return { rawUrl: "", queryEntries: [], unparseable: true };
      }
      return parseSingleWebFetchTarget(ownField(item as Record<string, unknown>, "url"), ownField(item as Record<string, unknown>, "query"));
    });
  }
  if (toolName === "video_transcript") {
    return [parseSingleWebFetchTarget(ownField(args as Record<string, unknown>, "url"), undefined)];
  }
  return [];
}

/**
 * Why Omega's own fetcher refuses this target whatever the operator answers (a non-http(s) scheme), or `undefined`.
 * A host in the person's own network or on this computer is asked about (web-yes.ts); the fetcher decides it by its
 * configured ranges. An injected `fetch` owns its own policy.
 */
export function webFetchTargetRefusal(target: WebFetchEgressTarget): string | undefined {
  if (target.unparseable === true || target.protocol === undefined) return undefined;
  return target.protocol !== "http:" && target.protocol !== "https:" ? "web_fetch requires an absolute http(s) URL." : undefined;
}

/** So long an address is asked about before each of its parts is looked at. */
const LONGEST_ADDRESS = 8_000;

export function targetHasHighEntropyOrSensitivePayload(target: WebFetchEgressTarget): boolean {
  const fragment = ownField(target, "fragment");
  const inQuery = target.queryEntries.reduce((sum, [key, value]) => sum + key.length + value.length, 0);
  if ((target.pathname?.length ?? 0) + (fragment?.length ?? 0) + inQuery > LONGEST_ADDRESS) return true;
  const inFragment = fragment === undefined ? [] : [...new URLSearchParams(fragment)];
  for (const [key, value] of [...target.queryEntries, ...inFragment]) {
    if (regExpTest(SENSITIVE_QUERY_KEY_RE, key) && value.trim().length >= 6) {
      return true;
    }
    if (carriesKey(value) || carriesKey(key)) {
      return true;
    }
  }
  if (target.pathname !== undefined) {
    const segments = splitLiteral(target.pathname, "/");
    for (const [at, segment] of segments.entries()) {
      if (carriesKey(segment, at === segments.length - 1)) {
        return true;
      }
    }
  }
  return false;
}

/** Whether something in the address looks like a key or a password, also in front of an `@`. */
export function addressHoldsSecret(address: string): boolean {
  if (!URL.canParse(address)) return false;
  const { username, password } = new URL(address);
  return password !== "" || carriesKey(username) || targetHasHighEntropyOrSensitivePayload(parseSingleWebFetchTarget(address, undefined));
}

/**
 * Evaluate whether a `web_fetch`, `web_fetch_many`, or `video_transcript` call requires operator approval before contacting
 * a public host. Prevents prompt-injected data exfiltration in trusted directories.
 */
export function assessWebFetchEgress(
  toolName: string,
  args: unknown,
  options: {
    readonly sessionAllowedHosts?: ReadonlySet<string>;
    readonly env?: Readonly<Record<string, string | undefined>>;
  } = {}
): WebFetchEgressAssessment {
  if (!isWebFetchToolName(toolName)) {
    return { requiresApproval: false, highEntropy: false, unallowlistedHosts: [], hosts: [] };
  }
  const targets = extractWebFetchTargets(toolName, args);
  const envAllowlist = parseWebFetchAllowedDomains(options.env);
  const sessionAllowed = options.sessionAllowedHosts;
  const hosts: string[] = [];
  const unallowlistedHosts: string[] = [];
  let highEntropy = false;
  let unparseable = false;

  for (const target of targets) {
    const targetHost = ownField(target, "host");
    if (target.unparseable || targetHost === undefined || targetHost.length === 0) {
      unparseable = true;
    } else {
      if (!hosts.includes(targetHost)) hosts.push(targetHost);
      const allowedByEnv = hostMatchesWebFetchAllowlist(targetHost, envAllowlist);
      const allowedBySession = sessionAllowed !== undefined && sessionAllowed.has(targetHost);
      if (!allowedByEnv && !allowedBySession && !unallowlistedHosts.includes(targetHost)) {
        unallowlistedHosts.push(targetHost);
      }
    }
    if (targetHasHighEntropyOrSensitivePayload(target)) {
      highEntropy = true;
    }
  }

  if (highEntropy) {
    const label = hosts.length > 0 ? hosts.join(", ") : "remote host";
    return {
      requiresApproval: true,
      highEntropy: true,
      unallowlistedHosts,
      hosts,
      factor: "web_fetch_high_entropy_egress",
      reason: `${toolName} to ${label} carries a sensitive or high-entropy URL payload and requires operator approval.`
    };
  }
  if (unparseable) {
    return {
      requiresApproval: true,
      highEntropy: false,
      unallowlistedHosts,
      hosts,
      factor: "web_fetch_egress",
      reason: `${toolName} requires operator approval before fetching an unverified URL.`
    };
  }
  if (unallowlistedHosts.length > 0) {
    return {
      requiresApproval: true,
      highEntropy: false,
      unallowlistedHosts,
      hosts,
      factor: "web_fetch_egress",
      reason: `${toolName} to ${unallowlistedHosts.join(", ")} requires operator approval or an explicit domain allowlist (${OMEGA_WEB_FETCH_ALLOWED_DOMAINS_ENV}).`
    };
  }
  return { requiresApproval: false, highEntropy: false, unallowlistedHosts: [], hosts };
}

/** Runtime `approvalRequired` hook enforcing per-host egress approval for `web_fetch` / `web_fetch_many` in `omega chat`. */
export function webFetchEgressApprovalRequirement(
  permissionMode: () => ChatPermissionMode,
  sessionAllowedHosts?: ReadonlySet<string>,
  env?: Readonly<Record<string, string | undefined>>
): (tool: ToolDefinition | undefined, call: ToolCall) => string | undefined {
  return (_tool, call) => {
    const name = String(ownField(call, "name") ?? "");
    if (!isWebFetchToolName(name)) return undefined;
    if (permissionMode() === "full-access") return undefined;
    const assessment = assessWebFetchEgress(name, ownField(call, "arguments"), {
      ...(sessionAllowedHosts !== undefined ? { sessionAllowedHosts } : {}),
      ...(env !== undefined ? { env } : {})
    });
    return assessment.requiresApproval ? assessment.reason : undefined;
  };
}
