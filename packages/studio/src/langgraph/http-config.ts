import { isJsonObject } from "@omega/studio-protocol";

/** The route groups a langgraph.json `http.disable_*` toggle can switch off in `omega serve`. */
export const STUDIO_LANGGRAPH_HTTP_GROUPS = ["assistants", "threads", "runs", "store", "meta", "mcp", "a2a", "webhooks", "ui"] as const;
/** One route group named by an `http.disable_<group>` toggle. */
export type StudioLangGraphHttpGroup = typeof STUDIO_LANGGRAPH_HTTP_GROUPS[number];

/** `http.cors` in langgraph.json, camel-cased. `allowOriginRegex` is a source string for a JavaScript RegExp. */
export interface StudioLangGraphCors {
  readonly allowOrigins?: readonly string[];
  readonly allowMethods?: readonly string[];
  readonly allowHeaders?: readonly string[];
  readonly allowCredentials?: boolean;
  readonly allowOriginRegex?: string;
  readonly exposeHeaders?: readonly string[];
  readonly maxAge?: number;
}

/** `http.configurable_headers`: lowercase glob patterns for request headers copied into a run's configurable. */
export interface StudioLangGraphConfigurableHeaders {
  readonly includes?: readonly string[];
  readonly excludes?: readonly string[];
}

/**
 * The `http` section of langgraph.json, parsed strictly. `app` is only a validated `module:attr` or `./file.py:attr`
 * string: omega serve does not serve it from this config.
 */
export interface StudioLangGraphHttpConfig {
  readonly app?: string;
  readonly cors?: StudioLangGraphCors;
  readonly configurableHeaders?: StudioLangGraphConfigurableHeaders;
  /** The route groups switched off; each answers 404. */
  readonly disabled: readonly StudioLangGraphHttpGroup[];
}

const NOT_YET = ["mount_prefix", "middleware_order", "enable_custom_route_auth", "logging_headers"];
const APP = /^(?:[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*|\.{1,2}\/[A-Za-z0-9_./-]+\.py):[A-Za-z_][A-Za-z0-9_]*$/u;
const HEADER_GLOB = /^[A-Za-z0-9*?_-]{1,128}$/u;
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/u;
const MAX_LIST = 64;
function stringList(value: unknown, where: string, pattern?: RegExp): string[] {
  if (!Array.isArray(value) || value.length > MAX_LIST || !value.every((item) => typeof item === "string" && item !== "" && (pattern === undefined || pattern.test(item)))) {
    throw new Error(`${where} must be a list of at most ${MAX_LIST} valid strings.`);
  }
  return value as string[];
}

function parseCors(value: unknown, where: string): StudioLangGraphCors {
  if (!isJsonObject(value)) throw new Error(`${where} must be an object.`);
  const out: { -readonly [K in keyof StudioLangGraphCors]: StudioLangGraphCors[K] } = {};
  for (const [key, setting] of Object.entries(value)) {
    const at = `${where}.${key}`;
    if (key === "allow_origins") out.allowOrigins = stringList(setting, at);
    else if (key === "allow_methods") out.allowMethods = stringList(setting, at, TOKEN).map((method) => method.toUpperCase());
    else if (key === "allow_headers") out.allowHeaders = stringList(setting, at, TOKEN);
    else if (key === "expose_headers") out.exposeHeaders = stringList(setting, at, TOKEN);
    else if (key === "allow_credentials") {
      if (typeof setting !== "boolean") throw new Error(`${at} must be true or false.`);
      out.allowCredentials = setting;
    } else if (key === "allow_origin_regex") {
      if (typeof setting !== "string" || setting === "" || setting.length > 512) throw new Error(`${at} must be a non-empty regular expression of at most 512 characters.`);
      try { new RegExp(setting, "u"); } catch { throw new Error(`${at} is not a valid regular expression.`); }
      out.allowOriginRegex = setting;
    } else if (key === "max_age") {
      if (typeof setting !== "number" || !Number.isSafeInteger(setting) || setting < 0 || setting > 86_400) throw new Error(`${at} must be a whole number of seconds from 0 to 86400.`);
      out.maxAge = setting;
    } else throw new Error(`${at} is not a supported setting.`);
  }
  if (out.allowCredentials === true) {
    if ((out.allowOrigins ?? []).includes("*")) throw new Error(`${where}.allow_credentials cannot be true while allow_origins admits every origin.`);
    // No check can tell a regex that names its hosts from one an attacker can satisfy (".*\\.com", "[a-z]+\\.[a-z]+"), so
    // credentials go only to origins named one by one in allow_origins; a regex keeps widening credential-free CORS.
    if (out.allowOriginRegex !== undefined) throw new Error(`${where}.allow_credentials cannot be true with allow_origin_regex: name each credentialed origin in allow_origins.`);
  }
  return out;
}

/**
 * Parses langgraph.json's `http` section for omega serve. It refuses by key name anything not accepted: the four
 * settings omega serve does not support yet, and every unknown key. Values are never echoed in an error.
 */
export function parseLangGraphHttp(value: unknown, display = "langgraph.json"): StudioLangGraphHttpConfig {
  const where = `${display} http`;
  if (!isJsonObject(value)) throw new Error(`${where} must be an object.`);
  let app: string | undefined, cors: StudioLangGraphCors | undefined, headers: StudioLangGraphConfigurableHeaders | undefined;
  const disabled: StudioLangGraphHttpGroup[] = [];
  for (const [key, setting] of Object.entries(value)) {
    const at = `${where}.${key}`;
    if (NOT_YET.includes(key)) throw new Error(`${at} is not supported by omega serve yet.`);
    if (key === "app") {
      if (typeof setting !== "string" || !APP.test(setting)) throw new Error(`${at} must name the app as "module:attr" or "./file.py:attr".`);
      app = setting;
    } else if (key === "cors") cors = parseCors(setting, at);
    else if (key === "configurable_headers") {
      if (!isJsonObject(setting) || Object.keys(setting).some((name) => name !== "includes" && name !== "excludes")) throw new Error(`${at} accepts only includes and excludes.`);
      headers = {
        ...(Object.hasOwn(setting, "includes") ? { includes: stringList(setting.includes, `${at}.includes`, HEADER_GLOB).map((glob) => glob.toLowerCase()) } : {}),
        ...(Object.hasOwn(setting, "excludes") ? { excludes: stringList(setting.excludes, `${at}.excludes`, HEADER_GLOB).map((glob) => glob.toLowerCase()) } : {})
      };
    } else if (key.startsWith("disable_") && (STUDIO_LANGGRAPH_HTTP_GROUPS as readonly string[]).includes(key.slice(8))) {
      if (typeof setting !== "boolean") throw new Error(`${at} must be true or false.`);
      if (setting) disabled.push(key.slice(8) as StudioLangGraphHttpGroup);
    } else throw new Error(`${at} is not a supported http setting.`);
  }
  return { ...(app === undefined ? {} : { app }), ...(cors === undefined ? {} : { cors }), ...(headers === undefined ? {} : { configurableHeaders: headers }), disabled };
}
