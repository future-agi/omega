// Shared presentation for the two control-plane CLI paths; never display credential contents.
import { readFileSync } from "node:fs";
import type { DeployArgs } from "./deploy-command.js";
import { ownField, splitLiteral } from "./own-fields.js";

export function readControlPlaneToken(file: string | undefined, env: NodeJS.ProcessEnv = process.env): string {
  if (file === undefined) { const supplied = environmentCredential(env, "OMEGA_CONTROL_PLANE_TOKEN"); if (supplied !== undefined) return supplied; throw new Error("--control-plane needs --token-file or OMEGA_CONTROL_PLANE_TOKEN."); } let token: string;
  try { token = readFileSync(file, "utf8").trim(); }
  catch (error) {
    const missing = error !== null && typeof error === "object" && ownField(error as NodeJS.ErrnoException, "code") === "ENOENT";
    throw new Error(missing
      ? `Could not read --token-file ${file}: file not found. Pass the file that holds the control plane's token.`
      : `Could not read --token-file ${file}: not readable. Pass the file that holds the control plane's token.`);
  }
  if (token === "") throw new Error(`Could not read --token-file ${file}: file is empty. Pass the file that holds the control plane's token.`);
  return token;
}

// Always quote even plain arguments so the printed command preserves the original URL/path/name.
export function remoteStatusCommand(url: string, file: string | undefined, name: string, profileName?: string): string {
  const quote = (value: string) => `'${splitLiteral(value, "'").join("'\\''")}'`;
  // Pin the captured profile, not the shell's later selection. Its endpoint and token path stay
  // implicit; an explicit credential must instead remain paired with its resolved endpoint.
  const profileConnection = profileName !== undefined && file === undefined;
  return `omega deploy status${profileConnection ? ` --profile-only ${quote(profileName)}` : ` --control-plane ${quote(url)}`}${file === undefined ? "" : ` --token-file ${quote(file)}`} --name ${quote(name)}`;
}

export const PROFILE_REGISTRY_NOTE = "No status command is shown because OMEGA_HOME is set. Check the deployment using the same profile registry.";

/** A profile name pins the connection only within the registry from which it was resolved. */
export function managementStatusCommand(parsed: DeployArgs, name: string): string | undefined {
  if (Object.hasOwn(parsed, "profileHomeIsLocal") && ownField(parsed, "profileHomeIsLocal") === true) return undefined;
  const profile = Object.hasOwn(parsed, "connectionProfile") ? ownField(parsed, "connectionProfile") : undefined;
  return remoteStatusCommand(ownField(parsed, "controlPlane")!, ownField(parsed, "tokenFile"), name, profile);
}

export function profileAuthAdvice(parsed: DeployArgs): string | undefined {
  return Object.hasOwn(parsed, "connectionSource") && ownField(parsed, "connectionSource") === "profile"
    ? "Check the profile's controlPlaneTokenFile and workspace permissions." : undefined;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { ownCopy, setOwn } from "./own-fields.js";

export interface DeployOutputRedactor {
  /** Register only credentials actually read/received by this invocation, before any fallible use. */
  remember(credential: unknown): void;
  text(value: string): string;
  /** Copy string values recursively, preserving keys and every non-string output field. */
  value<T>(value: T): T;
}

// Retain the invocation redactor's captured index/slice primitives. Shell quoting above uses
// the c2.5 shared literal-splitting helper; synchronized own-fields copies remain unchanged.
const deployIndexOf = Function.prototype.call.bind(String.prototype.indexOf) as (value: string, needle: string, from: number) => number;
const deploySlice = Function.prototype.call.bind(String.prototype.slice) as (value: string, start: number, end?: number) => string;

/** One credential set per invocation, shared by ordinary deploy, remote management and the catch sink. */
export function createDeployOutputRedactor(): DeployOutputRedactor {
  const known = new Set<string>();
  let needles: string[] = [];
  const remember = (credential: unknown): void => {
    if (typeof credential !== "string" || credential.length < 1 || known.has(credential)) return;
    known.add(credential);
    needles = [...known].sort((left, right) => right.length - left.length);
  };
  const text = (value: string): string => {
    let from = 0, result = "";
    // Scan the original string, preferring the longest needle at each matching position; a shorter
    // prefix cannot leave a suffix behind, and replacement markers are not scanned again.
    while (from < value.length) {
      let next = -1, length = 0;
      for (const needle of needles) {
        const at = deployIndexOf(value, needle, from);
        if (at >= 0 && (next < 0 || at < next)) { next = at; length = needle.length; }
      }
      if (next < 0) break;
      result += deploySlice(value, from, next) + "[redacted]";
      from = next + length;
    }
    return result + deploySlice(value, from);
  };
  const value = <T>(input: T): T => {
    const seen = new WeakMap<object, object>();
    const visit = (item: unknown): unknown => {
      if (typeof item === "string") return text(item);
      if (item === null || typeof item !== "object") return item;
      const previous = seen.get(item);
      if (previous !== undefined) return previous;
      const fields = ownCopy(item as Record<string, unknown>);
      // Null prototypes also prevent inherited toJSON hooks and array holes from reintroducing
      // unredacted data after traversal. Wire views are JSON data; no output field is allowlisted away.
      const copy: object = Array.isArray(item)
        ? Object.setPrototypeOf(new Array<unknown>(ownField(item, "length") as number), null)
        : Object.create(null) as Record<string, unknown>;
      seen.set(item, copy);
      for (const key of Object.keys(fields)) setOwn(copy, key, visit(ownField(fields, key)));
      return copy;
    };
    return visit(input) as T;
  };
  return { remember, text, value };
}

// Imported last (imports are hoisted)
import { environmentCredential } from "./store-environment.js";
