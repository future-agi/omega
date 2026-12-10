/**
 * The take-over viewer: a VNC server inside the desktop, reached from the host through `docker exec`.
 *
 * The desktop container has no network, so no port can be published. Instead x11vnc listens on the
 * container's own loopback, and the host listens on `127.0.0.1:<random port>`; each connection there
 * starts `docker exec -i <container> socat - TCP:127.0.0.1:5900` and pipes the bytes both ways. The
 * viewer gets a fresh 8-character VNC password each time it opens. The password goes to x11vnc through a 0600 file in a
 * private directory inside the desktop, written from stdin and read with `-passwdfile rm:<file>`; it is in no argument
 * vector and no environment.
 *
 * The endpoint also carries `url`: the in-browser viewer from `viewer-bridge.ts` (noVNC on a second loopback listener, behind a one-time token). It
 * shares the password and the desktop's x11vnc, starts with the tunnel, and closes with it. Its Take over and Hand back reach `onControl`.
 *
 * Every tunnel is ended with `killTunnel` from `viewer-bridge.ts`: SIGTERM, then SIGKILL after 2 seconds, and `close()` waits for each child to
 * exit. The raw listener sets TCP keepalive (30 s) so a half-open peer is found, and has no idle timeout; it holds at most {@link MAX_OPEN_TUNNELS} connections.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomInt } from "node:crypto";
import { createServer, type Socket } from "node:net";

import type { CommandResult } from "./command-runner.js";
import type { ComputerViewerEndpoint } from "./desktop.js";
import { ownOption } from "./own-options.js";
import { killTunnel, openBrowserViewer, type BrowserViewer, type ViewerBridgeOptions } from "./viewer-bridge.js";

/** The port x11vnc listens on inside the desktop. */
const IN_DESKTOP_PORT = 5900;
const PASSWORD_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";

/**
 * The most live tunnels (`docker exec` children) the raw tunnel listener holds at once. A connection starts a `docker exec` before any VNC
 * authentication, so a further one is destroyed before anything is spawned. A child counts until it has exited, not until its socket closed.
 */
export const MAX_OPEN_TUNNELS = 4;

/** How long a raw tunnel connection may stay silent before its first byte; after that, keepalive alone applies. */
export const PRE_AUTH_IDLE_MS = 10_000;

/** What {@link openVncViewer} needs from the desktop. */
export interface VncViewerHost {
  /** The container CLI. */
  readonly docker: string;
  /** The container name. */
  readonly container: string;
  /** Runs a command inside the desktop. */
  exec(argv: readonly string[], options?: { readonly detach?: boolean; readonly allowFailure?: boolean; readonly input?: Uint8Array }): Promise<CommandResult>;
  /**
   * The x11vnc change-tracking flags: only `-noxdamage`, `-wait <ms>` and `-defer <ms>` (milliseconds, 0 to 10000) are
   * allowed; anything else is refused before a command runs. @default {@link VNC_TRACKING_ARGUMENTS}
   */
  readonly trackingArguments?: readonly string[];
  /** How long a raw tunnel connection may send no byte before it is destroyed. @default {@link PRE_AUTH_IDLE_MS} */
  readonly preAuthIdleMs?: number;
  /** Told when the person takes over the desktop in the browser viewer (`you`) and when it goes back to the agent (`agent`); see `openBrowserViewer`. */
  readonly onControl?: NonNullable<ViewerBridgeOptions["onControl"]>;
  /**
   * Told at the person's first key or button press after each Take over (not at a pointer move alone); the press is held while the
   * promise it returns is pending, for at most 1 second. The hold is best effort: the press is forwarded on timeout, failure or Hand back,
   * and dropped when the viewer closes. See `openBrowserViewer`'s `onPersonInput`.
   */
  readonly onPersonInput?: NonNullable<ViewerBridgeOptions["onPersonInput"]>;
}

/**
 * The x11vnc change-tracking flags. None: x11vnc learns of changed areas from the X server's XDamage events instead of
 * polling the whole screen. Typing reached a viewer in about 40 ms at p95, against 190 to 490 ms with `-noxdamage`, and
 * no region stayed stale after typing, a window drag and a second app (`input-latency.docker.test.ts`).
 */
export const VNC_TRACKING_ARGUMENTS: readonly string[] = [];

/** A VNC password: 8 characters, the most the VNC authentication scheme uses. */
export function vncPassword(): string {
  let password = "";
  for (let index = 0; index < 8; index += 1) password += PASSWORD_ALPHABET[randomInt(PASSWORD_ALPHABET.length)];
  return password;
}

/**
 * Makes a private directory in the desktop (`mktemp -d` is 0700), writes stdin to a file in it under umask 077 and prints the
 * directory. `$0` is a label, so the command line names what it is for.
 */
const STORE_PASSWORD = 'umask 077; d=$(mktemp -d) || exit 1; cat > "$d/pw" || exit 1; printf \'%s\\n\' "$d"';
/** Stops every x11vnc in the desktop and removes the private directory `$1`. */
const STOP_VNC = 'kill $(pidof x11vnc) 2>/dev/null; rm -rf -- "$1"; true';
const PRIVATE_DIRECTORY = /^\/[A-Za-z0-9._/-]+$/u;

/** Starts x11vnc in the desktop and a loopback listener on the host that tunnels to it. */
export async function openVncViewer(host: VncViewerHost): Promise<ComputerViewerEndpoint> {
  const tracking = checkTrackingArguments(host.trackingArguments ?? VNC_TRACKING_ARGUMENTS);
  const password = vncPassword();
  const stored = await host.exec(["sh", "-c", STORE_PASSWORD, "omega-vnc-passwd"], { input: new TextEncoder().encode(password) });
  const directory = new TextDecoder().decode(stored.stdout).trim();
  if (!PRIVATE_DIRECTORY.test(directory)) throw new Error("the VNC password could not be stored in the desktop");
  const stopVnc = () => host.exec(["sh", "-c", STOP_VNC, "omega-vnc-stop", directory], { allowFailure: true });
  try {
    await host.exec([
      "x11vnc", "-display", ":99", "-localhost", "-rfbport", String(IN_DESKTOP_PORT),
      "-forever", "-shared", ...tracking, "-quiet", "-passwdfile", `rm:${directory}/pw`
    ], { detach: true });
    await waitForPort(host);
  } catch (error) {
    await stopVnc().catch(() => undefined);
    throw error;
  }
  const tunnels = new Set<ChildProcess>();
  const sockets = new Set<Socket>();
  const spawnTunnel = () => spawn(host.docker, ["exec", "--interactive", host.container, "socat", "-", `TCP:127.0.0.1:${IN_DESKTOP_PORT}`], {
    stdio: ["pipe", "pipe", "ignore"],
    shell: false
  });
  const server = createServer((socket) => {
    // Refused before any `docker exec`: the cap counts live tunnel children, and a child frees its place only when it has exited.
    if (tunnels.size >= MAX_OPEN_TUNNELS) { socket.destroy(); return; }
    sockets.add(socket);
    // A half-open peer is found by TCP keepalive. Only the wait for the first byte has a timeout, so a silent connection cannot hold a slot;
    // after that there is none, because a watched desktop can stay quiet for minutes.
    socket.setKeepAlive(true, 30_000);
    const child = spawnTunnel();
    tunnels.add(child);
    // A tunnel leaves the set only when it has exited, so close() still waits for one whose connection ended first.
    const gone = () => { tunnels.delete(child); };
    child.once("exit", gone);
    child.once("error", gone);
    socket.pipe(child.stdin!);
    child.stdout!.pipe(socket);
    const end = () => {
      socket.destroy();
      void killTunnel(child);
      sockets.delete(socket);
    };
    const silence = setTimeout(end, host.preAuthIdleMs ?? PRE_AUTH_IDLE_MS);
    silence.unref();
    socket.once("data", () => clearTimeout(silence));
    const endSilent = () => { clearTimeout(silence); end(); };
    socket.on("close", endSilent);
    socket.on("error", endSilent);
    child.on("exit", endSilent);
    // A spawn failure is an `error` event; unhandled, it would take the host process down.
    child.on("error", endSilent);
    child.stdin!.on("error", endSilent);
  });
  // A backstop for the check above: Node itself drops anything past twice the cap.
  server.maxConnections = 2 * MAX_OPEN_TUNNELS;
  let browser: BrowserViewer | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const onControl = ownOption(host, "onControl");
    const onPersonInput = ownOption(host, "onPersonInput");
    browser = await openBrowserViewer({ password, spawnTunnel, ...(onControl === undefined ? {} : { onControl }), ...(onPersonInput === undefined ? {} : { onPersonInput }) });
  } catch (error) {
    // A failed start leaves nothing behind: no listener, no x11vnc and no password directory.
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await stopVnc().catch(() => undefined);
    throw error;
  }
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  let closed = false;
  return {
    protocol: "vnc",
    host: "127.0.0.1",
    port,
    password,
    url: browser.url,
    async close() {
      if (closed) return;
      closed = true;
      for (const socket of sockets) socket.destroy();
      const ending = [...tunnels].map((child) => killTunnel(child));
      await Promise.allSettled([new Promise<void>((resolve) => server.close(() => resolve())), browser.close(), ...ending]);
      await stopVnc();
    }
  };
}

/** Refuses any x11vnc flag but `-noxdamage`, `-wait <ms>` and `-defer <ms>`, so a caller cannot change the listener, the authentication or what x11vnc runs. */
function checkTrackingArguments(args: readonly string[]): readonly string[] {
  const checked: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === "-noxdamage") { checked.push(flag); continue; }
    if (flag === "-wait" || flag === "-defer") {
      const value = args[index + 1];
      if (value === undefined || !/^\d{1,5}$/.test(value) || Number(value) > 10_000) throw new Error(`${flag} must be followed by a whole number of milliseconds from 0 to 10000`);
      checked.push(flag, value);
      index += 1;
      continue;
    }
    throw new Error("an x11vnc tracking argument is not allowed; only -noxdamage, -wait <ms> and -defer <ms> are");
  }
  return checked;
}

async function waitForPort(host: VncViewerHost): Promise<void> {
  const probe = `for i in $(seq 1 50); do socat -u OPEN:/dev/null TCP:127.0.0.1:${IN_DESKTOP_PORT} 2>/dev/null && exit 0; sleep 0.1; done; exit 1`;
  const result = await host.exec(["sh", "-c", probe], { allowFailure: true });
  if (result.code !== 0) throw new Error("the VNC server in the desktop did not start");
}
