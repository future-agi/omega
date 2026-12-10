import { posix } from "node:path";
import { startCdpPipeBridge, type OpenComputerPipe } from "./cdp-pipe-bridge.js";

/** Execute a short-lived command inside the sandbox, keeping stdout and stderr separate. */
export type SandboxExec = (
  command: string,
  args: readonly string[],
  options?: { env?: Record<string, string>; timeoutMs?: number },
) => Promise<{ exitCode: number; stdout: Uint8Array; stderr: string }>;

function requireSuccess(
  result: Awaited<ReturnType<SandboxExec>>,
  step: string,
  display: string,
): void {
  if (result.exitCode === 0) return;
  // Redact the supplied environment value before truncating the diagnostic.
  const stderr = (display ? result.stderr.split(display).join("[redacted]") : result.stderr)
    .replace(/\s+/gu, " ").trim().slice(0, 240);
  throw new Error(`${step} failed (exit ${result.exitCode})${stderr ? `: ${stderr}` : ""}`);
}

/**
 * Start the sandbox desktop and a visible Chromium on the same display.
 * The loopback WebSocket endpoint supports connectOverCDP; close releases the
 * bridge and Chromium pipe, leaving the shared sandbox desktop running.
 */
export async function launchSandboxChromium({
  exec,
  openPipe,
  display = ":99",
  userDataDir = "/tmp/omega-chromium",
  proxyServer,
  windowSize = "1280,800",
  signal,
}: {
  exec: SandboxExec;
  openPipe: OpenComputerPipe;
  display?: string;
  userDataDir?: string;
  proxyServer?: string;
  windowSize?: string;
  signal?: AbortSignal;
}): Promise<{ wsEndpoint: string; display: string; close(): Promise<void> }> {
  signal?.throwIfAborted();
  const started = await exec("omega-desktop", ["start"], { env: { DISPLAY: display } });
  requireSuccess(started, "omega-desktop start", display);

  signal?.throwIfAborted();
  const located = await exec("omega-desktop", ["chromium-path"]);
  requireSuccess(located, "chromium-path", display);
  signal?.throwIfAborted();
  const chromiumPath = new TextDecoder().decode(located.stdout).trim();
  if (!posix.isAbsolute(chromiumPath) || chromiumPath.includes("\0")) {
    throw new Error("chromium-path must return an absolute, NUL-free path");
  }

  const bridgeOptions = {
    openPipe,
    chromiumPath,
    userDataDir,
    env: { DISPLAY: display },
    extraArgs: [`--window-size=${windowSize}`, "--start-maximized"],
    ...(proxyServer === undefined ? {} : { proxyServer }),
    ...(signal === undefined ? {} : { signal }),
  };
  const bridge = await startCdpPipeBridge(bridgeOptions);
  return { wsEndpoint: bridge.wsEndpoint, display, close: bridge.close };
}
