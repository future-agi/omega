import { spawnSync } from "../own-programs.js";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * Who may open a file or folder on Windows. Node has no call for it, so this asks the two programs every Windows has:
 * `icacls` for the rights, `whoami` for the person's account number (SID). Each takes about 20 ms. They are started
 * directly by their full path with an argument list, never through a shell and never from PATH. Rights are read as SDDL
 * (account numbers), because the printed account names are translated and lose letters.
 */

const SYSTEM_SID = "S-1-5-18";
const ADMINISTRATORS_SID = "S-1-5-32-544";
/** Short forms Windows writes for accounts that may always read the person's files. LA is the built-in Administrator. */
const TRUSTED = new Set([SYSTEM_SID, ADMINISTRATORS_SID, "SY", "BA", "LA"]);
/** Short forms Windows writes for service accounts, when Omega itself runs as one. */
const SERVICE_ALIASES: Readonly<Record<string, string>> = { "S-1-5-19": "LS", "S-1-5-20": "NS" };
/** Rights that open nothing: read attributes and rights, pass through, wait. */
const HARMLESS_RIGHTS = 0x8 | 0x20 | 0x80 | 0x20000 | 0x100000;

let systemDirectory: string | undefined;
let personSid: string | undefined;

/** System32 under its real name, or undefined when it cannot be named with certainty. */
export function windowsSystemDirectory(): string | undefined {
  try {
    // Windows' own name for its folder: an environment variable cannot point it somewhere else.
    systemDirectory ??= path.win32.join(
      realpathSync.native("\\\\?\\GLOBALROOT\\SystemRoot"),
      "System32",
    );
  } catch {
    return undefined;
  }
  return /^[A-Za-z]:\\/u.test(systemDirectory) ? systemDirectory : undefined;
}

function runSystemProgram(
  name: "icacls.exe" | "whoami.exe",
  args: readonly string[],
): string | undefined {
  const system = windowsSystemDirectory();
  if (system === undefined) return undefined;
  const result = spawnSync(path.win32.join(system, name), [...args], {
    cwd: system, // never the project folder
    env: { SystemRoot: path.win32.dirname(system) },
    encoding: "latin1",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 60_000,
    windowsHide: true,
  });
  return result.error === undefined && result.status === 0 ? result.stdout : undefined;
}

function currentPersonSid(): string | undefined {
  personSid ??= /"(S-1-[0-9-]+)"\s*$/u.exec(
    runSystemProgram("whoami.exe", ["/user", "/fo", "csv", "/nh"]) ?? "",
  )?.[1];
  return personSid;
}

/**
 * True only when nobody but this person, SYSTEM and the Administrators can read or change the object. Anything that is
 * missing, empty or not understood is false.
 */
export function onlyThisPerson(sddl: string, sid: string): boolean {
  const list = /^D:(?:P|AR|AI)*((?:\([^()]*\))+)$/u.exec(sddl);
  if (list === null) return false;
  return list[1]!
    .slice(1, -1)
    .split(")(")
    .every((entry) => {
      const fields = entry.split(";");
      if (fields.length !== 6) return false;
      const [type, flags, rights, , , account] = fields as [
        string,
        string,
        string,
        string,
        string,
        string,
      ];
      if (type === "D") return true; // takes rights away
      if (type !== "A") return false;
      if (account === sid || TRUSTED.has(account) || account === SERVICE_ALIASES[sid]) return true;
      const inheritOnly = flags.includes("IO");
      if (account === "CO") return inheritOnly; // "whoever creates a file here": that is one of the accounts above
      const mask = /^0x[0-9a-f]+$/iu.test(rights) ? Number(rights) : undefined;
      return (
        !flags.includes("OI") &&
        !flags.includes("CI") &&
        !inheritOnly &&
        mask !== undefined &&
        (mask & ~HARMLESS_RIGHTS) === 0
      );
    });
}

/** Rights for the person, SYSTEM and Administrators; a folder hands them on to what is created in it. */
function ownRights(sid: string, folder: boolean): string[] {
  return [...new Set([sid, SYSTEM_SID, ADMINISTRATORS_SID])].map(
    (account) => `*${account}:${folder ? "(OI)(CI)" : ""}F`,
  );
}

/** Read the rights back from Windows and judge them. */
export function isPrivateOnWindows(target: string): boolean {
  let scratch: string | undefined;
  try {
    const sid = currentPersonSid();
    if (sid === undefined) return false;
    // icacls writes its answer to a file. Close that folder first, so nobody else can write the answer for it.
    scratch = realpathSync.native(mkdtempSync(path.join(tmpdir(), "omega-rights-")));
    if (
      runSystemProgram("icacls.exe", [
        scratch,
        "/inheritance:r",
        "/grant:r",
        ...ownRights(sid, true),
      ]) === undefined
    )
      return false;
    const answer = path.join(scratch, `${randomUUID()}.txt`);
    if (runSystemProgram("icacls.exe", [target, "/save", answer]) === undefined) return false;
    // Two lines: the name and the rights. A file name cannot hold a line break.
    const lines = readFileSync(answer, "utf16le")
      .split("\r\n")
      .filter((line) => line !== "");
    return lines.length === 2 && onlyThisPerson(lines[1]!, sid);
  } catch {
    return false;
  } finally {
    if (scratch !== undefined) {
      try {
        rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        /* holds no secret */
      }
    }
  }
}

/** Leave rights only to the person, SYSTEM and Administrators. The caller checks the result with isPrivateOnWindows. */
export function makePrivateOnWindows(target: string, kind: "file" | "folder"): void {
  const sid = currentPersonSid();
  if (sid === undefined) return;
  // First drop what was granted directly: to a folder by a person, to a new file by Windows itself when the folder
  // hands nothing on. Then drop what comes from the folder above.
  runSystemProgram("icacls.exe", [target, "/reset"]);
  runSystemProgram("icacls.exe", [
    target,
    "/inheritance:r",
    "/grant:r",
    ...ownRights(sid, kind === "folder"),
  ]);
}

// Without any cmdlet, as in windows-encryption.ts: to find one, PowerShell may read every installed module.
const OWNER_OF_FOLDER = `$ErrorActionPreference = 'Stop'
$PSModuleAutoLoadingPreference = 'None'
try {
$rights = [System.IO.Directory]::GetAccessControl($env:FOLDER, [System.Security.AccessControl.AccessControlSections]::Owner)
[Console]::Out.Write($rights.GetOwner([System.Security.Principal.SecurityIdentifier]).Value)
} catch { exit 3 }`;

/** The account number of a folder's owner, or undefined when Windows does not say (a locked-down PowerShell). */
function ownerOf(folder: string): string | undefined {
  const system = windowsSystemDirectory();
  if (system === undefined) return undefined;
  const result = spawnSync(
    path.win32.join(system, "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", OWNER_OF_FOLDER],
    {
      cwd: system, // never the project folder
      env: { SystemRoot: path.win32.dirname(system), FOLDER: folder },
      encoding: "latin1",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 20_000,
      windowsHide: true,
    },
  );
  return result.status === 0 ? /^(S-1-[0-9-]+)\s*$/u.exec(result.stdout)?.[1] : undefined;
}

/**
 * Whether a folder belongs to this person, SYSTEM or the Administrators. Its owner can always give rights again, whatever
 * they are now, so one of somebody else is not private. It stays theirs. Only where Windows does not say whose it is, the
 * person is made its owner, which changes nothing for a folder of their own.
 */
export function belongsToPersonOnWindows(folder: string): boolean {
  const [sid, owner] = [currentPersonSid(), ownerOf(folder)];
  if (sid === undefined) return false;
  if (owner !== undefined) return owner === sid || TRUSTED.has(owner);
  return runSystemProgram("icacls.exe", [folder, "/setowner", `*${sid}`]) !== undefined;
}
