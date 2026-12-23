import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { controlPlaneBase } from "@omega/agent-server";
import { connectHomeDir } from "./connect/store.js";
import { ownField, regExpTest } from "./own-fields.js";
import { regionalControlPlane, RegionUsageError } from "./deploy-region.js";
import { terminalText } from "./deploy-endpoint-output.js";
import type { DeployArgs, DeployCommandIo } from "./deploy-command.js";

type Target = { controlPlane: string; tokenFile: string; region?: string };
type TargetStore = { targets: Record<string, Target>; default?: string };
const usage = "omega deploy target add|list|show|remove|use|current";
export const DEPLOY_TARGET_HELP = [
  "  omega deploy target add <name> --control-plane <url> --token-file <path> [--region <name>] [--force]",
  "  omega deploy target list [--json]", "  omega deploy target show <name> [--json]", "  omega deploy target remove <name>",
  "  omega deploy target use <name>", "  omega deploy target use --none", "  omega deploy target current [--json]",
  "  --target <name> replaces --control-plane/--token-file/--region on remote forms; conflicting flags are refused.",
  "  Remote forms resolve --target, then OMEGA_DEPLOY_TARGET, then the store default; implicit targets require no --control-plane or --local-docker."
];
function fail(message: string): never { throw new RegionUsageError(message); }
function validName(name: string): boolean { return regExpTest(/^[a-z][a-z0-9-]{0,39}$/, name) && !regExpTest(/\s/, name); }
function validate(value: unknown): Target {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return fail("Invalid deploy target fields.");
  const url = ownField(value, "controlPlane"), file = ownField(value, "tokenFile"), region = ownField(value, "region");
  if (Object.keys(value).some((key) => !["controlPlane", "tokenFile", "region"].includes(key)) || typeof url !== "string" || typeof file !== "string" || !path.isAbsolute(file) || (region !== undefined && typeof region !== "string")) return fail("Invalid deploy target fields.");
  try { controlPlaneBase(url); if (region !== undefined) regionalControlPlane(region, url, { OMEGA_DEPLOY_REGION_ENDPOINTS: JSON.stringify({ [region]: url }) }); }
  catch { return fail("Invalid deploy target --control-plane or --region."); }
  return { controlPlane: url, tokenFile: file, ...(region === undefined ? {} : { region }) };
}
function read(file: string): TargetStore {
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch (error) {
    if (error instanceof Error && ownField(error, "code") === "ENOENT") return { targets: {} };
    return fail(`Cannot read deploy targets at ${file}.`);
  }
  try {
    const data: unknown = JSON.parse(text);
    if (data === null || typeof data !== "object" || Array.isArray(data)) throw new Error();
    const wrapped = ownField(data, "version") === 1, values = wrapped ? ownField(data, "targets") : data;
    const saved = ownField(data, "default"), defaultName = typeof saved === "string" ? saved : undefined;
    if (wrapped && (Object.keys(data).some((key) => !["version", "targets", "default"].includes(key)) || (saved !== undefined && defaultName === undefined))) throw new Error();
    if (values === null || typeof values !== "object" || Array.isArray(values)) throw new Error();
    const targets: Record<string, Target> = {};
    for (const [name, value] of Object.entries(values)) {
      if (!wrapped && name === "default" && defaultName !== undefined) continue;
      if (!validName(name)) throw new Error();
      Object.defineProperty(targets, name, { value: validate(value), enumerable: true, configurable: true });
    }
    if (defaultName !== undefined && (!validName(defaultName) || !Object.hasOwn(targets, defaultName))) throw new Error();
    return { targets, ...(defaultName === undefined ? {} : { default: defaultName }) };
  } catch { return fail(`Invalid deploy target store at ${file}; repair it before continuing.`); }
}
function selected(targets: Record<string, Target>, name: string): Target {
  return ownField(targets, name) ?? fail(`Unknown deploy target ${JSON.stringify(name)}. Saved names: ${Object.keys(targets).sort().join(", ") || "(none)"}.`);
}
/** An exclusive lock around a target change, so two changes cannot both read the store and one silently lose. */
function lockStore(file: string): string {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const lock = `${file}.lock`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try { closeSync(openSync(lock, "wx", 0o600)); return lock; } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let stale = false;
      try { stale = Date.now() - statSync(lock).mtimeMs > 30_000; } catch { stale = true; }
      if (!stale || attempt > 0) break;
      rmSync(lock, { force: true });
    }
  }
  return fail("Another omega deploy target change is in progress; try again in a moment.");
}
export function deployTargetCommand(args: readonly string[], io: DeployCommandIo): number {
  const action = args[0], named = action === "add" || action === "show" || action === "remove" || (action === "use" && args[1] !== "--none"), name = named ? args[1] : undefined;
  if (!["add", "list", "show", "remove", "use", "current"].includes(action ?? "") || (named && (name === undefined || !validName(name)))) return fail(`${usage}: name must start with a lowercase letter and contain at most 40 lowercase letters, digits or dashes.`);
  const flags: Record<string, string> = {};
  for (let i = named ? 2 : 1; i < args.length; i++) {
    const arg = args[i]!, equal = arg.indexOf("="), key = equal < 0 ? arg : arg.slice(0, equal);
    const takesValue = action === "add" && ["--control-plane", "--token-file", "--region"].includes(key);
    if (!takesValue && !(["list", "show", "current"].includes(action!) && key === "--json") && !(action === "add" && key === "--force") && !(action === "use" && !named && key === "--none")) return fail(`${usage}: unknown option ${JSON.stringify(arg)}.`);
    const value = takesValue ? (equal < 0 ? args[++i] : arg.slice(equal + 1)) : "true";
    if (value === undefined || value === "" || value.startsWith("--") || (!takesValue && equal >= 0)) return fail(`${key} ${takesValue ? "requires a value" : "takes no value"}.`);
    Object.defineProperty(flags, key, { value, enumerable: true, configurable: true });
  }
  const file = path.join(connectHomeDir(io.env), "deploy-targets.json");
  const lock = action === "add" || action === "remove" || action === "use" ? lockStore(file) : undefined;
  try {
  const store = read(file), targets = store.targets;
  let defaultName = ownField(store, "default");
  if (action === "add") {
    if (Object.hasOwn(targets, name!) && ownField(flags, "--force") === undefined) return fail("Deploy target exists; use --force to replace it.");
    const tokenFile = ownField(flags, "--token-file"), region = ownField(flags, "--region");
    if (tokenFile === undefined) return fail("target add requires --token-file <path>.");
    const target = validate({ controlPlane: ownField(flags, "--control-plane"), tokenFile: path.resolve(tokenFile), ...(region === undefined ? {} : { region }) });
    Object.defineProperty(targets, name!, { value: target, enumerable: true, configurable: true });
  } else if (action === "remove") { selected(targets, name!); Reflect.deleteProperty(targets, name!); if (defaultName === name) defaultName = undefined; }
  else if (action === "use") { if (name !== undefined) selected(targets, name); defaultName = name; }
  else if (action === "current") {
    const current = defaultName === undefined ? null : { name: defaultName, controlPlane: selected(targets, defaultName).controlPlane };
    io.print(ownField(flags, "--json") !== undefined ? JSON.stringify(current) : current === null ? "(none)" : [current.name, current.controlPlane].map((field) => terminalText(field)).join("\t")); return 0;
  } else {
    const rows = (action === "show" ? [name!] : Object.keys(targets).sort()).map((key) => ({ name: key, ...selected(targets, key) }));
    io.print(ownField(flags, "--json") !== undefined ? JSON.stringify(action === "show" ? rows[0] : rows) : rows.map((row) => `${action === "list" && row.name === defaultName ? "* " : ""}${[row.name, row.controlPlane, row.tokenFile, String(ownField(row, "region") ?? "-")].map((field) => terminalText(field)).join("\t")}`).join("\n")); return 0;
  }
  // A legacy target can itself be named "default"; wrap only that collision, never discard it.
  const data = { ...(Object.hasOwn(targets, "default") ? { version: 1, targets } : targets), ...(defaultName === undefined ? {} : { default: defaultName }) };
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); const temp = `${file}.${randomUUID()}.tmp`;
  try { writeFileSync(temp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600, flag: "wx" }); replaceFileSync(temp, file); }
  finally { rmSync(temp, { force: true }); }
  io.print(action === "use" ? `Default deploy target: ${defaultName ?? "(none)"}.` : `Deploy target ${name} ${action === "add" ? "saved" : "removed"}.`); return 0;
  } finally { if (lock !== undefined) rmSync(lock, { force: true }); }
}
/** Target lookup sees only the caller's OWN OMEGA_HOME and OMEGA_PROFILE, as target administration does;
 * an inherited (prototype) selector never picks a different target store. */
function ownSelectorEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const scoped: NodeJS.ProcessEnv = Object.create(env);
  for (const key of ["OMEGA_PROFILE", "OMEGA_HOME"] as const) {
    Object.defineProperty(scoped, key, { value: Object.hasOwn(env, key) ? ownField(env, key) : undefined, enumerable: true, writable: true, configurable: true });
  }
  return scoped;
}
export function applyDeployTarget(draft: DeployArgs, explicit: ReadonlySet<string>, cwd: string, callerEnv: NodeJS.ProcessEnv): boolean {
  const env = ownSelectorEnv(callerEnv);
  const implicit = !explicit.has("--control-plane") && !explicit.has("--local-docker") && !explicit.has("--platform") && draft.action !== "bundle";
  let name = ownField(draft, "targetName") ?? (implicit ? ownField(env, "OMEGA_DEPLOY_TARGET") : undefined), store: TargetStore | undefined;
  if (name === undefined && implicit) { store = read(path.join(connectHomeDir(env), "deploy-targets.json")); name = ownField(store, "default"); }
  if (name === undefined) return false;
  if (explicit.has("--local-docker") || draft.action === "bundle") return fail("--target selects a remote control plane, not --local-docker or bundle.");
  const target = selected((store ?? read(path.join(connectHomeDir(env), "deploy-targets.json"))).targets, name);
  for (const [field, flag] of [["controlPlane", "--control-plane"], ["tokenFile", "--token-file"], ["region", "--region"]] as const) {
    const value = ownField(draft, field), saved = ownField(target, field);
    const canonical = (v: string | undefined) => v === undefined ? v : field === "controlPlane" ? controlPlaneBase(v).href : field === "tokenFile" ? path.resolve(cwd, v) : v;
    try { if (explicit.has(flag) && canonical(value) !== canonical(saved)) return fail(`${flag} conflicts with --target ${name}.`); }
    catch { return fail(`${flag} conflicts with --target ${name}.`); }
    Object.defineProperty(draft, field, { value: saved, enumerable: true, writable: true, configurable: true });
  }
  Object.defineProperty(draft, "target", { value: "control-plane", enumerable: true, writable: true, configurable: true }); return true;
}
// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { replaceFileSync } from "./replace-file.js";
