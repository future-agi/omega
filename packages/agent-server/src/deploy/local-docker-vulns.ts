// `omega deploy vulnerabilities --local-docker`: one concern. The revision's recorded SBOM (omega-sbom/1) is looked up in
// OSV (https://api.osv.dev): each package's NAME and VERSION (npm ecosystem) leave this machine, nothing else (no path,
// project name, token or environment). The report has the control plane's omega-vulns/1 shape; OS packages are not
// reported (`os: null`). Severity is OSV's own GitHub-advisory level, else UNKNOWN: no CVSS score is computed here.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { LocalDeployError } from "./local-record.js";
import type { DeploymentRevisionVulnerabilities, DeploymentVulnerabilityFinding, DeploymentVulnerabilitySeverity } from "./client.js";
import { localDockerSbom, type LocalDockerSbomOptions } from "./local-docker-sbom.js";

/** The default OSV API base URL used for vulnerability lookups. */
export const OSV_URL = "https://api.osv.dev";
const BATCH = 1000, TIMEOUT_MS = 10_000, MAX_BODY = 8 * 1024 * 1024;

/** The options of a local Docker vulnerability check: the SBOM options plus the HTTP client, OSV mirror, npm settings and offline mode. */
export interface LocalDockerVulnerabilitiesOptions extends LocalDockerSbomOptions {
  /** Test seam: the HTTP client (default: global fetch). */
  readonly fetch?: typeof fetch;
  readonly now?: () => Date;
  /** No request at all: every package is reported as not checked. */
  readonly offline?: boolean;
  /** An OSV-compatible mirror's https base URL (checked with osvBaseUrl); default api.osv.dev. */
  readonly osvUrl?: string;
  /** Test seam: the project's .npmrc text (default: <projectRoot>/.npmrc). Only which registries and scopes it names, and whether it has auth, is used. */
  readonly npmrc?: string;
  /** The environment npm would read (the CLI passes its own; default none): the user npmrc ($NPM_CONFIG_USERCONFIG, else
   * $HOME/.npmrc) and token variables. Only key names, hosts and whether a token variable is set are used, never a value. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface LocalDockerNotChecked {
  readonly offline: number;
  /** "name@version" of each package that was not sent, by reason. */
  readonly possiblyPrivate: readonly string[];
  readonly privateOrUnknown: readonly string[];
  readonly sourceNotRecorded: readonly string[];
}

const NPMJS = "registry.npmjs.org";
const hostOf = (value: string): string => { try { return new URL(value).host.toLowerCase(); } catch { return ""; } };

/** The registries and auth the project's .npmrc names. Values are read only for registry URLs; a token value is never kept. */
export function npmrcFacts(npmrc: string): { readonly defaultHost: string; readonly scopes: ReadonlyMap<string, string>; readonly authHosts: ReadonlySet<string>; readonly globalAuth: boolean } {
  let defaultHost = NPMJS, globalAuth = false;
  const scopes = new Map<string, string>(), authHosts = new Set<string>();
  for (const raw of npmrc.split(/\r?\n/u)) {
    const line = raw.trim(), eq = line.indexOf("=");
    if (eq < 1 || line.startsWith("#") || line.startsWith(";")) continue;
    const key = line.slice(0, eq).trim();
    if (key === "registry") defaultHost = hostOf(line.slice(eq + 1).trim());
    else if (key.startsWith("@") && key.endsWith(":registry")) {
      const value = line.slice(eq + 1).trim(), host = hostOf(value);
      scopes.set(key.slice(1, -":registry".length), host);
      if (/^[a-z]+:\/\/[^/]*@/iu.test(value)) authHosts.add(host);
    } else if (key.startsWith("//")) { if (/:(_authToken|_auth|_password|username)$/iu.test(key)) authHosts.add(key.slice(2).split("/")[0]!.toLowerCase()); }
    else if (["_authToken", "_auth", "_password", "username"].includes(key)) globalAuth = true;
  }
  return { defaultHost, scopes, authHosts, globalAuth };
}

function readNpmrc(projectRoot: string): string {
  try { return readFileSync(path.join(projectRoot, ".npmrc"), "utf8"); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "" : "_authToken=unreadable"; } // unreadable: assume auth (fail closed)
}

// A token variable npm or its tooling reads: its presence (never its value) counts as auth for registry.npmjs.org.
const TOKEN_ENV = /^(npm_token|node_auth_token)$|^npm_config_.*(_authtoken|_auth|_password|username)$/iu;
function userNpmrc(env: Readonly<Record<string, string | undefined>>): string {
  const own = (key: string): string | undefined => Object.hasOwn(env, key) ? env[key] : undefined;
  const home = own("HOME") ?? own("USERPROFILE");
  const file = own("NPM_CONFIG_USERCONFIG") ?? own("npm_config_userconfig") ?? (home === undefined || home === "" ? undefined : path.join(home, ".npmrc"));
  if (file === undefined || file === "") return "";
  try { return readFileSync(file, "utf8"); }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "" : "_authToken=unreadable"; } // unreadable: assume auth (fail closed)
}
const tokenVariable = (env: Readonly<Record<string, string | undefined>>): boolean =>
  Object.keys(env).some((key) => TOKEN_ENV.test(key) && (Object.hasOwn(env, key) ? env[key] : "") !== "");

/** The OSV base URL a user may give: https only, with no credentials, query or fragment (they would leak into requests and logs). */
export function osvBaseUrl(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new LocalDeployError("--osv-url must be an https URL, for example https://api.osv.dev."); }
  if (url.protocol !== "https:" || url.hostname === "" || url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "" || value.includes("#") || value.includes("?"))
    throw new LocalDeployError("--osv-url must be an https URL without user, password, query or fragment.");
  return `${url.origin}${url.pathname.replace(/\/+$/u, "")}`;
}

// OSV ids (GHSA-…, CVE-…, PYSEC-…, RUSTSEC-…, MAL-…): checked before one is put in a request path.
// Checked character by character: no RegExp method decides an identifier (RegExp.prototype stays unfrozen).
const isLetter = (code: number): boolean => (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
const isDigit = (code: number): boolean => code >= 48 && code <= 57;
function validAdvisoryId(id: string): boolean {
  const dash = id.indexOf("-");
  if (dash < 1 || id.length - dash - 1 < 1 || id.length - dash - 1 > 120 || !isLetter(id.charCodeAt(0))) return false;
  for (let at = 1; at < dash; at += 1) { const code = id.charCodeAt(at); if (!isLetter(code) && !isDigit(code)) return false; }
  for (let at = dash + 1; at < id.length; at += 1) { const code = id.charCodeAt(at); if (!isLetter(code) && !isDigit(code) && code !== 46 && code !== 95 && code !== 58 && code !== 45) return false; }
  return true;
}
// CSI/OSC escape sequences first (so no "[31m" is left behind), then any other C0/C1 control character.
const clean = (value: string): string => value.replace(/\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|\u009b[0-?]*[ -/]*[@-~]/gu, "").replace(/[\u0000-\u001f\u007f-\u009f]/gu, "");

const own = (value: unknown, key: string): unknown => value !== null && typeof value === "object" && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
const text = (value: unknown): string | null => typeof value === "string" ? clean(value) : null;

async function call(fetcher: typeof fetch, base: string, path: string, body?: unknown): Promise<unknown> {
  let response: Response;
  try {
    response = await fetcher(`${base}${path}`, { ...(body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }), signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    throw new LocalDeployError("Could not reach osv.dev, so no vulnerability lookup was made. Package names and versions are sent to api.osv.dev for this command; check your network.");
  }
  if (!response.ok) throw new LocalDeployError(`osv.dev answered ${response.status}; the vulnerability lookup was not completed.`);
  const raw = await response.text();
  if (raw.length > MAX_BODY) throw new LocalDeployError("osv.dev answered more than 8 MiB; the vulnerability lookup was not completed.");
  try { return JSON.parse(raw); } catch { throw new LocalDeployError("osv.dev answered something that is not JSON; the vulnerability lookup was not completed."); }
}

const LEVELS: Readonly<Record<string, DeploymentVulnerabilitySeverity>> = { CRITICAL: "CRITICAL", HIGH: "HIGH", MODERATE: "MODERATE", MEDIUM: "MODERATE", LOW: "LOW" };

function fixedFor(advisory: unknown, name: string): string | null {
  const affected = own(advisory, "affected");
  for (const entry of Array.isArray(affected) ? affected : []) {
    if (own(own(entry, "package"), "name") !== name) continue;
    for (const range of Array.isArray(own(entry, "ranges")) ? own(entry, "ranges") as unknown[] : [])
      for (const event of Array.isArray(own(range, "events")) ? own(range, "events") as unknown[] : []) { const fixed = text(own(event, "fixed")); if (fixed !== null) return fixed; }
  }
  return null;
}

/** The recorded revision's vulnerability report, or undefined when no local deployment has this name. */
export async function localDockerVulnerabilities(options: LocalDockerVulnerabilitiesOptions): Promise<{ readonly revision: number; readonly report: DeploymentRevisionVulnerabilities; readonly notChecked: LocalDockerNotChecked } | undefined> {
  const base = options.osvUrl === undefined ? OSV_URL : osvBaseUrl(options.osvUrl);
  const found = await localDockerSbom(options);
  if (found === undefined) return undefined;
  const fetcher = options.fetch ?? fetch;
  const now = (options.now ?? (() => new Date()))();
  const all = [...found.sbom.runtime.map((item) => ({ ...item, layer: "runtime" as const })), ...found.sbom.project.map((item) => ({ ...item, layer: "project" as const }))];
  const scanned = { runtime: found.sbom.runtime.length, project: found.sbom.project.length, unparsed: 0 };
  const none = { offline: 0, possiblyPrivate: [], privateOrUnknown: [], sourceNotRecorded: [] };
  if (options.offline === true) return { revision: found.revision, notChecked: { ...none, offline: all.length }, report: { format: "omega-vulns/1",
    mirror: { source: "none (--offline: nothing was sent)", date: now.toISOString().slice(0, 10), sha256: createHash("sha256").digest("hex"), ageDays: 0, stale: false }, scanned, findings: [], os: null } };
  // Only a package provably public is sent: its source is registry.npmjs.org and, if scoped, nothing says its scope is private.
  // The user's npm config first, then the project's (a project line wins for registries); auth from either, or a token variable, counts.
  const env = Object.hasOwn(options, "env") ? options.env ?? {} : {};
  const facts = npmrcFacts(`${userNpmrc(env)}\n${options.npmrc ?? readNpmrc(options.projectRoot)}`);
  const npmjsAuth = facts.authHosts.has(NPMJS) || tokenVariable(env);
  const oldSbom = all.length > 0 && all.every((item) => !Object.hasOwn(item, "source"));
  const packages: typeof all = [], possiblyPrivate: string[] = [], privateOrUnknown: string[] = [], sourceNotRecorded: string[] = [];
  for (const item of all) {
    const label = `${item.name}@${item.version}`, slash = item.name.startsWith("@") ? item.name.indexOf("/") : -1;
    const scopeHost = slash < 0 ? undefined : facts.scopes.get(item.name.slice(1, slash));
    const host = item.source === "registry" ? scopeHost ?? facts.defaultHost : item.source;
    if (oldSbom) sourceNotRecorded.push(label);
    else if (host !== NPMJS) privateOrUnknown.push(label);
    else if (slash >= 0 && ((scopeHost ?? NPMJS) !== NPMJS || npmjsAuth || (facts.globalAuth && facts.defaultHost === NPMJS))) possiblyPrivate.push(label);
    else packages.push(item);
  }
  const notChecked: LocalDockerNotChecked = { ...none, possiblyPrivate, privateOrUnknown, sourceNotRecorded };
  const hits: { pkg: typeof packages[number]; id: string }[] = [];
  const digest = createHash("sha256");
  for (let at = 0; at < packages.length; at += BATCH) {
    const chunk = packages.slice(at, at + BATCH);
    const answer = await call(fetcher, base, "/v1/querybatch", { queries: chunk.map((item) => ({ package: { name: item.name, ecosystem: "npm" }, version: item.version })) });
    const results = own(answer, "results");
    if (!Array.isArray(results) || results.length !== chunk.length) throw new LocalDeployError("osv.dev answered a different number of results than packages sent; the lookup was not completed.");
    results.forEach((result, index) => {
      for (const vuln of Array.isArray(own(result, "vulns")) ? own(result, "vulns") as unknown[] : []) {
        const id = own(vuln, "id");
        if (typeof id !== "string") continue;
        if (!validAdvisoryId(id)) throw new LocalDeployError("osv.dev answered an invalid advisory id; the vulnerability lookup was not completed.");
        hits.push({ pkg: chunk[index]!, id });
      }
    });
  }
  const advisories = new Map<string, unknown>();
  for (const id of new Set(hits.map((hit) => hit.id))) {
    const advisory = await call(fetcher, base, `/v1/vulns/${encodeURIComponent(id)}`);
    digest.update(JSON.stringify(advisory));
    advisories.set(id, advisory);
  }
  const findings: DeploymentVulnerabilityFinding[] = hits.map(({ pkg, id }) => {
    const advisory = advisories.get(id);
    const level = text(own(own(advisory, "database_specific"), "severity"));
    const aliases = own(advisory, "aliases");
    return { id, aliases: Array.isArray(aliases) ? aliases.filter((item): item is string => typeof item === "string").map(clean) : [], package: pkg.name, version: pkg.version,
      layer: pkg.layer, severity: (level === null ? undefined : LEVELS[level.toUpperCase()]) ?? "UNKNOWN", fixed: fixedFor(advisory, pkg.name), summary: text(own(advisory, "summary")) };
  });
  return { revision: found.revision, notChecked, report: { format: "omega-vulns/1",
    mirror: { source: base === OSV_URL ? "osv.dev (api.osv.dev, queried now)" : `OSV mirror ${new URL(base).host} (queried now)`, date: now.toISOString().slice(0, 10), sha256: digest.digest("hex"), ageDays: 0, stale: false },
    scanned, findings, os: null } };
}
