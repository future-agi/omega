// One-time deployment credentials stay on disk, never in the CLI's result or diagnostic objects.
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync,
  realpathSync, renameSync, unlinkSync, writeFileSync
} from "node:fs";
import path from "node:path";
import { controlPlaneBase, DEPLOYMENT_NAME_PATTERN } from "@omega/agent-server";
import { regExpReplace, regExpTest } from "./own-fields.js";

/** Preflight the namespace before POST; select the credential only by the returned deployment id. */
export function controlPlaneTokenStore(projectRoot: string, baseUrl: string, name: string): {
  file(id: string): string;
  existingFile(id: string): string | null; legacyTokenCandidate(id: string): string | null; selectedLegacyFile(file: string): { file: string; id: string } | null; adopt(token: string, id: string): string;
  save(token: string, id: string): string;
} {
  const base = controlPlaneBase(credentialOriginUrl(baseUrl, true).href);
  const host = base.host;
  if (!regExpTest(DEPLOYMENT_NAME_PATTERN, name)) throw new Error(`Deployment name ${JSON.stringify(name)} must match ${DEPLOYMENT_NAME_PATTERN}.`);
  if (host === "." || host === ".." || regExpTest(/[/\\]/, host)) throw new Error("Invalid control-plane host for token storage.");
  const hostKey = `origin-v1-${createHash("sha256")
    .update(base.origin).digest("hex")}`;
  const root = realpathSync(projectRoot);
  const dirs = [".omega", "deploy", "control-plane", hostKey, name].reduce<string[]>((items, segment) => {
    items.push(path.join(items.at(-1) ?? root, segment));
    return items;
  }, []);
  // Encode remote ids as one path component, including dot-only ids; never interpret them as paths.
  const directory = (id: string) => path.join(dirs.at(-1)!, regExpReplace(encodeURIComponent(id), /\./g, "%2E"));
  const file = (id: string) => path.join(directory(id), "token");
  const prepare = (id?: string) => {
    for (const dir of dirs) privateDirectory(dir);
    if (id === undefined) return null;
    if (id === "") throw new Error("Missing deployment id for token storage.");
    privateDirectory(directory(id));
    const target = file(id);
    const existing = lstatSync(target, { throwIfNoEntry: false });
    if (existing?.isSymbolicLink()) throw Object.assign(new Error("Refusing symbolic link at deployment token file."), { code: "ELOOP" });
    if (existing !== undefined && !existing.isFile()) throw Object.assign(new Error("Deployment token path is not a regular file."), { code: "EISDIR" });
    return existing === undefined ? null : target;
  };
  prepare();
  return {
    file,
    existingFile: (id) => prepare(id), legacyTokenCandidate: (id) => prepare(id) === null ? legacyControlPlaneTokenFile(root, base, name, id) : null, selectedLegacyFile: (selected) => selectedLegacyFile(root, base, name, selected), adopt: (token, id) => { const existing = prepare(id); if (existing !== null) return existing; publishAdoptedToken(token, file(id)); const published = prepare(id); if (published === null) throw new Error("Adopted deployment token is no longer present."); return published; },
    save(token, id) {
      prepare(id);
      // Exclusive private temporary inode + rename: never truncate an existing (possibly hard-linked) token.
      const temporary = path.join(directory(id), `.token-${randomUUID()}`);
      const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try {
        try {
          fchmodSync(fd, 0o600);
          writeFileSync(fd, `${token}\n`, "utf8");
          fsyncSync(fd);
        } finally { closeSync(fd); }
        prepare(id);
        renameSync(temporary, file(id));
      } finally {
        try { unlinkSync(temporary); } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      return file(id);
    }
  };
}

function privateDirectory(directory: string): void {
  try { mkdirSync(directory, { mode: 0o700 }); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const before = lstatSync(directory);
  if (before.isSymbolicLink()) throw Object.assign(new Error(`Refusing symbolic link at deployment token directory ${directory}.`), { code: "ELOOP" });
  if (!before.isDirectory()) throw new Error(`Deployment token parent is not a directory: ${directory}.`);
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(fd);
    if (opened.dev !== before.dev || opened.ino !== before.ino) throw new Error(`Deployment token directory changed: ${directory}.`);
    fchmodSync(fd, 0o700);
  } finally { closeSync(fd); }
}

// Full canonical-origin digest: scheme, punycode/case-normalized host and effective port; never a path.
// Legacy entries are unbound candidates only. Explicit adoption publishes only into an absent origin-v1 slot.
// Imported last (imports are hoisted)
import { credentialOriginUrl } from "./store-environment.js";

// Imported last (imports are hoisted)
import { legacyControlPlaneTokenFile } from "./deploy-legacy-token.js";


/** Explicit migration cannot race a newer issued credential and overwrite it. Publish create-only. */
function publishAdoptedToken(token: string, target: string): void {
  const temporary = path.join(path.dirname(target), `.token-${randomUUID()}`);
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    try { fchmodSync(fd, 0o600); writeFileSync(fd, `${token}\n`, "utf8"); fsyncSync(fd); }
    finally { closeSync(fd); }
    try { linkSync(temporary, target); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  } finally { unlinkSync(temporary); }
}

/** Recognize only an explicitly selected candidate in this project's exact legacy namespace. */
function selectedLegacyFile(root: string, base: URL, name: string, selected: string): { file: string; id: string } | null {
  const file = path.resolve(selected);
  if (path.basename(file) !== "token") return null;
  let id: string;
  try { id = decodeURIComponent(path.basename(path.dirname(file))); } catch { return null; }
  if (id === "") return null;
  const host = base.pathname === "/" || base.pathname === "" ? base.host : `${base.host}_${createHash("sha256").update(base.pathname).digest("hex").slice(0, 16)}`;
  const expected = path.join(root, ".omega", "deploy", "control-plane", host, name, regExpReplace(encodeURIComponent(id), /\./g, "%2E"), "token");
  if (regExpTest(/^origin-v1-[a-f0-9]{64}$/, host) || expected !== file) return null;
  const candidate = legacyControlPlaneTokenFile(root, base, name, id);
  return candidate === file ? { file, id } : null;
}

// Imported last (imports are hoisted)
import { linkSync } from "node:fs";
