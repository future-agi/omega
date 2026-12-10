// What the local runtime image is built from: one concern. omega deploy builds it from the omega that is
// running, as @omega/studio's module-scope decides, never from a directory found by walking up from it:
//   - built in an Omega checkout: `pnpm deploy --prod` stages the CLI with its production dependencies (offline
//     when the store has them), and pnpm runs only in that checkout;
//   - anywhere else (the published package, or the bundle an installer laid out): omega's own installed package
//     is self-contained, so its files (package.json and its manifest's `files`, every one a regular file or
//     directory inside the package, no symlink) are copied as they are. Nothing is installed or run to stage it.
// The staging directory is omega's own: the checkout's ignored .omega/ tree, or a fresh temporary directory,
// never the user's project or anything above it.

import { copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { omegaCheckoutRoot, ownPackage, ownPackageFile, spawnInCheckout } from "@omega/studio";
import { DockerError } from "./docker-runner.js";

export type RuntimeSource =
  /** An Omega checkout: the CLI is staged with `pnpm deploy`, and the image runs its dist/index.js. */
  | { readonly kind: "checkout"; readonly root: string }
  /** omega's own installed package (`name` at `version`): copied as it is, and the image runs its `omega` bin. */
  | { readonly kind: "package"; readonly root: string; readonly name: string; readonly version: string; readonly bin: string };

/**
 * The marker a runtime staged from a checkout carries beside its CLI manifest, so the CLI inside the image knows it
 * is a runtime image and which CLI it is (@omega/cli reads it in cli-origin.ts under the same name). Anything that
 * copies the runtime elsewhere must copy this file with package.json, or `omega init` there refuses as before. A
 * package source is never marked: it already carries its own release or bundle identity.
 */
export const RUNTIME_IMAGE_MARKER = "omega-runtime-image.json";

/** Write the runtime-image marker for the CLI staged at `target` (its package.json names the CLI). */
export function writeRuntimeImageMarker(target: string): void {
  const manifest = stagedPackageJson(path.join(target, "package.json"));
  const marker = { schemaVersion: 1, kind: "omega-runtime-image", source: "checkout", cli: { name: manifest["name"], version: manifest["version"] } };
  writeFileSync(path.join(target, RUNTIME_IMAGE_MARKER), `${JSON.stringify(marker, null, 2)}\n`);
}

/** Where the image's `omega` command starts, relative to the staged directory (/srv/omega in the image). */
export const CHECKOUT_RUNTIME_ENTRY = "dist/index.js";

/** The runtime source of the omega running this module. */
export function runtimeSource(anchor: string | URL = import.meta.url): RuntimeSource {
  const root = omegaCheckoutRoot(anchor);
  if (root !== undefined) return { kind: "checkout", root };
  const own = ownPackage(anchor);
  const binField = own.manifest["bin"];
  const bin = typeof binField === "string" ? binField : (binField as Record<string, unknown> | null | undefined)?.["omega"];
  const name = own.manifest["name"];
  const version = own.manifest["version"];
  if (typeof bin !== "string" || typeof name !== "string" || typeof version !== "string" || !Array.isArray(own.manifest["files"])) {
    throw new DockerError(`omega's package at ${own.root} is not an installed omega CLI (its manifest has no omega bin, name, version or files), ` +
      "so the runtime image cannot be built from it. Reinstall omega, or pass --runtime-image.");
  }
  ownPackageFile(anchor, bin);
  return { kind: "package", root: own.root, name, version, bin: path.posix.normalize(bin.split(path.sep).join("/")) };
}

/** How a log line names the source. */
export function describeRuntimeSource(source: RuntimeSource): string {
  return source.kind === "checkout" ? `the Omega checkout at ${source.root}` : `this omega's own package (${source.name} ${source.version})`;
}

/** The entry the image's `omega` command runs, relative to the staged directory. */
export function runtimeEntry(source: RuntimeSource): string {
  return source.kind === "checkout" ? CHECKOUT_RUNTIME_ENTRY : source.bin.replace(/^\.\//, "");
}

/** The directory a staging directory is made in: the checkout's .omega/, or the system temporary directory. */
export function stagingParent(source: RuntimeSource): string {
  if (source.kind === "package") return tmpdir();
  const parent = path.join(source.root, ".omega");
  mkdirSync(parent, { recursive: true });
  return parent;
}

/** Stage the runtime's files into `target` (which must not exist yet). */
export async function stageRuntime(source: RuntimeSource, target: string, anchor: string | URL = import.meta.url, onLine?: (line: string) => void): Promise<void> {
  if (source.kind === "checkout") {
    await stageCheckout(anchor, target, onLine);
    return;
  }
  const own = ownPackage(anchor);
  if (own.root !== source.root) throw new DockerError(`The runtime is built only from the omega that is running (${own.root}), not ${source.root}.`);
  mkdirSync(target, { recursive: true });
  for (const entry of ["package.json", ...(own.manifest["files"] as unknown[])]) {
    if (typeof entry !== "string" || entry.includes("*")) throw new DockerError(`omega's package manifest lists ${JSON.stringify(entry)} in files, which a runtime cannot be staged from.`);
    copyOwn(ownPackageFile(anchor, entry), path.join(target, entry), source.root);
  }
}

/** Copy a file or directory of the package, refusing anything that is not a regular file or directory. */
function copyOwn(from: string, to: string, root: string): void {
  const stat = lstatSync(from);
  if (stat.isDirectory()) {
    mkdirSync(to, { recursive: true });
    for (const name of readdirSync(from).sort()) copyOwn(path.join(from, name), path.join(to, name), root);
    return;
  }
  if (!stat.isFile()) throw new DockerError(`${path.relative(root, from)} in omega's package is not a regular file (a symlink or device), so it is not copied into the runtime.`);
  mkdirSync(path.dirname(to), { recursive: true });
  copyFileSync(from, to);
}

function stageCheckout(anchor: string | URL, target: string, onLine?: (line: string) => void): Promise<void> {
  const args = ["--filter=@omega/cli", "deploy", "--prod", "--legacy", "--prefer-offline", target];
  return new Promise((resolve, reject) => {
    const { child } = spawnInCheckout(anchor, "pnpm", args, { stdio: ["ignore", "pipe", "pipe"], env: process.env });
    let tail = "";
    const take = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      tail = (tail + text).slice(-4_000);
      if (onLine !== undefined) for (const line of text.split("\n")) if (line.trim() !== "" && !line.includes("Failed to create bin")) onLine(line);
    };
    child.stdout?.on("data", take);
    child.stderr?.on("data", take);
    child.on("error", (error) => reject(new DockerError(`Could not run pnpm to stage the runtime: ${error.message}`)));
    child.on("close", (code) => code === 0 ? resolve() : reject(new DockerError(`pnpm ${args.join(" ")} failed (exit ${code}): ${tail.trim().split("\n").slice(-6).join("\n")}`)));
  });
}

/** The staged CLI's package.json; when it is not JSON, the error names the file and why, never its text. */
function stagedPackageJson(file: string): Record<string, unknown> {
  const text = readFileSync(file, "utf8");
  try { return JSON.parse(text) as Record<string, unknown>; }
  catch (error) { throw new Error(`${file} is not valid JSON: ${jsonParseReason(error, text)}`); }
}

import { jsonParseReason } from "@omega/studio";
