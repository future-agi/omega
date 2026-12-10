import type { DockerRunner } from "./docker-runner.js";
import { LocalDeployError } from "./local-record.js";

/** Where the front's state volume is mounted: the target survives a front restart or a host reboot there, not on tmpfs. */
export const FRONT_STATE_DIR = "/front-state";
/** The front's current target ({generation, host, port}); read by the forwarder on every accepted connection. */
export const FRONT_TARGET_PATH = `${FRONT_STATE_DIR}/target`;
/** The writers' lock, on the front's tmpfs: concurrent execs are fenced, and a restart never leaves a stale lock behind. */
export const FRONT_LOCK_PATH = "/tmp/front-target.lock";
/** The refusal when the front's stored target cannot be read: no write can land until its state is reset (local-docker-front.ts names how). */
export const FRONT_UNREADABLE_TARGET = "The front's stored target is unreadable, so it cannot take a new target.";
const TARGET_SCRIPT = `
const fs = require("node:fs"), targetPath = ${JSON.stringify(FRONT_TARGET_PATH)};
const own = (value, key) => value !== null && typeof value === "object" && Object.hasOwn(value, key) ? value[key] : undefined;
function target(value) {
  const generation = own(value, "generation"), host = own(value, "host"), port = own(value, "port");
  if (!Number.isSafeInteger(generation) || generation < 1 || typeof host !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid target");
  return { generation, host, port };
}
`;

/** Each accepted TCP connection captures one target; half-closes preserve delayed/streamed replies. */
export const FRONT_FORWARDER_SCRIPT: string = TARGET_SCRIPT + `
const net = require("node:net");
net.createServer({ allowHalfOpen: true }, (socket) => {
  let upstream;
  const close = () => { socket.destroy(); if (upstream) upstream.destroy(); };
  socket.on("error", close);
  socket.on("close", () => { if (upstream) upstream.destroy(); });
  try {
    const current = target(JSON.parse(fs.readFileSync(targetPath, "utf8")));
    upstream = net.connect({ host: current.host, port: current.port, allowHalfOpen: true });
    upstream.on("error", close);
    upstream.on("close", () => { if (!upstream.readableEnded) socket.destroy(); });
    socket.pipe(upstream).pipe(socket);
  } catch { close(); }
}).listen(8080, "0.0.0.0");
`;

/**
 * Root exec owns the state directory. A lock on tmpfs fences concurrent execs; the generation fence reads the STORED target, so a
 * restarted front refuses a write at or below the generation it last accepted. The new target is written beside the old one,
 * flushed, and renamed over it, so a reader (or a crash) sees the old target or the new one, never part of one.
 * The lock file holds its writer's pid: a lock whose writer is gone (killed mid-write) is broken, never left to refuse every later
 * write. Under the lock, temporary files a dead writer left are removed first, so a reused pid never collides with one. A stored
 * target that cannot be read refuses the write with reason "unreadable" (the front then needs its state reset; see local-docker-front.ts).
 */
export const FRONT_CONTROL_SCRIPT: string = TARGET_SCRIPT + `
const lockPath = ${JSON.stringify(FRONT_LOCK_PATH)}, stateDir = targetPath.slice(0, targetPath.lastIndexOf("/"));
const base = targetPath.slice(targetPath.lastIndexOf("/") + 1);
function gone(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1 || pid === process.pid) return false;
  try { process.kill(pid, 0); return false; } catch (error) { return own(error, "code") === "ESRCH"; }
}
function lock() {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try { fs.writeFileSync(fd, String(process.pid)); } finally { fs.closeSync(fd); }
      return;
    } catch (error) {
      if (own(error, "code") !== "EEXIST" || attempt > 0) throw error;
      let holder = NaN;
      try { holder = Number(fs.readFileSync(lockPath, "utf8")); } catch {}
      if (!gone(holder)) throw error;
      // Break it by moving it aside under a name only this writer uses, then check that what moved still names the dead pid: a
      // writer that broke and re-took the lock in between holds a live one, which goes back untouched and this write is refused.
      const aside = lockPath + "." + process.pid + ".break";
      fs.renameSync(lockPath, aside);
      let moved = NaN;
      try { moved = Number(fs.readFileSync(aside, "utf8")); } catch {}
      if (moved !== holder) {
        // Put the live lock back without ever replacing one: link it back (fails if a third writer took the lock meanwhile, whose
        // lock then stands), and drop the aside copy either way.
        try { fs.linkSync(aside, lockPath); } catch {}
        try { fs.unlinkSync(aside); } catch {}
        throw error;
      }
      fs.unlinkSync(aside);
    }
  }
}
(async () => {
  let generation = 0, ok = false, locked = false, unreadable = false, temporary;
  try {
    if (process.argv[1] !== "set") throw new Error("Invalid action");
    const chunks = []; let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 4096) throw new Error("Input too large");
      chunks.push(chunk);
    }
    const next = target(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    lock(); locked = true;
    try { generation = target(JSON.parse(fs.readFileSync(targetPath, "utf8"))).generation; }
    catch (error) { if (own(error, "code") !== "ENOENT") { unreadable = true; throw error; } }
    if (next.generation <= generation) throw new Error("Stale target");
    for (const name of fs.readdirSync(stateDir)) {
      if (name.startsWith(base + ".") && name.endsWith(".tmp")) fs.unlinkSync(stateDir + "/" + name);
    }
    temporary = targetPath + "." + process.pid + ".tmp";
    const fd = fs.openSync(temporary, "wx", 0o644);
    try { fs.writeFileSync(fd, JSON.stringify(next)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.chmodSync(temporary, 0o644);
    fs.renameSync(temporary, targetPath);
    temporary = undefined;
    // Make the rename itself durable before acknowledging: after a host crash the volume holds this target.
    try { const dir = fs.openSync(stateDir, "r"); try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); } } catch {}
    generation = next.generation; ok = true;
  } catch { /* Only the sanitized receipt escapes, never input or filesystem diagnostics. */ }
  finally {
    if (temporary) { try { fs.unlinkSync(temporary); } catch {} }
    if (locked) { try { fs.unlinkSync(lockPath); } catch {} }
  }
  process.stdout.write(JSON.stringify({ ok, generation, ...(unreadable ? { reason: "unreadable" } : {}) }) + "\\n", () => process.exit(0));
})();
`;

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}
function argument(value: unknown): string {
  if (typeof value !== "string" || !value || value.startsWith("-") || /[\0\r\n]/.test(value)) throw new LocalDeployError("Invalid front arguments.");
  return value;
}
function fragment(value: unknown, flags: readonly string[]): string[] {
  if (!Array.isArray(value) || value.length % 2 !== 0) throw new LocalDeployError("Invalid front arguments.");
  const args: string[] = [];
  for (let i = 0; i < value.length; i += 2) {
    const flag = field(value, String(i));
    if (typeof flag !== "string" || !flags.includes(flag)) throw new LocalDeployError("Invalid front arguments.");
    args.push(flag, argument(field(value, String(i + 1))));
  }
  return args;
}

/**
 * `docker run` arguments for the front: non-root, read-only root, tmpfs /tmp, no secrets, the deployment labels, and one mount, its
 * own state volume at FRONT_STATE_DIR (a plain Docker volume name: no path, no mount options), where its target persists.
 */
export function frontRunArgs(o: { container: string; image: string; network: string; stateVolume: string; publish: readonly string[]; labels: readonly string[] }): string[] {
  const container = argument(field(o, "container")), image = argument(field(o, "image")), network = argument(field(o, "network"));
  const stateVolume = argument(field(o, "stateVolume"));
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(stateVolume)) throw new LocalDeployError("Invalid front arguments.");
  const publish = fragment(field(o, "publish"), ["--publish", "-p"]), labels = fragment(field(o, "labels"), ["--label"]);
  return ["run", "--detach", "--name", container, "--network", network, "--user", "node", "--read-only",
    "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=1m,mode=0755", "--volume", `${stateVolume}:${FRONT_STATE_DIR}`,
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
    "--restart", "unless-stopped", ...publish, ...labels, "--label", "org.omega.deploy.role=front", "--entrypoint", "node",
    image, "-e", FRONT_FORWARDER_SCRIPT];
}

/**
 * `docker create` arguments for a deployment's first front: the same container as frontRunArgs, created but not started, so it
 * holds no port until `docker start` (Docker allocates a published port only when the container starts).
 */
export function frontCreateArgs(o: Parameters<typeof frontRunArgs>[0]): string[] {
  return ["create", ...frontRunArgs(o).slice(2)];
}

/**
 * `docker run` arguments for a one-off container that writes a target onto a front's state volume before the front starts: the
 * front's own control script (FRONT_CONTROL_SCRIPT, the same lock, generation fence and atomic write as retargetFront), as root
 * on that volume only, with no network, a read-only root, no capabilities and the deployment labels. `--rm` removes it when `docker run`
 * exits; one that missed its deadline or failed can remain, and prepareFirstFront then `rm --force`s it by its four labels (removeFrontSeeds).
 */
export function frontSeedArgs(o: { image: string; stateVolume: string; labels: readonly string[] }): string[] {
  const image = argument(field(o, "image")), stateVolume = argument(field(o, "stateVolume"));
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(stateVolume)) throw new LocalDeployError("Invalid front arguments.");
  // Root, not `node`, on purpose. The front image creates no /front-state (runtimeDockerfile and projectDockerfile make only the
  // project and data directories), so Docker makes the mount point of a fresh state volume root:root 0755. The control script
  // writes the target on that volume and its lock on the root-owned /tmp tmpfs, and a `node` user can write neither (a seed run
  // as node is refused with "Permission denied"; checked against the node:22 base, which has no /front-state). It is the user
  // of retargetFront's `exec -u 0` too. The seed keeps no network, no capability, a read-only root and the volume as its only
  // mount, so root here reaches nothing the exec into the running front does not already.
  const labels = fragment(field(o, "labels"), ["--label"]);
  return ["run", "--rm", "-i", "--network", "none", "--user", "0", "--read-only",
    "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=1m,mode=0755", "--volume", `${stateVolume}:${FRONT_STATE_DIR}`,
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true", ...labels, "--label", "org.omega.deploy.role=front-seed",
    "--entrypoint", "node", image, "-e", FRONT_CONTROL_SCRIPT, "set"];
}

/**
 * Write `target` onto a front's state volume before the front runs (frontSeedArgs); resolves only on the control script's own
 * receipt, as retargetFront does. A front started from that volume serves the target from its first connection.
 */
export async function seedFrontTarget(docker: DockerRunner, o: { image: string; stateVolume: string; labels: readonly string[] },
  target: { generation: number; host: string; port: number }, timeoutMs = 30_000): Promise<number> {
  let args: string[];
  try { args = frontSeedArgs(o); } catch { throw new LocalDeployError("Front target refused or unconfirmed; reconcile its target before cleanup."); }
  return sendTarget(docker, args, target, timeoutMs, "Front seed deadline exceeded");
}

/** Captured container identity only; a lost acknowledgement is ambiguous and must be reconciled. */
export async function retargetFront(docker: DockerRunner, frontId: string,
  target: { generation: number; host: string; port: number }, timeoutMs = 3_000): Promise<number> {
  const id = typeof frontId === "string" && /^[0-9a-f]{64}$/.test(frontId) ? frontId : undefined;
  if (id === undefined) throw new LocalDeployError("Front retarget refused or unconfirmed; reconcile its target before cleanup.");
  return sendTarget(docker, ["exec", "-i", "-u", "0", id, "node", "-e", FRONT_CONTROL_SCRIPT, "set"], target, timeoutMs, "Front exec deadline exceeded");
}

/** Send one target to FRONT_CONTROL_SCRIPT run by `args` (an exec into the front, or a seed run) and check its receipt. */
async function sendTarget(docker: DockerRunner, args: readonly string[], target: { generation: number; host: string; port: number },
  timeoutMs: number, late: string): Promise<number> {
  let timer: ReturnType<typeof setTimeout> | undefined, unreadable = false;
  try {
    const generation = field(target, "generation"), host = field(target, "host"), port = field(target, "port");
    if (typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 1 ||
        typeof host !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/.test(host) ||
        typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535 ||
        !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) throw new Error("Invalid front target");
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(late)), timeoutMs);
    });
    const result = await Promise.race([docker([...args], {
      input: JSON.stringify({ generation, host, port }) + "\n", timeoutMs
    }), deadline]);
    const stdout = field(result, "stdout");
    if (field(result, "code") !== 0 || typeof stdout !== "string" || Buffer.byteLength(stdout, "utf8") > 4096) throw new Error("Invalid front receipt");
    const reply: unknown = JSON.parse(stdout);
    if (field(reply, "reason") === "unreadable") unreadable = true;
    if (field(reply, "ok") !== true || field(reply, "generation") !== generation) throw new Error("Front target refused");
    return generation;
  } catch {
    // An unreadable stored target refuses every write until the front's state is reset; say so (FRONT_UNREADABLE_TARGET).
    throw new LocalDeployError(unreadable ? FRONT_UNREADABLE_TARGET : "Front retarget refused or unconfirmed; reconcile its target before cleanup.");
  }
  finally { clearTimeout(timer); }
}
