/**
 * A copy of omega that pnpm, Yarn or bun installed. npm's commands do not update such a copy, so omega names the
 * command of the program that owns it, and runs nothing itself.
 *
 * pnpm (11 and later) and Yarn (4) install a new version only when it is a day old, unless the person set another
 * time. omega never names the newest version as ready for them before that: `<package>@latest` then installs an older
 * version than the newest, which can be older than the installed one.
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { ownField, regExpExec, regExpTest } from "../own-fields.js";
import { isNewerVersion } from "./release-source.js";

export interface OtherOwner {
  readonly manager: "pnpm" | "Yarn" | "bun";
  /** Installed for the whole account, and not in one project. */
  readonly global: boolean;
  /** Its program holds a new version back for a day, unless the person set another time. */
  readonly waits: boolean;
  /** Yarn 2 or 3: the words of Yarn 4, without the waiting. */
  readonly yarnUp?: true;
}

export const OWNER_WAIT_MS = 24 * 60 * 60 * 1000;

const slashes = (file: string): string => file.replaceAll("\\", "/");

function textOf(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

/** pnpm writes which pnpm made a node_modules folder into that folder. Before pnpm 11 nothing waits. */
function pnpmWaits(modules: string): boolean {
  const made = regExpExec(/pnpm@(\d+)\./u, textOf(path.join(modules, ".modules.yaml")));
  return made === null || Number(made[1]) >= 11;
}

/** Yarn 4 writes 8 or more into its lock file, Yarn 2 and 3 less, and Yarn 1 no such line. No lock file: as Yarn 4. */
function yarnOf(root: string): OtherOwner {
  const lock = textOf(path.join(root, "yarn.lock"));
  const { isYarn1, version } = yarnLockVersion(lock);
  if (isYarn1) return { manager: "Yarn", global: false, waits: false };
  return version !== undefined && version < 8
    ? { manager: "Yarn", global: false, waits: false, yarnUp: true }
    : { manager: "Yarn", global: false, waits: true };
}

/** What the lines under `__metadata:` say. The lines are read one by one, so a very large file takes no longer than its size. */
function yarnLockVersion(lock: string): { readonly isYarn1: boolean; readonly version?: number } {
  let isYarn1 = lock !== "";
  let isInMetadata = false;
  for (let start = 0; start < lock.length; ) {
    const end = lock.indexOf("\n", start);
    const line = lock.slice(start, end === -1 ? lock.length : end);
    start += line.length + 1;
    if (line.startsWith("__metadata:")) {
      isYarn1 = false;
      isInMetadata = end !== -1 && (line === "__metadata:" || line === "__metadata:\r");
    } else if (isInMetadata && line.startsWith(" ")) {
      const version = line.includes("version: ") ? regExpExec(/^ +version: (\d+)/u, line) : null;
      if (version !== null) return { isYarn1, version: Number(version[1]) };
    } else isInMetadata = false;
  }
  return { isYarn1 };
}

/** Whether the project of `cwd`, or one above it, has exactly the copy in `packageDir`. */
function projectHas(cwd: string, packageDir: string): boolean {
  const name = packageDir.slice(slashes(packageDir).lastIndexOf("/node_modules/") + 1);
  for (let at = path.resolve(cwd); ; at = path.dirname(at)) {
    try {
      if (realpathSync(path.join(at, name)) === packageDir) return true;
    } catch {
      // no such folder here
    }
    if (path.dirname(at) === at) return false;
  }
}

/**
 * Who installed the copy in `packageDir` (its real path), when it was not npm; `entry` is the path it was started by.
 * pnpm 11 and later start a global copy by its path in the store, which a project can use too (enableGlobalVirtualStore).
 * Undefined for npm's own copies and for a copy nobody left a trace beside.
 */
export function otherOwnerOf(
  packageDir: string,
  entry = packageDir,
  cwd = process.cwd(),
): OtherOwner | undefined {
  const real = slashes(packageDir);
  const paths = `${real}\n${slashes(entry)}`;
  const store = real.indexOf("/.pnpm/");
  if (store !== -1 || regExpTest(/\/store\/v\d+\/links\//u, real)) {
    const old = regExpTest(/\/global\/[1-9]\d*\//u, paths); // pnpm 10 and earlier: `<home>/global/5/`
    return {
      manager: "pnpm",
      global:
        old ||
        regExpTest(/\/global\/v\d+\//u, paths) ||
        (store === -1 && !projectHas(cwd, packageDir)),
      waits: !old && (store === -1 || pnpmWaits(real.slice(0, store))),
    };
  }
  if (regExpTest(/\/yarn\/(?:data\/)?global\/node_modules\//iu, real))
    return { manager: "Yarn", global: true, waits: false }; // only Yarn 1 has global packages
  const yarn = regExpExec(/^(.*?)\/\.yarn\/(?:berry|cache|unplugged|__virtual__)\//mu, paths);
  if (yarn !== null) return yarnOf(yarn[1] ?? "");
  if (regExpTest(/\/install\/global\/node_modules\//u, real))
    return { manager: "bun", global: true, waits: false };
  if (real.includes("/node_modules/.bun/")) return { manager: "bun", global: false, waits: false }; // bun's own store
  const at = real.lastIndexOf("/node_modules/");
  if (at === -1) return undefined;
  const root = real.slice(0, at);
  const modules = path.join(root, "node_modules");
  const has = (name: string): boolean => existsSync(path.join(root, name));
  if (existsSync(path.join(modules, ".package-lock.json"))) return undefined; // npm filled this folder
  if (existsSync(path.join(modules, ".modules.yaml")))
    return { manager: "pnpm", global: false, waits: pnpmWaits(modules) };
  if (has("yarn.lock")) return yarnOf(root);
  if (has("bun.lock") || has("bun.lockb")) return { manager: "bun", global: false, waits: false };
  return undefined;
}

/** The owner's own update command. With pnpm and Yarn it is right only once the new version is old enough for them. */
export function ownerUpdateCommand(owner: OtherOwner, packageName: string): string {
  const global = owner.global ? " -g" : "";
  if (owner.manager === "pnpm") return `pnpm update${global} --latest ${packageName}`;
  if (owner.manager === "bun") return `bun update${global} --latest ${packageName}`;
  if (owner.waits || owner.yarnUp === true) return `yarn up ${packageName}`;
  return `yarn${owner.global ? " global" : ""} upgrade --latest ${packageName}`;
}

/** The owner's command for one version a person names: the way back to an earlier one. */
export function ownerInstallCommand(
  owner: OtherOwner,
  packageName: string,
  version: string,
): string {
  const wanted = `${packageName}@${version}`;
  if (owner.manager === "Yarn") return `yarn${owner.global ? " global" : ""} add ${wanted}`;
  return `${owner.manager} add${owner.global ? " -g" : ""} ${wanted}`;
}

/** How a person starts the copy of a project: the words before `chat`. */
export function ownerRunWords(owner: OtherOwner): readonly string[] {
  if (owner.global) return ["omega"];
  if (owner.manager === "pnpm") return ["pnpm", "exec", "omega"];
  return owner.manager === "Yarn" ? ["yarn", "omega"] : ["bunx", "omega"];
}

/** What the registry says about a package: its newest version, and when each one came out. */
export interface VersionTimes {
  readonly latest: string;
  readonly time: Readonly<Record<string, unknown>>;
}

/** The times in npm's answer for a package, without versions that were taken back: npm keeps their times. */
export function timesOf(answer: unknown): VersionTimes | undefined {
  const part = (of: unknown, key: string): unknown =>
    of !== null && typeof of === "object" ? ownField(of, key) : undefined;
  const latest = part(part(answer, "dist-tags"), "latest");
  const time = part(answer, "time");
  const versions = part(answer, "versions");
  if (typeof latest !== "string" || time === null || typeof time !== "object") return undefined;
  if (versions === null || typeof versions !== "object") return undefined;
  const there = Object.entries(time).filter(([version]) => Object.hasOwn(versions, version));
  return { latest, time: Object.fromEntries(there) };
}

/** When `version` came out, or undefined. */
export function cameOut(times: VersionTimes, version: string): Date | undefined {
  const at = Object.hasOwn(times.time, version) ? times.time[version] : undefined;
  const date = new Date(typeof at === "string" ? at : "");
  return Number.isNaN(date.getTime()) ? undefined : date;
}

/** The newest released version, up to the latest one, that is old enough for a program that waits a day. */
export function oldEnough(times: VersionTimes, now: number): string | undefined {
  let best: string | undefined;
  for (const version of Object.keys(times.time)) {
    if (!regExpTest(/^\d+\.\d+\.\d+$/u, version) || isNewerVersion(times.latest, version)) continue;
    const at = cameOut(times, version);
    if (at === undefined || now - at.getTime() < OWNER_WAIT_MS) continue;
    if (best === undefined || isNewerVersion(best, version)) best = version;
  }
  return best;
}

/** A time in the person's own clock and time zone. */
export function localTime(at: Date): string {
  return at.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });
}
