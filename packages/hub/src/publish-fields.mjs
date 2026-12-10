/**
 * @module @omega/hub/publish-fields
 *
 * The two manifest fields the Hub registry needs: `version` (plain MAJOR.MINOR.PATCH, never reused
 * once approved) and `disclosure` (what the entry contacts, reads, runs, keeps running and stores,
 * drafted by the publisher and confirmed or rewritten by the reviewing maintainer). Both are optional
 * in a checkout, where R1 checks their shape when present; `omega hub publish` requires both. A
 * registry remix (`remix_of: "publisher/name@version"`) also says where it comes from in its summary.
 */

import { finding, isObject } from "./schema.mjs";

/** Strict SemVer MAJOR.MINOR.PATCH: no leading zeros (`1.0.03` is refused), no pre-release or build tags. */
export const SEMVER = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
/**
 * A registry remix's `remix_of`: `publisher/name@version`, as `omega hub new --from hub:` writes it.
 * Captures the publisher, the name and the version. The registry checks that the version is approved
 * and not on the blocklist (its rules U5 and U6).
 */
export const REGISTRY_REMIX = /^([a-z][a-z0-9-]{1,38})\/([a-z][a-z0-9-]{2,39})@((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/;
/** What `omega hub new --from hub:` writes after "Derived from publisher/name." until the publisher replaces it. */
export const REMIX_SUMMARY_PLACEHOLDER = "Say what this remix does differently.";
/** The words a registry remix's disclosure summary starts with (SPEC §6.3, §6.7). */
export const derivedFrom = (remixOf) => {
  const match = REGISTRY_REMIX.exec(String(remixOf));
  return match ? `Derived from ${match[1]}/${match[2]}.` : null;
};
/** The five parts of a disclosure, after its `summary`. */
export const DISCLOSURE_PARTS = ["network", "files", "shell", "background", "credentials"];
/**
 * `[min, max]` characters: a short summary, the default for shell/background, and expanded
 * network/files/credentials details. "None." is a valid part; confirmed details are never truncated.
 * @type {{ summary: [number, number], part: [number, number], network: [number, number], files: [number, number], credentials: [number, number] }}
 */
export const DISCLOSURE_LENGTHS = {
  summary: [20, 200], part: [4, 300], network: [4, 1200], files: [4, 1200], credentials: [4, 1200]
};

const length = (value) => (typeof value === "string" ? value.trim().length : -1);
const within = (value, [min, max]) => length(value) >= min && length(value) <= max;

/** What is wrong with a disclosure object, one message per problem. */
export function disclosureProblems(disclosure) {
  if (!isObject(disclosure)) return ["`disclosure` must be an object: summary, network, files, shell, background, credentials"];
  const problems = [];
  for (const key of Object.keys(disclosure)) {
    if (key !== "summary" && !DISCLOSURE_PARTS.includes(key)) problems.push(`\`disclosure.${key}\` is not a disclosure field`);
  }
  const [min, max] = DISCLOSURE_LENGTHS.summary;
  if (!within(disclosure.summary, DISCLOSURE_LENGTHS.summary)) problems.push(`\`disclosure.summary\` must have ${min} to ${max} characters`);
  for (const part of DISCLOSURE_PARTS) {
    const bounds = DISCLOSURE_LENGTHS[part] ?? DISCLOSURE_LENGTHS.part;
    const [low, high] = bounds;
    if (!within(disclosure[part], bounds)) problems.push(`\`disclosure.${part}\` must have ${low} to ${high} characters ("None." when there is nothing to say)`);
  }
  return problems;
}

const DISCLOSURE_FIX = "say what it contacts (network), reads and writes (files), runs (shell), keeps running (background) and keeps (credentials)";

/** R1 for `version` and `disclosure`, when present. `fail(message, fix)` records one finding. */
export function checkPublishFields(manifest, fail) {
  if ("version" in manifest && !(typeof manifest.version === "string" && SEMVER.test(manifest.version))) {
    fail("`version` must be plain MAJOR.MINOR.PATCH, such as 1.0.0", 'set "version": "1.0.0"');
  }
  if ("disclosure" in manifest) for (const problem of disclosureProblems(manifest.disclosure)) fail(problem, DISCLOSURE_FIX);
}

/**
 * What `omega hub publish` needs beyond R1-R15: both fields present and well formed, and for a
 * registry remix a summary that starts "Derived from publisher/name." and no longer carries the
 * placeholder `omega hub new --from hub:` wrote.
 */
export function publishFindings(manifest, file) {
  const out = [];
  const fail = (message, fix) => out.push(finding("R1", file, message, fix));
  if (!("version" in manifest)) fail("`version` is required to publish", 'add "version": "1.0.0" (bump it for every new upload)');
  if (!("disclosure" in manifest)) fail("`disclosure` is required to publish", DISCLOSURE_FIX);
  checkPublishFields(manifest, fail);
  const derived = derivedFrom(manifest.remix_of);
  const summary = isObject(manifest.disclosure) && typeof manifest.disclosure.summary === "string" ? manifest.disclosure.summary.trim() : null;
  if (derived && summary !== null) {
    if (!summary.startsWith(derived)) fail(`a remix's \`disclosure.summary\` starts with "${derived}"`, `begin the summary with "${derived}", then say what this version does`);
    if (summary.includes(REMIX_SUMMARY_PLACEHOLDER)) fail(`\`disclosure.summary\` still says "${REMIX_SUMMARY_PLACEHOLDER}"`, "replace it with one sentence on what this remix does differently");
  }
  return out;
}
