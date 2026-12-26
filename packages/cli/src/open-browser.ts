import { spawnForPerson as spawn } from "./own-programs.js";
import path from "node:path";
import { regExpTest } from "./own-fields.js";

const UNSAFE_BROWSER_URL_CONTROL_RE = /[\r\n\0]/u;

function parseSafeBrowserUrl(url: string): string | undefined {
  if (url.length === 0 || regExpTest(UNSAFE_BROWSER_URL_CONTROL_RE, url)) {
    return undefined;
  }
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

/**
 * True only for http(s) URLs with no embedded control characters so non-web schemes
 * (`file://`, `smb://`, `javascript:`, etc.) can never be handed to the OS opener.
 */
export function isSafeBrowserUrl(url: string): boolean {
  return parseSafeBrowserUrl(url) !== undefined;
}

/** The folder of Windows itself: its programs are named by their whole path, so that no other one of that name is found. */
export function windowsFolder(
  env: Readonly<Record<string, string | undefined>> = process.env
): string {
  const root = env["SystemRoot"]?.trim() || env["SYSTEMROOT"]?.trim() || "C:\\Windows";
  return root.replace(/[\\/]+$/u, "") || "C:\\Windows";
}

export function windowsBrowserOpenCommand(
  target: string,
  env: Readonly<Record<string, string | undefined>> = process.env
): { readonly command: string; readonly args: readonly [string, string] } {
  return {
    command: path.win32.join(windowsFolder(env), "System32", "rundll32.exe"),
    args: ["url.dll,FileProtocolHandler", target]
  };
}

/**
 * Resolve the OS browser launcher command and arguments for an http(s) URL without a shell.
 * Returns `undefined` when the URL is not a valid http(s) URL or contains control characters.
 */
export function browserOpenCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
  env: Readonly<Record<string, string | undefined>> = process.env
): { readonly command: string; readonly args: readonly string[] } | undefined {
  const normalizedUrl = parseSafeBrowserUrl(url);
  if (normalizedUrl === undefined) {
    return undefined;
  }
  if (platform === "darwin") {
    return { command: "open", args: [normalizedUrl] };
  }
  if (platform === "win32") {
    return windowsBrowserOpenCommand(normalizedUrl, env);
  }
  return { command: "xdg-open", args: [normalizedUrl] };
}

/**
 * Open a URL in the operator's default desktop browser and report whether the OS opener spawned.
 * Non-fatal: returns `{ opened: false, errorCode }` when the opener binary is missing or fails to spawn.
 */
export async function openBrowserWithResult(
  url: string,
  platform: NodeJS.Platform = process.platform,
  env: Readonly<Record<string, string | undefined>> = process.env
): Promise<{ readonly opened: boolean; readonly errorCode?: string }> {
  const spec = browserOpenCommand(url, platform, env);
  if (spec === undefined) {
    return { opened: false, errorCode: "INVALID_URL" };
  }
  return await startForPerson(spec.command, spec.args);
}

/**
 * Starts a program of the system that shows the person something, without a shell, and says whether it started. With
 * `failsWithinMs` a program that ends with an error in that time has opened nothing: `xdg-open` and `open` say so that there is
 * no program for a file.
 */
export async function startForPerson(
  command: string,
  args: readonly string[],
  failsWithinMs = 0
): Promise<{ readonly opened: boolean; readonly errorCode?: string }> {
  return await new Promise((resolve) => {
    let settled = false;
    const finish = (result: { readonly opened: boolean; readonly errorCode?: string }): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    try {
      // rundll32.exe has no console window; omitting windowsHide avoids forwarding SW_HIDE to FileProtocolHandler / the launched browser window.
      const child = spawn(command, [...args], {
        stdio: "ignore",
        detached: true,
        shell: false
      });
      child.once("error", (error: NodeJS.ErrnoException) => {
        finish({
          opened: false,
          ...(typeof error.code === "string" ? { errorCode: error.code } : {})
        });
      });
      child.once("spawn", () => {
        child.unref();
        if (failsWithinMs === 0) return finish({ opened: true });
        const waited = setTimeout(() => finish({ opened: true }), failsWithinMs);
        waited.unref();
        child.once("exit", (code) => {
          clearTimeout(waited);
          finish(code === 0 ? { opened: true } : { opened: false, errorCode: `exit ${code}` });
        });
      });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      finish({ opened: false, ...(typeof code === "string" ? { errorCode: code } : {}) });
    }
  });
}

/**
 * Open a URL in the operator's default desktop browser (best-effort, non-blocking).
 * Kept in its own zero-dependency leaf module so lightweight CLI commands (`omega login`,
 * `omega subscribe`, `omega auth`) do not pull `@omega/core` through `auth-command.ts`.
 */
export function defaultOpenBrowser(
  url: string,
  platform: NodeJS.Platform = process.platform,
  env: Readonly<Record<string, string | undefined>> = process.env
): void {
  void openBrowserWithResult(url, platform, env);
}
