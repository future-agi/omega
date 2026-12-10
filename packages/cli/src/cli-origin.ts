/**
 * Which Omega CLI is running: a release npm installed, the self-contained bundle an installer put on
 * this machine, or a source checkout. `omega init` asks, because the answer decides which package a
 * generated project imports and depends on.
 *
 * Only a positive signal makes a CLI a checkout: its own manifest is `packages/cli/package.json` of an
 * Omega workspace (pnpm-workspace.yaml beside `packages/core` named `@omega/core`). Everything else is a
 * built artifact, and a built artifact never names a workspace package: on the public npm registry
 * `@omega/*` belongs to a third party, so a project that imports `@omega/core` runs whatever a stranger
 * published, or whatever a stale tree holds. The answer comes from the CLI's own manifest, never from a
 * walk of the user's directories, so a planted `node_modules/@omega/core` cannot change it.
 *
 * A fourth origin is the runtime image omega deploy stages from a checkout (`pnpm deploy`, agent-server
 * buildRuntimeImage, which writes RUNTIME_IMAGE_MARKER beside the CLI manifest). It is recognised only by
 * that marker, and links the copy of `@omega/core` inside the runtime's own node_modules.
 *
 * Fail-closed: a release identity that is present but unreadable, a bundle manifest with no usable
 * version, a runtime-image marker that does not match its manifest, or a layout that is none of these
 * throws, rather than fall back to a workspace name.
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { parseReleaseIdentity, RELEASE_IDENTITY_FIELD, type ReleaseIdentity } from "./release-identity.js";

/** The manifest name the workspace CLI and the self-contained bundle both carry (internal only). */
export const WORKSPACE_CLI_NAME = "@omega/cli";
/** The bundle's bin (packages/cli/scripts/bundle.mjs writes it; install.sh and the swap check it). */
export const BUNDLE_BIN = "./omega-launch.cjs";
/**
 * The marker file agent-server's buildRuntimeImage writes beside the CLI manifest of a runtime it staged from
 * an Omega checkout with `pnpm deploy` (packages/agent-server/src/deploy/runtime-source.ts writes the same name).
 */
export const RUNTIME_IMAGE_MARKER = "omega-runtime-image.json";
/** The `kind` the runtime-image marker carries. */
export const RUNTIME_IMAGE_MARKER_KIND = "omega-runtime-image";

export type CliOrigin =
  /** npm installed the release package from a registry: its manifest carries the release identity. */
  | { readonly kind: "release"; readonly identity: ReleaseIdentity }
  /** The self-contained bundle (packages/cli/dist-bundle), as an installer or `npm pack` laid it out. */
  | { readonly kind: "bundle"; readonly version: string; readonly manifestDir: string }
  /** A source checkout: the workspace CLI package of an Omega workspace at `root`. */
  | { readonly kind: "checkout"; readonly root: string; readonly coreDir: string }
  /** A runtime image staged from a checkout with `pnpm deploy`: the marked CLI at `root`, its own core copy at `coreDir`. */
  | { readonly kind: "runtime-image"; readonly root: string; readonly coreDir: string };

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

interface Manifest {
  readonly dir: string;
  readonly json: Record<string, unknown>;
}

function realDir(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

/** The package.json nearest `fromDir` (at most `maxHops` levels up), parsed; undefined when none is found. */
function nearestManifest(fromDir: string, maxHops: number): Manifest | undefined {
  let dir = realDir(fromDir);
  for (let hop = 0; hop <= maxHops; hop += 1) {
    const file = path.join(dir, "package.json");
    if (existsSync(file)) {
      let json: unknown;
      try {
        json = JSON.parse(readFileSync(file, "utf8"));
      } catch {
        throw new Error(`omega cannot read its own package manifest at ${file}, so it cannot tell which release it is.`);
      }
      if (json === null || typeof json !== "object" || Array.isArray(json)) {
        throw new Error(`omega's own package manifest at ${file} is not a JSON object.`);
      }
      return { dir, json: json as Record<string, unknown> };
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
  return undefined;
}

function readName(file: string): string | undefined {
  try {
    const json = JSON.parse(readFileSync(file, "utf8")) as unknown;
    const name = json !== null && typeof json === "object" ? (json as Record<string, unknown>)["name"] : undefined;
    return typeof name === "string" ? name : undefined;
  } catch {
    return undefined;
  }
}

/** The checkout whose workspace CLI manifest lives in `manifestDir`, if it is one. */
function checkoutOf(manifestDir: string, manifest: Record<string, unknown>): { root: string; coreDir: string } | undefined {
  if (manifest["name"] !== WORKSPACE_CLI_NAME || path.basename(manifestDir) !== "cli") {
    return undefined;
  }
  const packagesDir = path.dirname(manifestDir);
  if (path.basename(packagesDir) !== "packages") {
    return undefined;
  }
  const root = path.dirname(packagesDir);
  const coreDir = path.join(root, "packages", "core");
  if (!existsSync(path.join(root, "pnpm-workspace.yaml")) || readName(path.join(coreDir, "package.json")) !== "@omega/core") {
    return undefined;
  }
  return { root, coreDir: realDir(coreDir) };
}

/**
 * The runtime image whose CLI manifest lives in `manifestDir`, if its marker says so. No marker: undefined (the
 * caller then refuses as before). A marker that does not match this manifest, or a runtime whose own
 * node_modules holds no `@omega/core` inside it, throws.
 */
function runtimeImageOf(manifestDir: string, manifest: Record<string, unknown>): { root: string; coreDir: string } | undefined {
  const markerFile = path.join(manifestDir, RUNTIME_IMAGE_MARKER);
  if (manifest["name"] !== WORKSPACE_CLI_NAME || !existsSync(markerFile)) {
    return undefined;
  }
  let marker: unknown;
  try {
    marker = JSON.parse(readFileSync(markerFile, "utf8"));
  } catch {
    marker = undefined;
  }
  const version = manifest["version"];
  const cli = marker !== null && typeof marker === "object" ? (marker as Record<string, unknown>)["cli"] : undefined;
  const cliRecord = cli !== null && typeof cli === "object" ? cli as Record<string, unknown> : undefined;
  if (marker === null || typeof marker !== "object" || (marker as Record<string, unknown>)["kind"] !== RUNTIME_IMAGE_MARKER_KIND
    || typeof version !== "string" || !VERSION.test(version) || cliRecord?.["name"] !== manifest["name"] || cliRecord?.["version"] !== version) {
    throw new Error(`${markerFile} does not describe the omega CLI beside it (${String(manifest["name"])} ${String(manifest["version"])}), so omega cannot tell which runtime it is. Rebuild the runtime image.`);
  }
  const coreLink = path.join(manifestDir, "node_modules", "@omega", "core");
  const coreDir = realDir(coreLink);
  if (readName(path.join(coreLink, "package.json")) !== "@omega/core" || !(coreDir === manifestDir || coreDir.startsWith(`${manifestDir}${path.sep}`))) {
    throw new Error(`${markerFile} marks a runtime image, but ${coreLink} is not that runtime's own @omega/core, so omega init cannot link it. Rebuild the runtime image.`);
  }
  return { root: manifestDir, coreDir };
}

function binOf(manifest: Record<string, unknown>): unknown {
  const bin = manifest["bin"];
  return bin !== null && typeof bin === "object" ? (bin as Record<string, unknown>)["omega"] : bin;
}

/**
 * Classify the CLI whose code lives in `fromDir` (the directory of the running module). Throws when the
 * CLI's own manifest cannot say which release it is.
 */
export function detectCliOrigin(fromDir: string, maxHops = 4): CliOrigin {
  const found = nearestManifest(fromDir, maxHops);
  if (found === undefined) {
    throw new Error(`omega found no package manifest above ${fromDir}, so it cannot tell which release it is. Reinstall omega.`);
  }
  const { dir, json } = found;
  const where = path.join(dir, "package.json");
  if (json[RELEASE_IDENTITY_FIELD] !== undefined) {
    const identity = parseReleaseIdentity(json);
    if (identity === undefined) {
      throw new Error(`${where} carries a release identity (${RELEASE_IDENTITY_FIELD}) that is malformed or names a package Omega does not publish. Reinstall omega from its release.`);
    }
    return { kind: "release", identity };
  }
  const checkout = checkoutOf(dir, json);
  if (checkout !== undefined) {
    return { kind: "checkout", ...checkout };
  }
  if (json["name"] === WORKSPACE_CLI_NAME && binOf(json) === BUNDLE_BIN) {
    const version = json["version"];
    if (typeof version !== "string" || !VERSION.test(version)) {
      throw new Error(`${where} is the omega bundle's manifest but has no release version (found ${JSON.stringify(version)}).`);
    }
    return { kind: "bundle", version, manifestDir: dir };
  }
  const runtimeImage = runtimeImageOf(dir, json);
  if (runtimeImage !== undefined) {
    return { kind: "runtime-image", ...runtimeImage };
  }
  throw new Error(`${where} is not omega's own manifest (not a release, the bundle, or an Omega checkout), so omega cannot tell which release it is. Reinstall omega.`);
}
