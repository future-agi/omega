import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import path from "node:path";
import { regExpReplace, regExpTest } from "./own-fields.js";

export class LegacyControlPlaneTokenSelectionError extends Error {
  readonly code = "ELEGACYTOKENUNBOUND";
  constructor(readonly legacyTokenCandidate: string) {
    super(`ELEGACYTOKENUNBOUND: legacy deployment token candidate ${legacyTokenCandidate}.` + legacyTokenMigrationNote(legacyTokenCandidate, "") + " No remote request was made.");
    this.name = "LegacyControlPlaneTokenSelectionError";
  }
}

/**
 * Trunk stored only a token, not origin metadata. No origin can be inferred for ANY legacy file.
 * This function returns an unbound candidate path, NEVER an authoritative tokenFile.
 * The legacy path hash is retained exactly, so only the requested old base-path entry is considered.
 * This is a path lookup, not a credential read/import: no mkdir, chmod, copy, rename or token read.
 */
export function legacyControlPlaneTokenFile(root: string, base: URL, name: string, id: string): string | null {
  if (id === "") throw new Error("Missing deployment id for token storage.");
  const hostKey = base.pathname === "/" || base.pathname === "" ? base.host :
    `${base.host}_${createHash("sha256").update(base.pathname).digest("hex").slice(0, 16)}`;
  const components = [".omega", "deploy", "control-plane", hostKey, name,
    regExpReplace(encodeURIComponent(id), /\./g, "%2E"), "token"];
  if (regExpTest(/^origin-v1-[a-f0-9]{64}$/, hostKey)) return null; let target = root;
  for (let index = 0; index < components.length; index++) {
    target = path.join(target, components[index]!);
    const info = lstatSync(target, { throwIfNoEntry: false });
    if (info === undefined) return null;
    if (info.isSymbolicLink()) throw Object.assign(new Error("Refusing symbolic link in legacy deployment token path."), { code: "ELOOP" });
    if (index === components.length - 1 ? !info.isFile() : !info.isDirectory()) {
      throw Object.assign(new Error("Legacy deployment token path has an unexpected file type."), { code: "EISDIR" });
    }
  }
  // Scheme-free names and underscore/path aliases carry NO origin authority. Report only a
  // candidate; an origin-v1-looking host is excluded above so new stores are never mislabelled.
  // Candidate discovery deliberately does not choose a historical scheme or port.
  // Selection and authentication happen separately, before explicit adoption can publish.
  // In particular, default HTTPS is not evidence about the origin that wrote this path.
  return target;
}

/** Pure, value-free copy shared by success and failure recovery output. */
export function legacyTokenMigrationNote(available: string | null, canonical: string): string {
  return available !== null && available !== canonical
    ? " Legacy token candidate: saved by an earlier version; its origin is not recorded. Verify its intended origin and deployment, then explicitly select this candidate with --token-file when running omega deploy for that origin and project. For deployment-access credentials, supply management authentication separately with OMEGA_CONTROL_PLANE_TOKEN; when a legacy candidate is selected, that environment credential authenticates the request if set. Only after a successful authenticated operation and a matching returned deployment identity is it copied into the verified origin-v1 slot (if absent); the earlier file is unchanged."
    : "";
}


/** Missing authentication is refused before any request. Inspect names/types only, never bytes. */
export function missingControlPlaneCredential(projectPath: string, baseUrl: string, name?: string): Error {
  const missing = () => new Error("--control-plane needs --token-file <path> or OMEGA_CONTROL_PLANE_TOKEN holding the control plane's token.");
  try {
    const base = controlPlaneBase(credentialOriginUrl(baseUrl, true).href);
    const root = realpathSync(path.basename(projectPath) === "omega.studio.json" ? path.dirname(projectPath) : projectPath);
    const host = base.pathname === "/" || base.pathname === "" ? base.host : `${base.host}_${createHash("sha256").update(base.pathname).digest("hex").slice(0, 16)}`;
    if (regExpTest(/^origin-v1-[a-f0-9]{64}$/, host)) return missing();
    const parents = [".omega", "deploy", "control-plane", host];
    const directory = existingPath(root, parents, false);
    if (directory === null) return missing();
    const names = name === undefined ? readdirSync(directory) : [name];
    for (const entryName of names) {
      if (!regExpTest(DEPLOYMENT_NAME_PATTERN, entryName)) continue;
      const named = existingPath(root, [...parents, entryName], false);
      if (named === null) continue;
      for (const entryId of readdirSync(named)) {
        let id: string;
        try { id = decodeURIComponent(entryId); } catch { continue; }
        if (id === "" || regExpReplace(encodeURIComponent(id), /\./g, "%2E") !== entryId) continue;
        const boundKey = `origin-v1-${createHash("sha256").update(base.origin).digest("hex")}`;
        if (existingPath(root, [".omega", "deploy", "control-plane", boundKey, entryName, entryId, "token"], true) !== null) continue;
        const candidate = legacyControlPlaneTokenFile(root, base, entryName, id);
        if (candidate !== null) return new LegacyControlPlaneTokenSelectionError(candidate);
      }
    }
  } catch { /* Unreadable/unverified metadata never permits implicit authentication. */ }
  return missing();
}

function existingPath(root: string, components: readonly string[], file: boolean): string | null {
  let target = root;
  for (let index = 0; index < components.length; index++) {
    target = path.join(target, components[index]!);
    const info = lstatSync(target, { throwIfNoEntry: false });
    if (info === undefined) return null;
    if (info.isSymbolicLink() || (file && index === components.length - 1 ? !info.isFile() : !info.isDirectory())) {
      throw new Error("Unverified deployment token recovery path.");
    }
  }
  return target;
}

// Imported last (imports are hoisted)
import { readdirSync, realpathSync } from "node:fs";
import { controlPlaneBase, DEPLOYMENT_NAME_PATTERN } from "@omega/agent-server";
import { credentialOriginUrl } from "./store-environment.js";
