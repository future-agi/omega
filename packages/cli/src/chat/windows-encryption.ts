import { spawnSync } from "../own-programs.js";
import path from "node:path";
import { windowsSystemDirectory } from "./windows-access-rights.js";

/**
 * Windows' own encryption for the person who is signed in (DPAPI, current user). Node has no call for it, so Windows
 * PowerShell does it: started by its full path, the bytes only in pipes, and without any cmdlet, because to find one it
 * may read every installed module: 20 s where there are many. So it takes about a quarter of a second. Where it does not
 * work (a remote login with a key, a locked-down PowerShell) the answer is undefined, and the caller decides.
 */

/** How every such file begins: version 1 and the number of Windows' own provider. */
const SEALED_HEAD = Buffer.from("01000000d08c9ddf0115d1118c7a00c04fc297eb", "hex");
/** Any account of this computer can make and open a file with this mark, so it proves nothing about the person. */
const FLAGS_OFFSET = 40;
const WHOLE_COMPUTER = 0x4;

const script = (operation: "Protect" | "Unprotect"): string => `$ErrorActionPreference = 'Stop'
$PSModuleAutoLoadingPreference = 'None'
try {
[void][System.Reflection.Assembly]::Load('System.Security, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a')
$buffer = [System.IO.MemoryStream]::new()
[Console]::OpenStandardInput().CopyTo($buffer)
$result = [System.Security.Cryptography.ProtectedData]::${operation}($buffer.ToArray(), $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
$target = [Console]::OpenStandardOutput()
$target.Write($result, 0, $result.Length)
$target.Flush()
} catch { exit 3 }`;

function run(operation: "Protect" | "Unprotect", input: Uint8Array): Buffer | undefined {
  const system = windowsSystemDirectory();
  if (system === undefined) return undefined;
  const result = spawnSync(
    path.win32.join(system, "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script(operation)],
    {
      cwd: system, // never the project folder
      env: { SystemRoot: path.win32.dirname(system) },
      input,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 20_000,
      windowsHide: true,
    },
  );
  return result.error === undefined && result.status === 0 ? result.stdout : undefined;
}

/** Whether Windows encrypted these bytes, for this person or somebody else. */
export function isSealed(bytes: Uint8Array): boolean {
  return SEALED_HEAD.equals(bytes.subarray(0, SEALED_HEAD.length));
}

/** The bytes for this person only, or undefined when Windows does not do it here. */
export function sealOnWindows(bytes: Uint8Array): Buffer | undefined {
  const sealed = run("Protect", bytes);
  return sealed !== undefined && isSealed(sealed) ? sealed : undefined;
}

/** What `sealOnWindows` was given, or undefined when Windows does not open it for this person here. */
export function openSealedOnWindows(sealed: Uint8Array): Buffer | undefined {
  if (sealed.length < FLAGS_OFFSET + 4) return undefined;
  const flags = Buffer.from(sealed).readUInt32LE(FLAGS_OFFSET);
  return (flags & WHOLE_COMPUTER) === 0 ? run("Unprotect", sealed) : undefined;
}
