/**
 * @module sandbox-build-caches
 *
 * Where build tools and package managers keep what they download, for a command that a {@link LocalSandbox} runs under
 * shell confinement.
 *
 * Such a command may write the project and its own temp directory. Most tools keep a cache in the home folder and stop
 * when they cannot write there: `go test` as soon as one line has changed, `uv run`, `mvn`, `gradle`, `cargo` with a
 * package that is not downloaded yet. `sandbox-npm-cache.ts` does the same for npm.
 *
 * - **One folder per project.** The policy's {@link BUILD_CACHES} names it. It is the one more place a command may write, and it
 *   stays between runs. The person's own caches stay closed for writing, so no project can put anything into another's builds.
 * - **By name.** Each tool is told by its own variable, only for its cache. `XDG_CACHE_HOME` would move everything, also
 *   browsers and models that are there and can be read.
 * - **What somebody set stands.** A variable that the command's environment has is left alone, and so is a tool whose usual
 *   place the command may write anyway. What the shell's start files set comes later and wins.
 * - **What is there is used.** What the project's lock file names and the person has already is linked into the folder
 *   (`sandbox-build-cache-links.ts`), or the tool is told to read the person's cache too.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { ownField } from "./own-fields.js";
import {
  type CacheLinks,
  cargoHasAll,
  linkCargo,
  linkEach,
  linkFiles,
  linkGoModules,
  linkWrapper,
  namesIn,
} from "./sandbox-build-cache-links.js";
import { canonicalizeForPolicy } from "./sandbox-kernel-rules.js";
import { isWritable } from "./sandbox-npm-cache.js";

// These stand where they are loaded with the sandbox itself; this file is loaded when a held command starts.
export {
  BUILD_CACHES,
  buildCachesOf,
  isWritable,
  makeBuildCaches,
  type SandboxBuildCaches,
} from "./sandbox-npm-cache.js";

/** `cache`: the platform's cache folder. `dot`: `~/.cache` on every platform. `home`: the home folder. */
type Base = "cache" | "dot" | "home";

/** A tool that needs no more than another folder. `[variable, its name in the project's folder, base, usual place]` */
const PLAIN: readonly (readonly [string, string, Base, string, darwin?: string])[] = [
  ["GOCACHE", "go-build", "cache", "go-build"],
  ["UV_CACHE_DIR", "uv", "dot", "uv"],
  ["PIP_CACHE_DIR", "pip", "cache", "pip"],
  ["PRE_COMMIT_HOME", "pre-commit", "dot", "pre-commit"],
  ["DENO_DIR", "deno", "cache", "deno"],
  ["YARN_GLOBAL_FOLDER", "yarn", "home", ".yarn/berry"],
  ["BUNDLE_USER_CACHE", "bundle", "home", ".bundle/cache"],
  [
    "VIRTUALENV_OVERRIDE_APP_DATA",
    "virtualenv",
    "home",
    ".local/share/virtualenv",
    "Library/Application Support/virtualenv",
  ],
  ["COMPOSER_CACHE_DIR", "composer", "cache", "composer"],
  ["CCACHE_DIR", "ccache", "cache", "ccache"],
  ["SCCACHE_DIR", "sccache", "cache", "sccache", "Mozilla.sccache"],
  ["ZIG_GLOBAL_CACHE_DIR", "zig", "dot", "zig"],
  ["electron_config_cache", "electron", "cache", "electron"],
];

/** Programs that a package downloads for itself: each version is a folder, `depth` folders down, and those that are there are linked. */
const PROGRAMS: readonly (readonly [string, string, Base, string, depth: number])[] = [
  ["PLAYWRIGHT_BROWSERS_PATH", "ms-playwright", "cache", "ms-playwright", 1],
  ["PUPPETEER_CACHE_DIR", "puppeteer", "dot", "puppeteer", 2],
  ["CYPRESS_CACHE_FOLDER", "cypress", "cache", "Cypress", 1],
  ["COREPACK_HOME", "corepack", "dot", "node/corepack", 3],
];

export interface SandboxBuildCachesInput {
  /** The project's folder for caches; it is there already. */
  readonly directory: string;
  readonly root: string;
  readonly cwd: string;
  /** What the command may write without that folder: the canonical paths of the shell plan. */
  readonly writableRoots: readonly string[];
  readonly platform?: NodeJS.Platform;
  /** `false`: only the variables, for a command that is looked at and not started. */
  readonly link?: boolean;
}

/**
 * Tells the tools in `env`, the environment a confined command will get, where their caches are. The answer: what the folder still
 * lacks of the things the person has, for a held helper to make before the command starts.
 */
export async function applySandboxBuildCaches(
  env: NodeJS.ProcessEnv,
  input: SandboxBuildCachesInput,
): Promise<CacheLinks | undefined> {
  const links: CacheLinks | undefined =
    input.link === false ? undefined : { base: input.directory, make: [], drop: [] };
  const { directory } = input,
    platform = input.platform ?? process.platform;
  const has = (name: string): string | undefined => {
    const value = ownField(env, name);
    return value === undefined || value === "" ? undefined : value;
  };
  const home = has("HOME") ?? homedir();
  if (home === "" || isWritable(home, input.writableRoots)) return links;
  const dot =
    platform === "darwin"
      ? path.join(home, ".cache")
      : (has("XDG_CACHE_HOME") ?? path.join(home, ".cache"));
  const bases = {
    home,
    dot,
    cache: platform === "darwin" ? path.join(home, "Library", "Caches") : dot,
  };
  const mine = (name: string): string => path.join(directory, name);
  const set = (name: string, value: string): void => {
    env[name] = value;
  };
  /** Whether `name` is still to be set: nobody has set it, and the tool's own place cannot be written. */
  const free = (name: string, theirs: string): boolean =>
    has(name) === undefined && !isWritable(theirs, input.writableRoots);

  for (const [name, folder, base, place, darwin] of PLAIN) {
    const theirs = path.join(bases[base], platform === "darwin" ? (darwin ?? place) : place);
    if (free(name, theirs)) set(name, mine(folder));
  }
  for (const [name, folder, base, place, depth] of PROGRAMS) {
    const theirs = path.join(bases[base], place);
    if (!free(name, theirs)) continue;
    linkEach(links, theirs, folder, depth);
    set(name, mine(folder));
  }

  const go = goSettings(has, home, platform);
  if (free("GOMODCACHE", go.modules)) {
    await linkGoModules(links, go.modules, path.join("go", "pkg", "mod"), input);
    set("GOMODCACHE", mine("go/pkg/mod"));
    // Go checks a new module against a list that it keeps below GOPATH, and has no variable for that list alone. Its programs
    // are found and installed where they always were. A project of the old kind lies in GOPATH itself.
    if (has("GOPATH") === undefined && !isWithin(go.path, input.root)) {
      linkFiles(links, go.path, "go", ["bin"]);
      set("GOPATH", mine("go"));
      if (go.programs === undefined) set("GOBIN", path.join(go.path, "bin"));
    }
  }

  // Cargo builds every package anew when its own folder is another one, so it changes only when something is to be downloaded.
  const cargo = has("CARGO_HOME") ?? path.join(home, ".cargo");
  if (free("CARGO_HOME", cargo) && !cargoHasAll(cargo, input)) {
    linkFiles(links, cargo, "cargo", ["config.toml", "config", "bin"]);
    linkCargo(links, cargo, "cargo", input);
    set("CARGO_HOME", mine("cargo"));
    // `cargo install` is for the person's own folder, and says so when it cannot write there.
    if (has("CARGO_INSTALL_ROOT") === undefined) set("CARGO_INSTALL_ROOT", cargo);
  }

  const gradle = path.join(home, ".gradle");
  if (free("GRADLE_USER_HOME", gradle)) {
    linkFiles(links, gradle, "gradle", [
      "gradle.properties",
      "init.gradle",
      "init.gradle.kts",
      "init.d",
      "jdks",
    ]);
    linkWrapper(links, gradle, "gradle");
    set("GRADLE_USER_HOME", mine("gradle"));
    const kept = path.join(gradle, "caches");
    if (has("GRADLE_RO_DEP_CACHE") === undefined && existsSync(path.join(kept, "modules-2")))
      set("GRADLE_RO_DEP_CACHE", kept);
  }

  const maven = path.join(home, ".m2");
  const repository = mavenRepository(maven, home);
  // `mvn` splits its options at every space.
  if (
    !isWritable(repository, input.writableRoots) &&
    !/\s/u.test(`${directory}${repository}${home}`)
  ) {
    const options = `-Dmaven.repo.local=${mine("maven")} -Dmaven.repo.local.tail=${repository}`;
    // On Linux a held command is root of its own namespace, and Java then takes root's home folder, with no settings in it.
    const own = platform === "linux" ? `-Duser.home=${home} ${options}` : options;
    for (const [name, value] of [
      ["MAVEN_OPTS", own],
      ["MAVEN_ARGS", options],
    ] as const) {
      const now = has(name);
      if (now?.includes("maven.repo.local") !== true)
        set(name, now === undefined ? value : `${now} ${value}`);
    }
    if (free("MAVEN_USER_HOME", maven)) {
      linkWrapper(links, maven, "maven-wrapper");
      set("MAVEN_USER_HOME", mine("maven-wrapper"));
    }
  }

  // The Python that uv downloads, where it has none of its own yet. One that is there stays where it is: a project's
  // environment names the place of its Python.
  const data = has("XDG_DATA_HOME") ?? path.join(home, ".local", "share");
  const pythons = path.join(data, "uv", "python");
  if (
    free("UV_PYTHON_INSTALL_DIR", pythons) &&
    !namesIn(pythons).some((name) => !name.startsWith("."))
  )
    set("UV_PYTHON_INSTALL_DIR", mine("uv-python"));

  // Where pnpm cannot write to its folder, it puts its store into the project. One that is there already goes on being used:
  // pnpm takes no other store for packages it has installed.
  const pnpm = platform === "darwin" ? path.join(home, "Library", "pnpm") : path.join(data, "pnpm");
  if (free("PNPM_HOME", pnpm) && !existsSync(path.join(input.root, ".pnpm-store")))
    set("PNPM_HOME", mine("pnpm"));

  const nuget = path.join(home, ".nuget", "packages");
  if (free("NUGET_PACKAGES", nuget)) {
    set("NUGET_PACKAGES", mine("nuget"));
    if (has("NUGET_FALLBACK_PACKAGES") === undefined && existsSync(nuget))
      set("NUGET_FALLBACK_PACKAGES", nuget);
    if (has("NUGET_HTTP_CACHE_PATH") === undefined)
      set("NUGET_HTTP_CACHE_PATH", mine("nuget-http"));
  }

  const poetry = path.join(bases.cache, "pypoetry");
  if (free("POETRY_CACHE_DIR", poetry)) {
    set("POETRY_CACHE_DIR", mine("poetry"));
    // The environments of all projects are in that cache too: those that are there go on being used.
    if (has("POETRY_VIRTUALENVS_PATH") === undefined)
      linkEach(links, path.join(poetry, "virtualenvs"), path.join("poetry", "virtualenvs"), 1);
  }
  return links;
}

/** Whether a command that could not write `place` gets a folder of its own for it from now on: cargo, once its lock file names a new package. */
export function hasFolderNextTime(
  place: string,
  env: NodeJS.ProcessEnv,
  project: { readonly root: string; readonly cwd: string },
): boolean {
  if (ownField(env, "CARGO_HOME") !== undefined) return false;
  const cargo = canonicalizeForPolicy(path.join(ownField(env, "HOME") ?? homedir(), ".cargo"));
  return place.startsWith(`${cargo}${path.sep}`) && !cargoHasAll(cargo, project);
}

/** Where go keeps the modules: its variables, those that `go env -w` wrote down, or the usual place. */
function goSettings(
  has: (name: string) => string | undefined,
  home: string,
  platform: NodeJS.Platform,
): { readonly modules: string; readonly path: string; readonly programs?: string | undefined } {
  const config =
    platform === "darwin"
      ? path.join(home, "Library", "Application Support")
      : (has("XDG_CONFIG_HOME") ?? path.join(home, ".config"));
  const written = readText(path.join(config, "go", "env"));
  const of = (name: string): string | undefined =>
    has(name) ??
    written
      .split("\n")
      .find((line) => line.startsWith(`${name}=`))
      ?.slice(name.length + 1)
      .trim();
  const first = of("GOPATH")?.split(path.delimiter)[0],
    named = of("GOMODCACHE");
  const place = first !== undefined && path.isAbsolute(first) ? first : path.join(home, "go");
  return {
    path: place,
    programs: of("GOBIN"),
    modules: named !== undefined && path.isAbsolute(named) ? named : path.join(place, "pkg", "mod"),
  };
}

/** The person's Maven repository: the one their settings name, or the usual place. */
function mavenRepository(maven: string, home: string): string {
  const named = /<localRepository>\s*([^<]+?)\s*<\/localRepository>/u
    .exec(readText(path.join(maven, "settings.xml")).replace(/<!--[\s\S]*?-->/gu, ""))?.[1]
    ?.replace(/\$\{user\.home\}/gu, () => home);
  return named !== undefined && path.isAbsolute(named) ? named : path.join(maven, "repository");
}

function readText(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

const isWithin = (folder: string, place: string): boolean =>
  place === folder || place.startsWith(folder.endsWith(path.sep) ? folder : `${folder}${path.sep}`);
