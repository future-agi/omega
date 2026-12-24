// The project bundle `omega deploy` builds and sends: one concern. Every regular file under the project
// root, in code-unit order of its path, as a deterministic tar.gz (tar.ts): the same tree always gives the same
// bytes and digest. Left out, and reported by name: local state (.omega), installed dependencies
// (node_modules), version control, OS litter and files that commonly hold secrets (.env, .envrc and .env.*, except
// .env.example, and the dotenv file langgraph.json `env` names; keys, certificates, .npmrc, .netrc). The selected output file, when supplied, is local state
// too, matched by path, by real path (a symlinked output folder) and by file identity. With leaveOutEarlierBundles
// (`omega deploy bundle`), every earlier bundle in the project is left out as well, recognized by the exact format
// this module writes, so bundles written into the project never nest. A symbolic link is refused rather than followed.

import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, type Stats } from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { gzipDeterministic, readTar, writeTar, type TarEntry } from "./tar.js";
import { parseBuildOverrides, type BuildOverrides } from "./build-config.js";
import { STUDIO_PROJECT_MANIFEST_FILE } from "@omega/studio-protocol";
import { beginBundleWalk, bundleAllowedSecretFiles, bundleSecretFiles, readBundleInput } from "./bundle-secret-files.js";

export type BundleExclusionReason = "local-state" | "dependencies" | "version-control" | "secret" | "os" | "earlier-bundle";

export interface BundleExclusion {
  readonly path: string;
  readonly reason: BundleExclusionReason;
}

export interface ProjectBundle {
  readonly root: string;
  /** Bundled files, in archive order. */
  readonly files: readonly { readonly path: string; readonly size: number; readonly executable: boolean }[];
  readonly excluded: readonly BundleExclusion[];
  /** The tar.gz that is sent. */
  readonly archive: Buffer;
  /** sha256 of the tar.gz bytes, hex. */
  readonly sha256: string;
  /** sha256 of the uncompressed tar, hex: the same for the same tree whatever zlib compressed it. */
  readonly contentSha256: string;
}

export interface BundleLimits {
  readonly maxBytes?: number;
  readonly maxFiles?: number;
  /** Destination of this bundle; resolved from cwd, and omitted by path or file identity. */
  readonly outputPath?: string;
  /**
   * Leave out every file that is an earlier bundle: a tar.gz with the gzip header gzipDeterministic writes whose tar
   * is byte for byte what writeTar writes for its own entries. Another .tgz, even one with a bundle's name, is kept.
   */
  readonly leaveOutEarlierBundles?: boolean;
  /**
   * `--install-command` / `--build-command` for a control-plane deploy, which has no field for them: the bundled copy
   * of omega.studio.json carries them as its build.install and build.command (the file on disk is not touched).
   */
  readonly buildOverrides?: BuildOverrides;
  /** Relative POSIX paths explicitly allowed to bypass content secret scanning (`--allow-secret-file`). */
  readonly allowSecretFiles?: readonly string[];
}

export const DEFAULT_BUNDLE_MAX_BYTES = 100 * 1024 * 1024;
export const DEFAULT_BUNDLE_MAX_FILES = 20_000;

export class BundleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BundleError";
  }
}

export const EXCLUDED_DIRECTORIES: Readonly<Record<string, BundleExclusionReason>> = {
  ".omega": "local-state",
  ".omega-artifacts": "local-state",
  node_modules: "dependencies",
  ".venv": "dependencies",
  venv: "dependencies",
  __pycache__: "local-state",
  ".pytest_cache": "local-state",
  dist: "local-state",
  ".next": "local-state",
  coverage: "local-state",
  ".git": "version-control",
  ".hg": "version-control",
  ".svn": "version-control",
  secrets: "secret",
  ".secrets": "secret",
  ".ssh": "secret",
  ".aws": "secret",
  ".kube": "secret"
};

/** File names never bundled: an operating system's by exact name, the ones that commonly hold secrets in any letter case. */
export const EXCLUDED_FILES: Readonly<Record<"os" | "kept" | "names" | "startsWith", readonly string[]>> & { readonly patterns: readonly RegExp[] } = {
  os: [".DS_Store", "Thumbs.db"],
  kept: [".env.example"],
  names: [
    ".env", ".envrc", ".dev.vars",
    ".npmrc", ".netrc", ".pypirc", ".htpasswd",
    "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519",
    "credentials.json", "token.json", "secrets.json", "secrets.yaml", "secrets.yml",
    "kubeconfig", "kubeconfig.yaml", "kubeconfig.yml"
  ],
  startsWith: [".env.", ".dev.vars."],
  patterns: [
    /^credentials[^/]*\.json$/i,
    /(?:^|[-_.])service[-_]?account(?:[-_.][^/]*)?\.json$/i,
    /\.tfstate(?:\.backup)?$/i,
    /\.tfvars(?:\.json)?$/i,
    /\.(?:pem|key|p12|pfx|jks|keystore)$/i
  ]
};

/** Why a file is never bundled, or undefined when it is. */
export function fileExclusion(name: string): BundleExclusionReason | undefined {
  if (EXCLUDED_FILES.os.includes(name)) return "os";
  const lower = name.toLowerCase();
  if (EXCLUDED_FILES.kept.includes(lower)) return undefined;
  return EXCLUDED_FILES.names.includes(lower) || EXCLUDED_FILES.startsWith.some((start) => lower.startsWith(start)) ||
    EXCLUDED_FILES.patterns.some((pattern) => pattern.test(name))
    ? "secret" : undefined;
}

// Code or a template that fills a value in, which is no value itself: `{pw}`, `{os.environ["PW"]}`, `${PW}`, `{{pw}}`,
// `$PW`, `%s`, `%(pw)s`, `<password>` and `"+pw+"`. `${PW:-text}` is not one of them, since the text is a value.
const NAME = String.raw`\\?["'][\w.-]{1,64}\\?["']`;
const CODE = String.raw`(?:[\w$.?!()[\]]|\[${NAME}\]|(?:get|getenv|env)\(${NAME}\)){0,200}`;
const PLACEHOLDERS = [
  String.raw`\$?\{(?:\d{0,2}|[A-Za-z_$]${CODE}(?::?-|:\?[\w.-]{0,64})?)\}`,
  String.raw`\$?\{\{[A-Za-z_$][\w$.]{0,200}\}\}`,
  String.raw`\$[A-Za-z_]\w{0,200}`,
  String.raw`%(?:\([\w.-]{1,64}\))?s`,
  String.raw`<[A-Za-z_][\w.-]{0,64}>`,
  String.raw`["'\x60]\+[A-Za-z_$]${CODE}\+["'\x60]`,
].join("|");

// A connection URI with a password, unless the password is placeholders only. The user name may be a shell variable with a
// default (`${DB_USER:-app}`), and a second `@` means that the password goes on after the placeholders.
const URI_USER = String.raw`(?:[^/\s:@]*\$\{\w{1,128}:[-?][^{}\s/:@]*\}){0,8}[^/\s:@]*`;
const URI_PASSWORD = new RegExp(
  String.raw`\b(?:postgres(?:ql)?|rediss?|mongodb(?:\+srv)?):\/\/(?!${URI_USER}(?::(?:${PLACEHOLDERS}){1,16})?@(?![^/\s@"'\x60]{0,1000}@))[^/\s:@]+:[^/\s@]+@`,
  "i",
);

/** High-confidence literal secret shapes refused in bundled text files so real deploys match `--dry-run` safety. */
export const BUNDLE_CONTENT_SECRET_RULES: readonly (readonly [RegExp, string])[] = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/, "an embedded private key"],
  [/\bsk-(?:ant-|proj-|live-|test-)[A-Za-z0-9_-]{16,}/, "an API key"],
  [/\b(?:sk|rk)_live_[A-Za-z0-9]{16,}/, "a live API key"],
  [/\bwhsec_[A-Za-z0-9_-]{16,}/, "a webhook secret"],
  [/\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{20,}/, "a GitHub token"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/, "a GitHub personal access token"],
  [/\bglpat-[A-Za-z0-9_-]{16,}/, "a GitLab token"],
  [/\bhf_[A-Za-z0-9]{20,}/, "a Hugging Face token"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/, "an AWS access key id"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/, "a Google API key"],
  [/\bxox[baprs]-[A-Za-z0-9-]{16,}/, "a Slack token"],
  [/\bnpm_[A-Za-z0-9]{36}\b/, "an npm token"],
  [URI_PASSWORD, "a connection URI with an embedded password"]
];

function bundledFileSecretProblem(rel: string, content: Buffer): string | undefined {
  const lower = path.basename(rel).toLowerCase();
  if ([".example", ".sample", ".template"].some((end) => lower.endsWith(end))) return undefined;
  if (content.length === 0 || content.subarray(0, Math.min(content.length, 8192)).includes(0)) return undefined;
  const text = content.toString("utf8");
  for (const [pattern, label] of BUNDLE_CONTENT_SECRET_RULES) {
    if (pattern.test(text)) {
      return `Refusing to bundle ${rel}: it appears to contain ${label}. Remove the secret from project files and pass it with --secret NAME or --env-file instead.`;
    }
  }
  return undefined;
}

/** Why a directory is never bundled, or undefined when it is. */
export function directoryExclusion(name: string): BundleExclusionReason | undefined {
  return EXCLUDED_DIRECTORIES[name];
}

/** True when a project-relative path would be left out of the bundle. */
export function isExcludedFromBundle(relativePath: string): boolean {
  const parts = relativePath.split("/").filter((part) => part !== "" && part !== ".");
  return parts.slice(0, -1).some((part) => directoryExclusion(part) !== undefined) ||
    (parts.length > 0 && (fileExclusion(parts.at(-1)!) !== undefined || directoryExclusion(parts.at(-1)!) !== undefined));
}

const LANGGRAPH_CONFIG_MAX_BYTES = 1024 * 1024;

/**
 * The project-relative path of the dotenv file the root langgraph.json `env` string names, or undefined: an inline map,
 * no file, or a path outside the project. A langgraph.json that exists but does not parse refuses the bundle (BundleError). The file holds secrets, so it is left out
 * of every bundle whatever its name (`config/prod.secrets`); a project that needs its values on a deployed server
 * gives them as secret references, not as a file in the bundle.
 */
function langGraphEnvFile(root: string): string | undefined {
  const setting = readLangGraphEnvPath(root);
  if (setting === undefined || setting === "") return undefined;
  const relative = path.relative(root, path.resolve(root, setting));
  if (relative === "" || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) return undefined;
  return relative.split(path.sep).join("/");
}

/** The dotenv path declared in the root LangGraph config, without resolving or reading that path. */
export function readLangGraphEnvPath(root: string): string | undefined {
  const config = path.join(root, "langgraph.json");
  const stat = lstatSync(config, { throwIfNoEntry: false });
  if (stat === undefined || !stat.isFile()) return undefined;
  // A langgraph.json that cannot be read as JSON cannot say which file is its dotenv file, so a dotenv file under another
  // name would be bundled: refuse the bundle instead of guessing.
  let parsed: unknown;
  try {
    if (stat.size > LANGGRAPH_CONFIG_MAX_BYTES) throw new Error("too large");
    parsed = JSON.parse(readBundleInput(config));
  } catch {
    throw new BundleError("langgraph.json exists but cannot be read as JSON, so the bundle cannot tell which file is its env file. Fix langgraph.json and deploy again.");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || !Object.hasOwn(parsed, "env")) return undefined;
  const setting = (parsed as Record<string, unknown>)["env"];
  return typeof setting === "string" ? setting : undefined;
}

interface IgnoreRule {
  readonly negated: boolean;
  readonly dirOnly: boolean;
  readonly regex: RegExp;
}

function globToRegExpSource(pattern: string): string {
  let out = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if (/[.+^$()|[\]{}\\]/.test(ch)) {
      out += "\\" + ch;
    } else {
      out += ch;
    }
  }
  return out;
}

function parseIgnoreRules(raw: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const negated = line.startsWith("!");
    let body = negated ? line.slice(1).trim() : line;
    if (body.length === 0) continue;
    const dirOnly = body.endsWith("/");
    if (dirOnly) body = body.replace(/\/+$/, "");
    const anchored = body.startsWith("/") || body.includes("/");
    body = body.replace(/^\/+/, "");
    if (body.length === 0) continue;
    const src = globToRegExpSource(body);
    const regex = anchored
      ? new RegExp("^" + src + "(?:/.*)?$")
      : new RegExp("(?:^|/)" + src + "(?:/.*)?$");
    rules.push({ negated, dirOnly, regex });
  }
  return rules;
}

function loadProjectIgnoreRules(rootAbsolute: string): { rules: readonly IgnoreRule[]; hasNegation: boolean } {
  const rules: IgnoreRule[] = [];
  for (const filename of [".dockerignore", ".omegaignore"]) {
    const filePath = path.join(rootAbsolute, filename);
    let stat: Stats;
    try {
      stat = lstatSync(filePath);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size > LANGGRAPH_CONFIG_MAX_BYTES) continue;
    try {
      rules.push(...parseIgnoreRules(readBundleInput(filePath)));
    } catch {
      continue;
    }
  }
  return { rules, hasNegation: rules.some((r) => r.negated) };
}

const capturedRegExpTest = RegExp.prototype.test;
const capturedReflectApply = Reflect.apply;

function regExpTest(pattern: RegExp, value: string): boolean {
  return capturedReflectApply(capturedRegExpTest, pattern, [value]) as boolean;
}

function matchesIgnoreRules(rules: readonly IgnoreRule[], relPosix: string, isDir: boolean): boolean {
  let ignored = false;
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) {
      if (regExpTest(rule.regex, relPosix) && relPosix.includes("/")) {
        ignored = !rule.negated;
      }
      continue;
    }
    if (regExpTest(rule.regex, relPosix)) {
      ignored = !rule.negated;
    }
  }
  return ignored;
}

function normalizeAllowSecretPath(p: string): string {
  let normalized = p.replaceAll("\\", "/");
  if (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  while (normalized.startsWith("/")) {
    normalized = normalized.slice(1);
  }
  return normalized;
}

export function bundleProject(root: string, limits: BundleLimits = {}): ProjectBundle {
  const maxBytes = limits.maxBytes ?? DEFAULT_BUNDLE_MAX_BYTES;
  const maxFiles = limits.maxFiles ?? DEFAULT_BUNDLE_MAX_FILES;
  const absolute = path.resolve(root);
  const outputPath = limits.outputPath === undefined ? undefined : path.resolve(limits.outputPath);
  // Parent aliases (and hard links) can name the same output with a different path.
  // An output that cannot be stated (absent, or a file where a folder of its path should be) has nothing to match;
  // the command writing it reports why it cannot be written.
  const outputStat = outputPath === undefined ? undefined : statOrUndefined(outputPath);
  // A symlinked folder on the way to the output (or to the root) names the same file by another path. The walk
  // refuses symbolic links below the root, so a project file's real path is the root's real path joined with it.
  const outputReal = outputPath === undefined ? undefined : realPathOfExisting(outputPath);
  beginBundleWalk();
  const secretFile = bundleSecretFiles();
  if (outputReal !== undefined && secretFile?.(outputReal, outputStat)) throw new BundleError("The bundle output would overwrite an excluded file.");
  const rootReal = outputPath === undefined && !secretFile ? absolute : realPathOfExisting(absolute);
  const leaveOutEarlierBundles = limits.leaveOutEarlierBundles === true;
  const dotenvFile = langGraphEnvFile(absolute);
  const entries: TarEntry[] = [];
  const overrides = limits.buildOverrides === undefined ? undefined : parseBuildOverrides(limits.buildOverrides);
  if (overrides !== undefined && overrides.problems.length > 0) throw new BundleError(overrides.problems.join(" "));
  const overrideApplies = overrides !== undefined && (overrides.overrides.install !== undefined || overrides.overrides.command !== undefined);
  const excluded: BundleExclusion[] = [];
  const ignoreMatcher = loadProjectIgnoreRules(absolute);
  const allowedSecretFiles = new Set([
    ...(limits.allowSecretFiles ?? []).map(normalizeAllowSecretPath),
    ...(bundleAllowedSecretFiles() ?? [])
  ]);
  let total = 0;
  const walk = (directory: string, relative: string) => {
    const names = readdirSync(directory).sort(byteOrder);
    for (const name of names) {
      const full = path.join(directory, name);
      const rel = relative === "" ? name : `${relative}/${name}`;
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) {
        const excludedDirReason = directoryExclusion(name);
        if (excludedDirReason !== undefined) {
          excluded.push({ path: `${rel}/`, reason: excludedDirReason });
          continue;
        }
        throw new BundleError(`The project has a symbolic link, which a bundle does not follow: ${rel}. Copy the file in instead.`);
      }
      if (stat.isDirectory()) {
        const reason = directoryExclusion(name);
        if (reason !== undefined) { excluded.push({ path: `${rel}/`, reason }); continue; }
        if (!ignoreMatcher.hasNegation && ignoreMatcher.rules.length > 0 && matchesIgnoreRules(ignoreMatcher.rules, rel, true)) { excluded.push({ path: `${rel}/`, reason: "local-state" }); continue; }
        walk(full, rel);
        continue;
      }
      if (!stat.isFile()) throw new BundleError(`The project has ${rel}, which is neither a file nor a directory.`);
      const isOutput = full === outputPath || (outputReal !== undefined && path.join(rootReal, rel) === outputReal) ||
        (outputStat !== undefined && stat.dev === outputStat.dev && stat.ino === outputStat.ino);
      const reason = fileExclusion(name) ?? (rel === dotenvFile ? "secret" : undefined) ?? (isOutput ? "local-state" : secretFile?.(path.join(rootReal, rel), stat) ? "secret" : undefined) ?? (ignoreMatcher.rules.length > 0 && matchesIgnoreRules(ignoreMatcher.rules, rel, false) ? "local-state" : undefined);
      if (reason !== undefined) { excluded.push({ path: rel, reason }); continue; }
      // Pin the checked file for both header inspection and the archive read; a replacement
      // between lstat and open must not smuggle an excluded file through an ordinary name.
      const fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const opened = fstatSync(fd);
        if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) throw new BundleError("A project file changed while bundling. Retry the deploy.");
        if (secretFile?.(path.join(rootReal, rel), opened)) throw new BundleError("An opened project file is excluded from its bundle.");
        const data = leaveOutEarlierBundles && hasBundleGzipHeader(fd, opened.size) ? readFileSync(fd) : undefined;
        if (data !== undefined && isEarlierBundle(data, maxBytes, maxFiles)) { excluded.push({ path: rel, reason: "earlier-bundle" }); continue; }
        total += opened.size;
        if (total > maxBytes) throw new BundleError(`The project is larger than ${Math.round(maxBytes / 1024 / 1024)} MB without its excluded files; a bundle holds source, not data.`);
        if (entries.length + 1 > maxFiles) throw new BundleError(`The project has more than ${maxFiles} files; a bundle holds source, not data.`);
        const content = data ?? readFileSync(fd);
        const secretProblem = allowedSecretFiles.has(normalizeAllowSecretPath(rel)) ? undefined : bundledFileSecretProblem(rel, content);
        if (secretProblem !== undefined) throw new BundleError(secretProblem);
        const carried = overrideApplies && rel === STUDIO_PROJECT_MANIFEST_FILE ? withBuildOverrides(content, overrides!.overrides) : content;
        entries.push({ path: rel, data: carried, executable: (opened.mode & 0o111) !== 0 });
      } finally { closeSync(fd); }
    }
  };
  walk(absolute, "");
  if (entries.length === 0) throw new BundleError(`Nothing to bundle in ${absolute}.`);
  if (overrideApplies && !entries.some((entry) => entry.path === STUDIO_PROJECT_MANIFEST_FILE)) {
    throw new BundleError(`--install-command and --build-command are carried in ${STUDIO_PROJECT_MANIFEST_FILE}, and this project has none; add one with its entries, or put build.install / build.command in it.`);
  }
  const tar = writeTar(entries);
  const archive = gzipDeterministic(tar);
  return {
    root: absolute,
    files: entries.map((entry) => ({ path: entry.path, size: entry.data.length, executable: entry.executable })),
    excluded, archive, sha256: sha256(archive), contentSha256: sha256(tar)
  };
}

/** The manifest bytes with the run's build.install / build.command in its `build` key (the other keys keep their order). */
function withBuildOverrides(content: Buffer, overrides: BuildOverrides): Buffer {
  let manifest: unknown;
  try { manifest = JSON.parse(content.toString("utf8")); } catch { throw new BundleError(`${STUDIO_PROJECT_MANIFEST_FILE} is not valid JSON, so the build overrides cannot be carried.`); }
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest)) throw new BundleError(`${STUDIO_PROJECT_MANIFEST_FILE} is not an object, so the build overrides cannot be carried.`);
  const body = manifest as Record<string, unknown>;
  const build = body.build ?? {};
  if (build === null || typeof build !== "object" || Array.isArray(build)) throw new BundleError(`${STUDIO_PROJECT_MANIFEST_FILE} build must be an object, so the build overrides cannot be carried.`);
  const merged = { ...build as Record<string, unknown>,
    ...(overrides.install === undefined ? {} : { install: [...overrides.install] }),
    ...(overrides.command === undefined ? {} : { command: [...overrides.command] }) };
  return Buffer.from(`${JSON.stringify({ ...body, build: merged }, null, 2)}\n`, "utf8");
}

/** Plain code-unit order, the same on every platform and locale. */
function byteOrder(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function statOrUndefined(file: string): Stats | undefined {
  try { return statSync(file, { throwIfNoEntry: false }); } catch { return undefined; }
}

/** The real path of a file that may not exist yet: its nearest existing folder resolved, the rest joined on. */
function realPathOfExisting(file: string): string {
  const rest: string[] = [];
  for (let current = file; ; current = path.dirname(current)) {
    try { return path.join(realpathSync(current), ...rest); }
    catch {
      if (path.dirname(current) === current) return file;
      rest.unshift(path.basename(current));
    }
  }
}

/** The fixed gzip header gzipDeterministic writes: magic, deflate, no flags, mtime 0, OS byte 255. Reads 10 bytes. */
function hasBundleGzipHeader(fd: number, size: number): boolean {
  if (size < 20) return false;
  const head = Buffer.alloc(10);
  if (readSync(fd, head, 0, 10, 0) !== 10) return false;
  return head[0] === 0x1f && head[1] === 0x8b && head[2] === 0x08 && head[3] === 0 &&
    head[4] === 0 && head[5] === 0 && head[6] === 0 && head[7] === 0 && head[9] === 0xff;
}

/** True when these bytes are a bundle this module wrote: the tar inside is exactly what writeTar gives for its entries. */
function isEarlierBundle(archive: Buffer, maxBytes: number, maxFiles: number): boolean {
  try {
    // A bundle's tar holds at most maxBytes of data plus a header and padding block per file: bound the gunzip by it.
    const tar = gunzipSync(archive, { maxOutputLength: maxBytes + (maxFiles + 2) * 1024 });
    const files = readTar(tar);
    if (files.length === 0) return false;
    return writeTar(files.map((file) => ({ path: file.path, data: file.data, executable: (file.mode & 0o111) !== 0 }))).equals(tar);
  } catch {
    return false;
  }
}
