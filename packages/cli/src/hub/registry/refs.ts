/**
 * Registry references: `hub:publisher/name[@version]`. Without a version the reference means the
 * latest approved version that is not yanked. A version is strict SemVer MAJOR.MINOR.PATCH: a number
 * with a leading zero (`1.0.03`) is refused, so one version can never be spelled two ways. A bare
 * `name` is never a registry reference: it keeps its local meaning (an entry in the checkout or a
 * copy recorded in the project lock).
 */

export interface HubRef {
  readonly publisher: string;
  readonly name: string;
  readonly version?: string;
}

/** One SemVer number: `0`, or digits with no leading zero, so `1.0.03` and `01.0.9` are not versions. */
const NUMBER = "(?:0|[1-9]\\d*)";
/** Plain MAJOR.MINOR.PATCH, strict SemVer with no pre-release or build tags (SPEC §2.3). */
export const VERSION = new RegExp(`^${NUMBER}\\.${NUMBER}\\.${NUMBER}$`);
const REF = new RegExp(`^hub:([a-z][a-z0-9-]{1,38})\\/([a-z][a-z0-9-]{2,39})(?:@(${NUMBER}\\.${NUMBER}\\.${NUMBER}))?$`);

export const isHubRef = (value: string | undefined): value is string => typeof value === "string" && value.startsWith("hub:");

/** Parse `hub:publisher/name[@version]`, or null when the text is not one. */
export function parseHubRef(value: string): HubRef | null {
  const match = REF.exec(value);
  if (!match) return null;
  const [, publisher = "", name = "", version] = match;
  return version === undefined ? { publisher, name } : { publisher, name, version };
}

/** `hub:publisher/name` or `hub:publisher/name@version`. */
export function formatRef(ref: HubRef, version = ref.version): string {
  return `hub:${ref.publisher}/${ref.name}${version ? `@${version}` : ""}`;
}

/** `publisher/name` from the registry's `movedTo`, as a reference keeping the version asked for. */
export function movedRef(movedTo: string, from: HubRef): HubRef | null {
  const moved = parseHubRef(`hub:${movedTo}`);
  if (!moved) return null;
  return from.version === undefined ? moved : { ...moved, version: from.version };
}

export const REF_USAGE = "hub:<publisher>/<name>[@<version>], for example hub:future-agi/first-agent@1.0.0";

/** Why `value` is not a reference, when the reason is its version; "" otherwise. Starts with a space. */
export function refProblem(value: string | undefined): string {
  const version = value?.startsWith("hub:") && value.includes("@") ? value.slice(value.lastIndexOf("@") + 1) : null;
  if (version === null || VERSION.test(version)) return "";
  return ` "${version}" is not a version: use plain MAJOR.MINOR.PATCH with no leading zeros (1.0.3, not 1.0.03).`;
}

/** Compare two strict versions numerically: negative when `a` is older. */
export function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let index = 0; index < 3; index += 1) {
    const diff = (pa[index] ?? 0) - (pb[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}
