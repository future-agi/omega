import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "../own-programs.js";

interface TunnelOptions {
  port: number;
  host?: string;
  spawn?: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
  env: Readonly<Record<string, string | undefined>>;
  io: { print(line: string): void };
  signal?: AbortSignal;
}
function firstUrl(text: string): string | undefined {
  const suffix = ".trycloudflare.com";
  for (let at = text.indexOf("https://"); at !== -1; at = text.indexOf("https://", at + 8)) {
    let end = at + 8;
    while (end < text.length && !" \t\r\n\"'<>|/".includes(text[end]!)) end++;
    const host = text.substring(at + 8, end);
    if (!host.endsWith(suffix)) continue;
    const name = host.substring(0, host.length - suffix.length);
    if (name.length > 0 && name.length <= 63 && !name.startsWith("-") && !name.endsWith("-") &&
      [...name].every((char) => "abcdefghijklmnopqrstuvwxyz0123456789-".includes(char))) return `https://${host}`;
  }
  return undefined;
}
function spawnFailure(error: unknown): Error {
  return new Error(typeof error === "object" && error !== null && Object.hasOwn(error, "code") &&
    (error as { code: unknown }).code === "ENOENT"
    ? "Install cloudflared (macOS: brew install cloudflared; other systems: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) or set OMEGA_TUNNEL_COMMAND to its executable path."
    : "Could not start the dev tunnel; check cloudflared or OMEGA_TUNNEL_COMMAND.");
}
/** Opt-in quick tunnel. Only the caller owns the local server and its authentication. */
export async function startDevTunnel(options: TunnelOptions): Promise<{ url: string; stop(): void }> {
  const { port, env, io } = options;
  const signal = Object.hasOwn(options, "signal") ? options.signal : undefined;
  if (signal?.aborted) throw new Error("Dev tunnel startup aborted.");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Dev tunnel needs the listening server's port.");
  const host = (Object.hasOwn(options, "host") ? options.host : undefined) ?? "127.0.0.1";
  if (!["127.0.0.1", "localhost", "::1"].includes(host)) throw new Error("Dev tunnel needs a loopback host (127.0.0.1, localhost or ::1).");
  const authority = `${host === "::1" ? "[::1]" : host}:${port}`;
  const spawn = (Object.hasOwn(options, "spawn") ? options.spawn : undefined) ?? nodeSpawn;
  const command = (Object.hasOwn(env, "OMEGA_TUNNEL_COMMAND") ? env.OMEGA_TUNNEL_COMMAND : undefined) ?? "cloudflared";
  const childEnv: NodeJS.ProcessEnv = Object.create(null) as NodeJS.ProcessEnv;
  for (const key of ["PATH", "HOME"]) if (Object.hasOwn(env, key) && env[key] !== undefined) childEnv[key] = env[key];
  let child: ChildProcess;
  try { child = spawn(command, ["tunnel", "--no-autoupdate", "--url", `http://${authority}`, "--http-host-header", authority], { env: childEnv, stdio: ["ignore", "pipe", "pipe"], shell: false }); }
  catch (error) { throw spawnFailure(error); }
  return new Promise((resolve, reject) => {
    let settled = false, ready = false, stopping = false, ended = false, announcedDeath = false, bytes = 0;
    let output = ["", ""];
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const deadline = setTimeout(() => fail(new Error("Dev tunnel timed out after 30 seconds without a public URL.")), 30_000);
    const clearStartup = () => { clearTimeout(deadline); output = ["", ""]; };
    const kill = (name: NodeJS.Signals) => { try { child.kill(name); } catch { /* Already gone. */ } };
    const stop = () => {
      if (stopping || ended) return;
      stopping = true; clearStartup(); signal?.removeEventListener("abort", abort);
      killTimer = setTimeout(() => { if (!ended) kill("SIGKILL"); }, 5_000);
      kill("SIGTERM");
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true; clearStartup(); stop(); reject(error);
    };
    const abort = () => { if (!settled) fail(new Error("Dev tunnel startup aborted.")); else stop(); };
    const died = () => {
      if (ended) return;
      ended = true; clearStartup(); clearTimeout(killTimer); signal?.removeEventListener("abort", abort);
      if (!settled) { settled = true; reject(new Error("Dev tunnel exited before announcing a URL.")); }
      else if (ready && !stopping && !announcedDeath) {
        announcedDeath = true; io.print("Tunnel stopped; the local Studio server is still running.");
      }
    };
    const read = (stream: number, chunk: Buffer | string) => {
      if (settled) return;
      const data = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      const bounded = data.subarray(0, 65_536 - bytes);
      bytes += bounded.length; output[stream] = (output[stream] ?? "") + bounded.toString("utf8");
      const url = firstUrl(output[stream]!);
      if (url !== undefined) {
        try { io.print(`Tunnel  ${url}  (Ctrl+C closes it)\n${TUNNEL_NOTICE}`); }
        catch (error) { fail(error instanceof Error ? error : new Error("Could not print the dev tunnel URL.")); return; }
        settled = true; ready = true; clearStartup();
        resolve({ url, stop });
      } else if (bytes >= 65_536) fail(new Error("Dev tunnel exceeded 64 KiB of output without a public URL."));
    };
    child.stdout?.on("data", (chunk: Buffer | string) => read(0, chunk));
    child.stderr?.on("data", (chunk: Buffer | string) => read(1, chunk));
    child.on("exit", died); child.on("close", died);
    child.on("error", (error: Error) => { if (!settled) fail(spawnFailure(error)); });
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
  });
}

/** What the link opens (packages/studio/src/auth/visitors.ts); last here, so the cited line numbers above are unchanged. */
const TUNNEL_NOTICE = "Whoever has this link and the key can read all runs this project has kept: what was typed, the answers and what the tools returned. They can't change or start anything.";

/** How the start asks Studio's server for the visitors' door and finds its port (packages/studio/src/auth/visitors.ts); the typed form comes in a later release. */
export const VISITOR_DOOR: symbol = Symbol.for("omega.studio.visitorDoor");
const VISITOR_PORT: symbol = Symbol.for("omega.studio.visitorPort");

/** The port of the visitors' door, or undefined for a server without one. */
export function visitorPortOf(server: object): number | undefined {
  const port = Object.hasOwn(server, VISITOR_PORT) ? (server as Readonly<Record<symbol, unknown>>)[VISITOR_PORT] : undefined;
  return typeof port === "number" ? port : undefined;
}
