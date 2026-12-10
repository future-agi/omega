import type { IncomingHttpHeaders } from "node:http";
import type { JsonObject } from "@omega/core";
import { withBridgeConfigurable } from "@omega/studio-adapter-bridge/ambient-configurable";
import type { StudioLangGraphConfigurableHeaders } from "../langgraph/http-config.js";

const MAX_HEADERS = 64;
const MAX_VALUE = 4096;
/** Never copied, whatever langgraph.json includes: credentials and Omega's own headers. */
const ALWAYS_EXCLUDED = /^(?:authorization|proxy-authorization|cookie|x-api-key|x-omega-.*)$/u;

function glob(pattern: string): RegExp {
  const source = pattern.replace(/[.+^${}()|[\]\\]/gu, "\\$&").replace(/\*/gu, ".*").replace(/\?/gu, ".");
  return new RegExp(`^${source}$`, "u");
}

/**
 * The request headers `http.configurable_headers` selects, under their lowercased names: a header is copied when it
 * matches an include and no exclude, and is never an always-excluded one. Without includes nothing is copied. A value over
 * 4096 characters is skipped, and at most 64 headers are kept.
 */
export function pickConfigurableHeaders(headers: IncomingHttpHeaders, config: StudioLangGraphConfigurableHeaders | undefined): JsonObject {
  const includes = (config?.includes ?? []).map(glob), excludes = (config?.excludes ?? []).map(glob);
  const picked: JsonObject = {};
  if (includes.length === 0) return picked;
  for (const [rawName, raw] of Object.entries(headers)) {
    const name = rawName.toLowerCase();
    if (Object.keys(picked).length >= MAX_HEADERS) break;
    if (raw === undefined || ALWAYS_EXCLUDED.test(name) || !includes.some((re) => re.test(name)) || excludes.some((re) => re.test(name))) continue;
    const value = Array.isArray(raw) ? raw.join(", ") : raw;
    if (value.length <= MAX_VALUE) picked[name] = value;
  }
  return picked;
}

/** Runs `run` with the request's selected headers as the configurable of any LangGraph bridge run it starts. */
export function withRequestConfigurable<T>(headers: IncomingHttpHeaders, config: StudioLangGraphConfigurableHeaders | undefined, run: () => T): T {
  return withBridgeConfigurable(pickConfigurableHeaders(headers, config), run);
}
