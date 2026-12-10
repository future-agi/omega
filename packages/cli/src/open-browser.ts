import { spawn } from "node:child_process";

/**
 * Open a URL in the operator's default desktop browser (best-effort, non-blocking).
 * Kept in its own zero-dependency leaf module so lightweight CLI commands (`omega login`,
 * `omega subscribe`, `omega auth`) do not pull `@omega/core` through `auth-command.ts`.
 */
export function defaultOpenBrowser(url: string): void {
  const platform = process.platform;
  const [command, args] =
    platform === "darwin"
      ? ["open", [url]]
      : platform === "win32"
        ? ["cmd", ["/c", "start", "", url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(command as string, args as string[], { stdio: "ignore", detached: true });
    child.on("error", () => undefined); // if the opener is missing, the printed paste URL is the fallback
    child.unref();
  } catch {
    // Non-fatal: the flow already printed the paste-this URL.
  }
}
