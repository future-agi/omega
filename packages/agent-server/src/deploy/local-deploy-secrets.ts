import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import path from "node:path";
import { isEnvironmentName } from "./environment-name.js";
import { checkDirectory, insideProject, localDeployKeyFile, ownedByMe } from "./local-revision-mac.js";

/** The deployment whose kept secret values are read or written: its project folder, resource prefix and name, and the environment that names the Omega home. */
export interface LocalDeploySecretsOptions {
  readonly projectRoot: string;
  readonly prefix: string;
  readonly name: string;
  readonly env?: NodeJS.ProcessEnv;
}

/** The kept-values file or its folder is unsafe (another owner, readable by others, a symbolic link, inside the project); its message names the file. */
export class LocalDeploySecretsRefused extends Error {
  constructor(file: string, reason: string) {
    super(`The local deploy secrets file ${file} is refused (${reason}).`);
    this.name = "LocalDeploySecretsRefused";
  }
}

const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT";
const quote = (word: string): string => /^[A-Za-z0-9_@%+=:,./-]+$/.test(word) ? word : `'${word.replace(/'/g, "'\\''")}'`;

function location(options: LocalDeploySecretsOptions) {
  const { prefix, name } = options;
  const home = path.dirname(localDeployKeyFile(options.env));
  const directory = path.join(home, "local-deploy-secrets");
  let project: string;
  try { project = realpathSync(options.projectRoot); }
  catch { throw new LocalDeploySecretsRefused(directory, "the project path could not be resolved"); }
  if (prefix.includes("\0") || name.includes("\0")) throw new LocalDeploySecretsRefused(directory, "invalid deployment scope");
  const id = createHash("sha256").update(`${project}\0${prefix}\0${name}`).digest("hex").slice(0, 32);
  const file = path.join(directory, `${id}.json`);
  if (insideProject(home, project) || insideProject(file, project)) throw new LocalDeploySecretsRefused(file, "it is inside the project directory");
  return { home, directory, file, project, prefix, name };
}

type Location = ReturnType<typeof location>;

/** Where a deployment's kept secret values live: `<Omega home>/local-deploy-secrets/<id>.json`, outside the project. */
export function localDeploySecretsPath(options: LocalDeploySecretsOptions): string {
  return location(options).file;
}

function checkDirectories(where: Location, create: boolean): boolean {
  for (const directory of [where.home, where.directory]) {
    try {
      if (create) mkdirSync(directory, { recursive: true, mode: 0o700 });
      const stat = lstatSync(directory);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new LocalDeploySecretsRefused(where.file, `${directory} is not a directory or is a symbolic link`);
      checkDirectory(directory, where.file, (reason) => new LocalDeploySecretsRefused(where.file, reason.replace(`chmod 700 ${directory}`, `chmod 700 ${quote(directory)}`)),
        create ? "tighten" : directory === where.home ? "allow-readable" : "require");
    } catch (error) {
      if (error instanceof LocalDeploySecretsRefused) throw error;
      if (!create && missing(error)) return false;
      throw new LocalDeploySecretsRefused(where.file, `cannot access ${directory}`);
    }
  }
  return true;
}

function openPrivateFile(file: string): number | undefined {
  const check = (stat: Stats): void => {
    if (stat.isSymbolicLink()) throw new LocalDeploySecretsRefused(file, "it is a symbolic link");
    if (!stat.isFile()) throw new LocalDeploySecretsRefused(file, "it is not a regular file");
    if (!ownedByMe(stat.uid)) throw new LocalDeploySecretsRefused(file, "it is not owned by this user");
    if (process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
      throw new LocalDeploySecretsRefused(file, `other users can access it; run chmod 600 ${quote(file)}`);
    }
  };
  let fd: number | undefined;
  try {
    check(lstatSync(file));
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    check(fstatSync(fd));
    return fd;
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    if (error instanceof LocalDeploySecretsRefused) throw error;
    if (missing(error)) return undefined;
    throw new LocalDeploySecretsRefused(file, "it cannot be opened as a private file");
  }
}

/** Check the storage destination before a change starts, without reading values. */
export function checkLocalDeploySecrets(options: LocalDeploySecretsOptions): void {
  const where = location(options);
  if (!checkDirectories(where, false)) return;
  const fd = openPrivateFile(where.file);
  if (fd !== undefined) closeSync(fd);
}

function validMap(value: unknown): value is Record<string, string> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.entries(value).every(([key, entry]) => isEnvironmentName(key) && typeof entry === "string");
}

/** The kept secret values of a deployment, by name; an absent file reads as none. Refuses an unsafe file. */
export function readLocalDeploySecrets(options: LocalDeploySecretsOptions): Record<string, string> {
  const where = location(options);
  if (!checkDirectories(where, false)) return {};
  const fd = openPrivateFile(where.file);
  if (fd === undefined) return {};
  try {
    const data = JSON.parse(readFileSync(fd, "utf8"));
    if (data?.version !== 1 || data.project !== where.project || data.prefix !== where.prefix || data.name !== where.name || !validMap(data.secrets)) {
      throw new LocalDeploySecretsRefused(where.file, "invalid store format or deployment scope");
    }
    return data.secrets;
  } catch (error) {
    if (error instanceof LocalDeploySecretsRefused) throw error;
    throw new LocalDeploySecretsRefused(where.file, "it could not be read or decoded");
  } finally { closeSync(fd); }
}

/** Replaces a deployment's kept secret values with `secrets` (mode 0600, written atomically); an empty map removes the file. */
export function writeLocalDeploySecrets(options: LocalDeploySecretsOptions, secrets: Readonly<Record<string, string>>): void {
  if (Object.keys(secrets).length === 0) { clearLocalDeploySecrets(options); return; }
  const where = location(options);
  if (!validMap(secrets)) throw new LocalDeploySecretsRefused(where.file, "invalid secret map");
  checkDirectories(where, true);
  const existing = openPrivateFile(where.file);
  if (existing !== undefined) closeSync(existing);
  const temporary = `${where.file}.${process.pid}.${randomBytes(12).toString("hex")}.tmp`;
  let created = false;
  try {
    const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    created = true;
    try {
      if (process.platform !== "win32") fchmodSync(fd, 0o600);
      writeFileSync(fd, `${JSON.stringify({ version: 1, project: where.project, prefix: where.prefix, name: where.name, secrets })}\n`);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temporary, where.file);
    created = false;
  } catch {
    throw new LocalDeploySecretsRefused(where.file, "it could not be written");
  } finally {
    if (created) try { unlinkSync(temporary); } catch { /* best effort */ }
  }
}

/** Removes a deployment's kept secret values, if any. */
export function clearLocalDeploySecrets(options: LocalDeploySecretsOptions): void {
  const where = location(options);
  if (!checkDirectories(where, false)) return;
  const existing = openPrivateFile(where.file);
  if (existing === undefined) return;
  closeSync(existing);
  try { unlinkSync(where.file); }
  catch (error) { if (!missing(error)) throw new LocalDeploySecretsRefused(where.file, "it could not be removed"); }
}
