// Which port `omega dev` listens on: one concern. Without `--port`, Studio's own port, 4191, else the next free one a
// browser will open (said in the first line it prints), so a bookmark keeps working across starts. `--port <n>` takes
// exactly that port, and `--port 0` any free one (what scripts and tests use).
//
// Browsers refuse some ports outright: the Fetch Standard's "bad port" list (https://fetch.spec.whatwg.org/#port-blocking).
// 4190 (ManageSieve) is on it: Firefox and Safari (WebKit) never load a page there, and Node's own fetch refuses it;
// Chromium 155 does load it (measured, lane L5 e2e). So Studio's own port is 4191 (ruling 2026-10-21: the spec moved
// from 4190, which browsers block), and the walk from it never listens on a listed port.

/** Studio's own port, where the default walk starts (STUDIO-10X §6.1). */
export const DEFAULT_STUDIO_PORT = 4191;

/** The Fetch Standard's bad ports: a page on one of these does not load in Firefox or Safari. */
export const BROWSER_BLOCKED_PORTS: ReadonlySet<number> = new Set([
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113,
  115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556,
  563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667,
  6668, 6669, 6679, 6697, 10080
]);
/** How many ports from 4191 on `omega dev` tries before it gives up (blocked ones are skipped, not counted). */
export const DEFAULT_PORT_TRIES = 20;

/** `--port`: an exact port, or Studio's own (4191, then the next free one). */
export type StudioDevPort = { readonly kind: "exact"; readonly port: number } | { readonly kind: "default" };

/** The ports to try, in order: never one a browser refuses. */
export function candidatePorts(port: StudioDevPort, tries = DEFAULT_PORT_TRIES): number[] {
  if (port.kind === "exact") return [port.port];
  const ports: number[] = [];
  for (let candidate = DEFAULT_STUDIO_PORT; ports.length < tries && candidate <= 65535; candidate += 1) {
    if (!BROWSER_BLOCKED_PORTS.has(candidate)) ports.push(candidate);
  }
  return ports;
}

/** Why an exact `--port` cannot serve Studio's page, or undefined when it can (0 means any free port). */
export function exactPortProblem(port: number): string | undefined {
  if (port === 0 || !BROWSER_BLOCKED_PORTS.has(port)) return undefined;
  return `Port ${port} is on the Fetch Standard's blocked-port list: Firefox and Safari will not open Studio there. Pick another --port.`;
}

/** True for the error `listen` gives when another process holds the port. */
export function isPortTaken(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "EADDRINUSE";
}

/** True for the error `listen` gives when this user may not have the port: Windows keeps some for itself and its services. */
function isPortRefused(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "EACCES" && (error as { syscall?: unknown }).syscall === "listen";
}

/**
 * Starts on the first port that is free: `start(port)` is tried for each candidate in order, and only "port taken"
 * or "port refused" moves on to the next. Other failures are unchanged; an exact port gets a named error with the same code.
 */
export async function startOnFreePort<T>(port: StudioDevPort, start: (port: number) => Promise<T>, tries = DEFAULT_PORT_TRIES): Promise<T> {
  if (port.kind === "exact") {
    const problem = exactPortProblem(port.port);
    if (problem !== undefined) throw new Error(problem);
  }
  const ports = candidatePorts(port, tries);
  for (const [index, candidate] of ports.entries()) {
    try { return await start(candidate); }
    catch (error) {
      const refused = isPortRefused(error);
      if (!refused && !isPortTaken(error)) throw error;
      if (refused && port.kind === "exact") throw Object.assign(new Error(`Port ${candidate} is kept by the system on this machine. Start omega dev without --port to take the next free one.`), { code: "EACCES" });
      if (port.kind === "exact") throw Object.assign(new Error(`Port ${candidate} is in use. Stop what holds it, or start omega dev without --port to take the next free one.`), { code: "EADDRINUSE" });
      if (index === ports.length - 1) {
        throw new Error(`Ports ${ports[0]} to ${candidate} are all in use. Pass --port <n> for another one, or --port 0 for any free port.`);
      }
    }
  }
  throw new Error("No port to try.");
}
