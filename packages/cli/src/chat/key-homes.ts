import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { providerKeyFileNames } from "../connect/key-file.js";
import { connectHomeDir, isUnusedClaudeToken } from "../connect/store.js";
import { VENDOR_PROFILES } from "../connect/vendor-metadata.js";
import { ownField } from "../own-fields.js";
import { droppedProfileName, oneLine } from "../profile-name.js";
import { profileHome, resolveActiveProfileName } from "./profiles.js";

export interface KeyHomes {
  /** The home of the profile in use, also of one saved with `omega profiles use`: /login saves here, a chat reads here first. */
  readonly own: string;
  /** The home that the environment names. The same one, unless a profile is saved: its keys answer when `own` has none. */
  readonly base: string;
  readonly profile: string;
}

/** The one place that says which home keys come from and go to. Every text about an ignored profile name asks here. */
export function keyHomes(env: NodeJS.ProcessEnv): KeyHomes {
  const profile = resolveActiveProfileName(env);
  return { own: profileHome(env, profile), base: connectHomeDir(env), profile };
}

export function keyHomesText(homes: KeyHomes): string {
  return homes.own === homes.base
    ? namedHome(homes.base, homes)
    : `the keys in ${namedHome(homes.own, homes)}`;
}

export function namedHome(home: string, { own, base, profile }: KeyHomes): string {
  return `the home ${oneLine(home)}${own !== base && home === own ? ` of the profile "${profile}"` : ""}`;
}

/** The environment that a command line runs in: a chat takes the profile its project names, when the folder is trusted. */
export async function commandEnvironment(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<NodeJS.ProcessEnv> {
  if (args[0] !== "chat") return env;
  const [{ resolveChatProfileEnvironment }, { chatLaunchWorkspaceRoot }] = await Promise.all([
    import("./config.js"),
    import("./workspace-root.js"),
  ]);
  return resolveChatProfileEnvironment(chatLaunchWorkspaceRoot(args.slice(1)), env).env;
}

/**
 * What the full screen says about the home of its keys: at the start only after a profile name was ignored, since the line
 * on stderr is not on that screen; where a key is stored or deleted also with a saved profile. Otherwise undefined.
 * `from` are the homes that a sign-out deletes from.
 */
export function keyHomeNote(
  what: "start" | "stores" | "stored" | "deletes" | "deleted",
  homes: KeyHomes,
  from: readonly string[] = [homes.own],
): string | undefined {
  const name = droppedProfileName();
  if (name === undefined && (what === "start" || homes.own === homes.base)) return undefined;
  if (what === "start")
    return `OMEGA_PROFILE "${name}" is not a valid profile name, so this chat goes on as if it were not set, with ${keyHomesText(homes)}.`;
  const home = (what === "stores" || what === "stored" ? [homes.own] : from)
    .map((each) => namedHome(each, homes))
    .join(" and ");
  const because = name === undefined ? "." : `, because the profile name "${name}" is not valid.`;
  if (what === "stores") return `Keys are saved in ${home}${because}`;
  if (what === "stored") return `The key is saved in ${home}${because}`;
  if (what === "deletes") return `This deletes from ${home}${because}`;
  return `Deleted from ${home}${because}`;
}

/**
 * The homes a sign-out deletes from: for `vendor` the one that this chat read its key from (`inUse`), also when another
 * chat saved a key in the profile since then, or for all vendors every home a chat reads.
 */
export function signOutHomes(
  vendor: string | undefined,
  homes: KeyHomes,
  inUse?: string,
): readonly string[] {
  if (homes.own === homes.base) return [homes.own];
  return vendor === undefined ? [homes.own, homes.base] : [inUse ?? keyHomeOf(vendor, homes)];
}

/** After a sign-out from one of two homes: says that the other home still has a key for one of `vendors`. */
export function keyLeftNote(
  vendors: readonly string[],
  homes: KeyHomes,
  from: readonly string[],
  use = (vendor: string): string => `/model ${vendor}`,
): string | undefined {
  const other = [homes.own, homes.base].find((home) => !from.includes(home));
  const left = other === undefined ? [] : vendors.filter((vendor) => holdsKeyFor(vendor, other));
  if (other === undefined || left.length === 0) return undefined;
  const where = `saved in ${namedHome(other, homes)}; ${use(left[0]!)} uses it.`;
  // The base home answers only while the profile has nothing, so a key found there now came after the one in use.
  return other === homes.own
    ? `This chat is signed out of the key it used. A newer sign-in for ${left.join(", ")} is ${where}`
    : `A key for ${left.join(", ")} is still ${where}`;
}

/**
 * The home of the key that a request to `vendor` uses in this chat: the profile's own home, as at the start of a chat.
 * Only when that home has nothing for the vendor and the base home has something, it is that one, so that a key saved
 * there still answers. Both homes are the same without a profile saved by `omega profiles use`.
 */
export function keyHomeOf(vendor: string, { own, base }: KeyHomes): string {
  return own === base || holdsKeyFor(vendor, own) || !holdsKeyFor(vendor, base) ? own : base;
}

/** Whether `home` has a sign-in, a key or a key file for `vendor`. A file that can not be read counts as having one. */
export function holdsKeyFor(vendor: string, home: string): boolean {
  const id = vendor.trim().toLowerCase();
  const saved = savedFields(path.join(home, "connect.json"));
  const added = savedFields(path.join(home, "providers.json"));
  if (saved === undefined || added === undefined) return true;
  const credential = fieldOf(fieldOf(saved, "credentials"), id);
  if (credential !== undefined && !isUnusedClaudeToken(id, fieldOf(credential, "authMode"))) {
    return true;
  }
  const accounts = fieldOf(added, "accounts");
  const ofVendor = (account: unknown): boolean =>
    fieldOf(account, "providerId") === id && fieldOf(account, "status") !== "revoked";
  if (Array.isArray(accounts) && accounts.some(ofVendor)) return true;
  const profile = Object.entries(VENDOR_PROFILES).find(([known]) => known === id)?.[1];
  return providerKeyFileNames(id, profile?.aliases ?? []).some((name) =>
    existsSync(path.join(home, name)),
  );
}

/**
 * After a sign-out from `vendor`: its key file is still read. `inUse` when an open chat sends that key now. `variable` is
 * the environment variable that a chat takes first.
 */
export function keyFileLeftNote(
  vendor: string,
  file: string,
  inUse = false,
  variable?: string,
): string {
  if (variable !== undefined && !inUse)
    return `The key file ${oneLine(file)} is still there too, and Omega uses its key for ${vendor} when ${variable} is not set. Delete the file to stop that.`;
  return `The key file ${oneLine(file)} is still there, so ${inUse ? "this chat" : "Omega"} goes on using its key for ${vendor}. Delete the file to stop that.`;
}

/** The JSON in `file`, `{}` when there is no such file, or undefined when it can not be read. */
function savedFields(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, "utf8")) ?? undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? {} : undefined;
  }
}

function fieldOf(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? ownField(value, key) : undefined;
}
