// Cloud-only: real loopback TCP, VM scripts, and child-node control writers; no Docker.
// BASE has no front: inert exports/listener let behavioural assertions fail, not collection/imports.
import * as fs from "node:fs";
import * as net from "node:net";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { afterEach, expect, it, vi } from "vitest";
import type { DockerCallOptions, DockerResult, DockerRunner } from "./docker-runner.js";
import { labelArgs, LABELS, LocalDeployError } from "./local-record.js";

type Target = { generation: number; host: string; port: number };
type RunOptions = { container: string; image: string; network: string; stateVolume: string; publish: readonly string[]; labels: readonly string[] };
type Api = {
  FRONT_FORWARDER_SCRIPT: string; FRONT_CONTROL_SCRIPT: string; FRONT_TARGET_PATH: string; FRONT_STATE_DIR: string; FRONT_LOCK_PATH: string;
  frontRunArgs(options: RunOptions): string[];
  retargetFront(docker: DockerRunner, id: string, target: Target, timeoutMs?: number): Promise<number | undefined>;
};
const ID = "b".repeat(64);
const cleanups: Array<() => void | Promise<unknown>> = [];
const servers: net.Server[] = [];
const sockets = new Set<net.Socket>();
afterEach(async () => {
  vi.useRealTimers();
  // Emergency fixture disposal is AFTER each test's explicit zero-connection assertions.
  for (const socket of sockets) socket.destroy();
  const errors: unknown[] = [];
  for (const cleanup of cleanups.splice(0).reverse()) {
    try { await cleanup(); } catch (error) { errors.push(error); }
  }
  servers.length = 0;
  sockets.clear();
  if (errors.length) throw new AggregateError(errors, "Fixture cleanup failed");
});
function own(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && Object.hasOwn(value, key)
    ? (value as Record<string, unknown>)[key] : undefined;
}
async function api(): Promise<Api> {
  const source = new URL("./front-proxy.ts", import.meta.url);
  // Do not swallow a broken implementation's import errors. Only the absent BASE uses inert seams.
  const module: unknown = fs.existsSync(fileURLToPath(source)) ? await import(/* @vite-ignore */ source.href) : {};
  const text = (key: string, fallback = "") => typeof own(module, key) === "string" ? own(module, key) as string : fallback;
  const run = own(module, "frontRunArgs"), retarget = own(module, "retargetFront");
  return {
    FRONT_TARGET_PATH: text("FRONT_TARGET_PATH", "/tmp/front-target"),
    FRONT_STATE_DIR: text("FRONT_STATE_DIR"), FRONT_LOCK_PATH: text("FRONT_LOCK_PATH"),
    FRONT_FORWARDER_SCRIPT: text("FRONT_FORWARDER_SCRIPT"), FRONT_CONTROL_SCRIPT: text("FRONT_CONTROL_SCRIPT"),
    frontRunArgs: typeof run === "function" ? run as Api["frontRunArgs"] : () => [],
    retargetFront: typeof retarget === "function" ? retarget as Api["retargetFront"] : async () => undefined
  };
}
function trackSocket(socket: net.Socket) {
  sockets.add(socket);
  socket.on("error", () => undefined);
  socket.once("close", () => sockets.delete(socket));
  return socket;
}
// Product-owned sockets (the forwarder's accepted and upstream sockets) are observed only: no fixture error
// handler, so an unhandled socket error in the forwarder still fails the test instead of being swallowed.
function observeSocket(socket: net.Socket) {
  sockets.add(socket);
  socket.once("close", () => sockets.delete(socket));
  return socket;
}
function observe(server: net.Server) {
  servers.push(server);
  server.on("connection", observeSocket);
  cleanups.push(async () => {
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return server;
}
function track(server: net.Server) {
  servers.push(server);
  server.on("connection", trackSocket);
  cleanups.push(async () => {
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return server;
}
function portOf(server: net.Server): number { return (server.address() as net.AddressInfo).port; }
async function listen(server: net.Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return portOf(server);
}
async function backend(name: string, listener?: (socket: net.Socket) => void) {
  const server = track(net.createServer({ allowHalfOpen: true }, listener ?? ((socket) => {
    let input = "";
    socket.on("data", (chunk) => {
      input += chunk.toString();
      let at: number;
      while ((at = input.indexOf("\n")) !== -1) {
        socket.write(`${name}:${input.slice(0, at)}\n`);
        input = input.slice(at + 1);
      }
    });
    socket.on("end", () => socket.end(`${name}:finished`));
  })));
  return { host: "127.0.0.1", port: await listen(server) };
}
async function open(port: number, allowHalfOpen = true) {
  const socket = trackSocket(net.connect({ host: "127.0.0.1", port, allowHalfOpen }));
  await once(socket, "connect");
  return socket;
}
async function within<T>(pending: Promise<T>, absent: T, ms = 1_500): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([pending, new Promise<T>((resolve) => { timer = setTimeout(() => resolve(absent), ms); })]); }
  finally { clearTimeout(timer); }
}
function closed(socket: net.Socket) {
  // 'destroyed' precedes the close event; the tracked set records actual completion.
  return !sockets.has(socket) ? Promise.resolve(true) : new Promise<boolean>((resolve) => socket.once("close", () => resolve(true)));
}
function readAll(socket: net.Socket): Promise<Buffer> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.once("end", () => resolve(Buffer.concat(chunks)));
  });
}
async function exchange(socket: net.Socket, message: string) {
  let received = "";
  let onData!: (chunk: Buffer) => void;
  const reply = new Promise<string>((resolve) => {
    onData = (chunk) => {
      received += chunk.toString();
      const at = received.indexOf("\n");
      if (at !== -1) resolve(received.slice(0, at));
    };
    socket.on("data", onData);
  });
  socket.write(message + "\n");
  try { return await within(reply, ""); }
  finally { socket.off("data", onData); }
}
async function finish(socket: net.Socket, expected: string) {
  const tail = readAll(socket), done = closed(socket);
  socket.end();
  expect((await within(tail, Buffer.alloc(0))).toString()).toBe(expected);
  expect(await within(done, false)).toBe(true);
}
async function noLeaks() {
  await expect.poll(async () => Promise.all(servers.map((server) => new Promise<number>((resolve, reject) => {
    server.getConnections((error, count) => error ? reject(error) : resolve(count));
  }))), { timeout: 1_500, interval: 10 }).toEqual(servers.map(() => 0));
  await expect.poll(() => sockets.size, { timeout: 1_500, interval: 10 }).toBe(0);
}
function harness(mod: Api) {
  const directory = fs.mkdtempSync(join(tmpdir(), "omega-front-test-"));
  cleanups.push(() => fs.rmSync(directory, { recursive: true, force: true }));
  const targetPath = join(directory, "front-target");
  // The writer lock: its own (tmpfs) path when the module names one, else beside the target.
  const lockPath = mod.FRONT_LOCK_PATH === "" ? `${targetPath}.lock` : join(directory, "front-target.lock");
  const script = (source: string) => {
    const aimed = source.replaceAll(JSON.stringify(mod.FRONT_TARGET_PATH), JSON.stringify(targetPath));
    return mod.FRONT_LOCK_PATH === "" ? aimed : aimed.replaceAll(JSON.stringify(mod.FRONT_LOCK_PATH), JSON.stringify(lockPath));
  };
  const calls: { args: readonly string[]; options?: DockerCallOptions }[] = [];
  const upstreams: net.Socket[] = [];
  const accepted: Array<{ peer: number; target: Target | undefined }> = [];
  const read = (): Target | undefined => fs.existsSync(targetPath) ? JSON.parse(fs.readFileSync(targetPath, "utf8")) as Target : undefined;
  let unreadable = false;
  const connect = vi.fn((options: net.NetConnectOpts) => {
    const socket = observeSocket(net.connect(options));
    upstreams.push(socket);
    return socket;
  });
  const docker: DockerRunner = async (args, options) => {
    calls.push({ args: [...args], options });
    expect(args).toEqual(["exec", "-i", "-u", "0", ID, "node", "-e", mod.FRONT_CONTROL_SCRIPT, "set"]);
    expect(options).not.toHaveProperty("env");
    expect(options).not.toHaveProperty("onLine");
    let stdout = "";
    const input = own(options, "input");
    await runInNewContext(script(mod.FRONT_CONTROL_SCRIPT), {
      require: (name: string) => { expect(name).toBe("node:fs"); return fs; }, Buffer,
      process: { pid: process.pid, argv: ["node", "set"], stdin: Readable.from([Buffer.from(typeof input === "string" ? input : "")]),
        stdout: { write: (text: string, done?: () => void) => { stdout += text; done?.(); } },
        exit: (code: number) => { expect(code).toBe(0); } }
    });
    expect(stdout.trim().split("\n")).toHaveLength(1);
    return { code: 0, stdout, stderr: "" };
  };
  let writerId = 0;
  function writer(target: Target, gate = false) {
    const releasePath = join(directory, `release-${++writerId}`);
    // Hold a REAL writer inside rename, after it owns the lock and has written the temporary file.
    // Other child writers and loopback readers continue on separate event loops.
    const barrier = gate ? `
      (() => {
        const fs = require("node:fs"), rename = fs.renameSync;
        fs.renameSync = (...args) => {
          process.stdout.write("READY\\n");
          const wait = new Int32Array(new SharedArrayBuffer(4)), deadline = Date.now() + 4000;
          while (!fs.existsSync(${JSON.stringify(releasePath)})) {
            if (Date.now() > deadline) throw new Error("Fixture gate deadline");
            Atomics.wait(wait, 0, 0, 10);
          }
          return rename(...args);
        };
      })();
    ` : "";
    const child = spawn(process.execPath, ["-e", barrier + script(mod.FRONT_CONTROL_SCRIPT), "set"], { stdio: ["pipe", "pipe", "pipe"], env: {} });
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout = (stdout + chunk.toString()).slice(-4096); });
    child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-4096); });
    child.stdin.on("error", () => undefined);
    const done = new Promise<{ code: number | null; receipt: unknown; stderr: string }>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => {
        const line = stdout.trim().split("\n").filter((item) => item !== "READY").at(-1);
        let receipt: unknown;
        try { receipt = line ? JSON.parse(line) : undefined; } catch { receipt = undefined; }
        resolve({ code, receipt, stderr });
      });
    });
    // Attach a rejection handler immediately, including when the caller is still awaiting READY.
    void done.catch(() => undefined);
    const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
    child.once("close", () => clearTimeout(timer));
    cleanups.push(async () => {
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await done;
    });
    child.stdin.end(JSON.stringify(target));
    return { done, ready: () => stdout.includes("READY\n"), release: () => fs.writeFileSync(releasePath, "go") };
  }
  return {
    directory, targetPath, lockPath, script, calls, docker, connect, upstreams, accepted, read, writer,
    denyReads: () => { unreadable = true; },
    set: (target: Target) => mod.retargetFront(docker, ID, target),
    async start(observeAccepts = false) {
      let server: net.Server | undefined, accepting: net.Socket | undefined;
      runInNewContext(script(mod.FRONT_FORWARDER_SCRIPT), {
        require: (name: string) => {
          if (name === "node:fs") return { ...fs, readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
            if (unreadable) throw new Error("unreadable fixture");
            const bytes = fs.readFileSync(...args);
            // Observe the exact atomic read used by this accept, not a second read racing rename.
            if (observeAccepts && accepting) accepted.push({ peer: accepting.remotePort!, target: JSON.parse(bytes.toString()) as Target });
            return bytes;
          } };
          expect(name).toBe("node:net");
          return { connect, createServer: (options: net.ServerOpts, listener: (socket: net.Socket) => void) => {
            const front = observe(net.createServer(options, (socket) => {
              accepting = socket;
              try { listener(socket); } finally { accepting = undefined; }
            }));
            server = front;
            return { listen: (port: number, host: string) => {
              expect([port, host]).toEqual([8080, "0.0.0.0"]);
              front.listen(0, "127.0.0.1");
              return front;
            } };
          } };
        }, Buffer
      });
      // The missing feature has no routing or refusal behaviour. An inert fixture listener makes
      // that observable as absent bytes / an unclosed connection, never a module-availability error.
      if (!server) { server = track(net.createServer({ allowHalfOpen: true })); server.listen(0, "127.0.0.1"); }
      await once(server, "listening");
      return portOf(server);
    }
  };
}

it("the forwarder sends each new connection to the current target and keeps open connections on their upstream", async () => {
  const mod = await api(), h = harness(mod);
  const old = await backend("old"), next = await backend("next");
  expect(await h.set({ generation: 1, ...old })).toBe(1);
  const port = await h.start(), held = await open(port);
  expect(await exchange(held, "before")).toBe("old:before");
  expect(await h.set({ generation: 2, ...next })).toBe(2);
  expect(await exchange(held, "after")).toBe("old:after");
  const fresh = await open(port);
  expect(await exchange(fresh, "new")).toBe("next:new");
  await finish(held, "old:finished");
  await finish(fresh, "next:finished");
  expect(h.calls[1]!.options).toEqual({ input: JSON.stringify({ generation: 2, ...next }) + "\n", timeoutMs: 3_000 });
  expect(h.calls[1]!.args.join(" ")).not.toContain(JSON.stringify(next));
  expect(fs.statSync(h.targetPath).mode & 0o777).toBe(0o644);
  expect(fs.readdirSync(h.directory)).toEqual(["front-target"]);
  await noLeaks();
}, 10_000);

it("a retarget with a stale generation is refused and the target is unchanged", async () => {
  const mod = await api(), h = harness(mod), target = { generation: 8, host: "r8", port: 8080 };
  await expect(h.set(target)).resolves.toBe(8);
  for (const generation of [7, 8]) {
    await expect(h.set({ generation, host: "r7", port: 8080 })).rejects.toBeInstanceOf(LocalDeployError);
    expect(h.read()).toEqual(target);
  }
  // Retain the original lock-refusal case; a separate test below overlaps actual child writers.
  fs.mkdirSync(h.lockPath);
  await expect(h.set({ ...target, generation: 9 })).rejects.toBeInstanceOf(LocalDeployError);
  expect(h.read()).toEqual(target);
  fs.rmdirSync(h.lockPath);
  await expect(h.set({ ...target, generation: 9 })).resolves.toBe(9);
  const invalid = [Object.create(target) as Target, { ...target, generation: -1 }, { ...target, generation: 1.5 },
    { ...target, port: 0 }, { ...target, port: 65536 }, { ...target, host: "r8/other" }];
  const count = h.calls.length;
  for (const bad of invalid) await expect(h.set(bad)).rejects.toBeInstanceOf(LocalDeployError);
  expect(h.calls).toHaveLength(count);
  for (const input of ["{", "null", JSON.stringify({ ...target, generation: 10, host: "r8/other" }), "x".repeat(4097)]) {
    const reply = await h.docker(["exec", "-i", "-u", "0", ID, "node", "-e", mod.FRONT_CONTROL_SCRIPT, "set"], { input });
    expect(own(JSON.parse(reply.stdout), "ok")).toBe(false);
    expect(h.read()!.generation).toBe(9);
  }
  const good: DockerResult = { code: 0, stdout: '{"ok":true,"generation":10}\n', stderr: "" };
  const failures = [
    { ...good, code: 1, stderr: "private diagnostic fixture" },
    { ...good, stdout: '{"ok":false,"generation":10}' }, { ...good, stdout: '{"ok":true,"generation":9}' },
    { ...good, stdout: '{"ok":true,"generation":11}' }, { ...good, stdout: '{"ok":true,"generation":"10"}' },
    { ...good, stdout: "not-json" }, { ...good, stdout: good.stdout.repeat(2) },
    { ...good, stdout: good.stdout + " ".repeat(4096) }, Object.create(good) as DockerResult
  ];
  for (const failure of failures) {
    await expect(mod.retargetFront(async () => failure, ID, { ...target, generation: 10 })).rejects.toMatchObject({
      name: "LocalDeployError", message: expect.not.stringContaining("private diagnostic fixture")
    });
  }
  await expect(mod.retargetFront(async () => { throw new Error("private diagnostic fixture"); }, ID, target))
    .rejects.toMatchObject({ name: "LocalDeployError", message: expect.not.stringContaining("private diagnostic fixture") });
  const noCall = vi.fn(async () => good);
  await expect(mod.retargetFront(noCall, "front-name", target)).rejects.toBeInstanceOf(LocalDeployError);
  for (const timeout of [0, -1, NaN, Infinity, 2_147_483_648]) {
    await expect(mod.retargetFront(noCall, ID, target, timeout)).rejects.toBeInstanceOf(LocalDeployError);
  }
  expect(noCall).not.toHaveBeenCalled();
  vi.useFakeTimers();
  const pending = mod.retargetFront(() => new Promise<DockerResult>(() => undefined), ID, target, 30)
    .catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(30);
  expect(await pending).toBeInstanceOf(LocalDeployError);
  expect(vi.getTimerCount()).toBe(0);
}, 10_000);

it("the forwarder refuses connections while no target is set", async () => {
  const mod = await api(), h = harness(mod), port = await h.start();
  async function refused() {
    const socket = trackSocket(net.connect({ host: "127.0.0.1", port }));
    let received = "";
    socket.on("data", (chunk) => { received += chunk.toString(); });
    expect(await within(closed(socket), false)).toBe(true);
    expect(received).toBe("");
    await noLeaks();
  }
  await refused();
  fs.writeFileSync(h.targetPath, "not-json");
  await refused();
  fs.writeFileSync(h.targetPath, JSON.stringify({ generation: 1, host: "r1", port: 0 }));
  await refused();
  fs.writeFileSync(h.targetPath, JSON.stringify({ generation: 1, host: "r1", port: 8080 }));
  h.denyReads();
  await refused();
  expect(h.connect).not.toHaveBeenCalled();
}, 10_000);

it("the front runs non-root, read-only, with no secrets and the deployment labels", async () => {
  const mod = await api();
  const labels = labelArgs("omega", "demo", { [LABELS.owner]: "fixture-owner" });
  const options: RunOptions = { container: "omega-demo-front", image: "omega-demo:r2", network: "omega-demo-net",
    stateVolume: "omega-demo-front-state", publish: ["--publish", "127.0.0.1:8088:8080"], labels };
  const args = mod.frontRunArgs(options);
  expect(args.slice(0, 2)).toEqual(["run", "--detach"]);
  for (const pair of [["--name", options.container], ["--network", options.network], ["--user", "node"],
    ["--entrypoint", "node"], ["--cap-drop", "ALL"], ["--security-opt", "no-new-privileges:true"],
    ["--label", "org.omega.deploy.role=front"], options.publish]) {
    expect(args.some((arg, index) => arg === pair[0] && args[index + 1] === pair[1])).toBe(true);
  }
  for (let index = 0; index < labels.length; index += 2) {
    expect(args.some((arg, at) => arg === labels[index] && args[at + 1] === labels[index + 1])).toBe(true);
  }
  expect(args).toContain("--read-only");
  expect(args[args.indexOf("--tmpfs") + 1]).toMatch(/^\/tmp:.*mode=0755/);
  expect(args.slice(-3)).toEqual([options.image, "-e", mod.FRONT_FORWARDER_SCRIPT]);
  const dockerArgs = args.slice(0, args.indexOf(options.image));
  // The front's only mount is its own state volume (asserted in the next test); never the run store, never secrets.
  for (const forbidden of ["--env", "-e", "--env-file", "--privileged", "--mount"]) expect(dockerArgs).not.toContain(forbidden);
  expect(dockerArgs.filter((arg) => arg === "--publish")).toHaveLength(1);
  expect(options.labels).toEqual(labels);
  expect(options.publish).toEqual(["--publish", "127.0.0.1:8088:8080"]);
  expect(() => mod.frontRunArgs(Object.create(options) as RunOptions)).toThrow(LocalDeployError);
  expect(() => mod.frontRunArgs({ ...options, publish: ["--env", "INJECTED"] })).toThrow(LocalDeployError);
  expect(() => mod.frontRunArgs({ ...options, labels: ["--privileged", "yes"] })).toThrow(LocalDeployError);
}, 10_000);

it("the front mounts its own state volume at the state directory, and keeps its target there, with the writer lock on tmpfs", async () => {
  const mod = await api();
  expect(mod.FRONT_STATE_DIR).toBe("/front-state");
  expect(mod.FRONT_TARGET_PATH).toBe("/front-state/target");
  expect(mod.FRONT_LOCK_PATH).toMatch(/^\/tmp\//);
  const options: RunOptions = { container: "omega-demo-front", image: "omega-demo:r2", network: "omega-demo-net",
    stateVolume: "omega-demo-front-state", publish: ["--publish", "127.0.0.1:8088:8080"], labels: labelArgs("omega", "demo") };
  const args = mod.frontRunArgs(options), dockerArgs = args.slice(0, args.indexOf(options.image));
  expect(dockerArgs.filter((arg) => arg === "--volume")).toHaveLength(1);
  expect(dockerArgs[dockerArgs.indexOf("--volume") + 1]).toBe("omega-demo-front-state:/front-state");
  expect(dockerArgs).toContain("--read-only");
  for (const stateVolume of ["", "-v", "evil:/etc", "a/b", "x\n"]) expect(() => mod.frontRunArgs({ ...options, stateVolume })).toThrow(LocalDeployError);
  // The exact paths the scripts read and write: both read the persisted target, and the writer takes its lock on tmpfs. What
  // the writer does with them (the fence, the atomic replace, stale files and locks) is proven by running it, in the tests below.
  const target = JSON.stringify(mod.FRONT_TARGET_PATH);
  expect(mod.FRONT_FORWARDER_SCRIPT).toContain(target);
  expect(mod.FRONT_CONTROL_SCRIPT).toContain(target);
  expect(mod.FRONT_CONTROL_SCRIPT).toContain(JSON.stringify(mod.FRONT_LOCK_PATH));
});

it("a temporary file a dead writer left on the state volume is replaced under the lock, never a reason to refuse", async () => {
  const mod = await api(), h = harness(mod), first = { generation: 1, host: "r1", port: 8080 };
  // The same pid a restarted container's writer can get again, and another writer's leftover.
  fs.writeFileSync(`${h.targetPath}.${process.pid}.tmp`, "stale");
  fs.writeFileSync(`${h.targetPath}.999999.tmp`, "stale");
  await expect(h.set(first)).resolves.toBe(1);
  expect(h.read()).toEqual(first);
  expect(fs.readdirSync(h.directory).filter((name) => name.endsWith(".tmp"))).toEqual([]);
});

it("a lock left by a writer that is gone is broken; a lock a live process holds still refuses", async () => {
  const mod = await api(), h = harness(mod), first = { generation: 1, host: "r1", port: 8080 };
  const gone = spawn(process.execPath, ["-e", ""], { stdio: "ignore", env: {} });
  await once(gone, "exit");
  fs.writeFileSync(h.lockPath, String(gone.pid));
  expect((await h.writer(first).done).receipt).toEqual({ ok: true, generation: 1 });
  expect(h.read()).toEqual(first);
  expect(fs.existsSync(h.lockPath)).toBe(false);
  fs.writeFileSync(h.lockPath, String(process.pid));
  expect((await h.writer({ generation: 2, host: "r2", port: 8080 }).done).receipt).toMatchObject({ ok: false });
  expect(h.read()).toEqual(first);
  expect(fs.readFileSync(h.lockPath, "utf8")).toBe(String(process.pid));
  fs.rmSync(h.lockPath);
}, 10_000);

it("a dead writer's lock that another writer re-took meanwhile is not broken: the writer refuses and the live lock stays", async () => {
  const mod = await api(), h = harness(mod);
  const gone = spawn(process.execPath, ["-e", ""], { stdio: "ignore", env: {} });
  await once(gone, "exit");
  fs.writeFileSync(h.lockPath, String(gone.pid));
  // Between this writer reading the dead pid and breaking the lock, another writer breaks it and takes it (a live pid).
  const swap = `
    (() => {
      const fs = require("node:fs"), lock = ${JSON.stringify(h.lockPath)}, live = ${JSON.stringify(String(process.pid))};
      for (const method of ["renameSync", "unlinkSync"]) {
        const original = fs[method];
        fs[method] = (...args) => { if (args[0] === lock) fs.writeFileSync(lock, live); return original(...args); };
      }
    })();
  `;
  const child = spawn(process.execPath, ["-e", swap + h.script(mod.FRONT_CONTROL_SCRIPT), "set"], { stdio: ["pipe", "pipe", "pipe"], env: {} });
  let stdout = "";
  child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
  child.stdin.end(JSON.stringify({ generation: 1, host: "r1", port: 8080 }));
  await once(child, "close");
  expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toMatchObject({ ok: false });
  expect(h.read()).toBeUndefined();
  expect(fs.readFileSync(h.lockPath, "utf8")).toBe(String(process.pid));
  expect(fs.readdirSync(h.directory).filter((name) => name !== "front-target.lock")).toEqual([]);
  fs.rmSync(h.lockPath);
}, 10_000);

it("three writers: a lock a third writer took while this one held a live lock aside is kept, and the aside copy is dropped", async () => {
  const mod = await api(), h = harness(mod);
  const gone = spawn(process.execPath, ["-e", ""], { stdio: "ignore", env: {} });
  await once(gone, "exit");
  fs.writeFileSync(h.lockPath, String(gone.pid));
  const second = String(process.pid), third = `${process.pid}\n`;
  // Writer two re-takes the dead lock just before this writer moves it aside; writer three takes a new one just after.
  const race = `
    (() => {
      const fs = require("node:fs"), lock = ${JSON.stringify(h.lockPath)};
      const original = fs.renameSync;
      fs.renameSync = (...args) => {
        if (args[0] !== lock) return original(...args);
        fs.writeFileSync(lock, ${JSON.stringify(second)});
        const result = original(...args);
        fs.writeFileSync(lock, ${JSON.stringify(third)});
        return result;
      };
    })();
  `;
  const child = spawn(process.execPath, ["-e", race + h.script(mod.FRONT_CONTROL_SCRIPT), "set"], { stdio: ["pipe", "pipe", "pipe"], env: {} });
  let stdout = "";
  child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); });
  child.stdin.end(JSON.stringify({ generation: 1, host: "r1", port: 8080 }));
  await once(child, "close");
  expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toMatchObject({ ok: false });
  expect(fs.readFileSync(h.lockPath, "utf8")).toBe(third);
  expect(fs.readdirSync(h.directory).filter((name) => name !== "front-target.lock")).toEqual([]);
  expect(h.read()).toBeUndefined();
  fs.rmSync(h.lockPath);
}, 10_000);

it("a stored target that cannot be read refuses a write and says the stored target is unreadable", async () => {
  const mod = await api(), h = harness(mod);
  fs.writeFileSync(h.targetPath, "{\"generation\":");
  await expect(h.set({ generation: 1, host: "r1", port: 8080 })).rejects.toThrow(/unreadable/);
  expect(fs.readFileSync(h.targetPath, "utf8")).toBe("{\"generation\":");
});

it("a restarted forwarder serves the persisted target with no new write, and a restarted writer refuses a generation at or below it", async () => {
  const mod = await api(), h = harness(mod), up = await backend("persisted");
  await expect(h.set({ generation: 5, ...up })).resolves.toBe(5);
  const writes = h.calls.length;
  // A restart is a fresh forwarder process over the same state file; nothing writes in between.
  for (let boot = 0; boot < 2; boot += 1) {
    const port = await h.start();
    const socket = await open(port);
    expect(await exchange(socket, "ping")).toBe("persisted:ping");
    await finish(socket, "persisted:finished");
  }
  expect(h.calls.length).toBe(writes);
  for (const generation of [4, 5]) await expect(h.set({ generation, host: "r4", port: 8080 })).rejects.toBeInstanceOf(LocalDeployError);
  expect(h.read()).toEqual({ generation: 5, ...up });
  await expect(h.set({ generation: 6, ...up })).resolves.toBe(6);
  await noLeaks();
}, 10_000);

it("a target is published atomically only after the complete replacement is written", async () => {
  const h = harness(await api()), first = { generation: 1, host: "r1", port: 8080 }, next = { generation: 2, host: "r2", port: 9090 };
  await h.set(first);
  expect(h.read()).toEqual(first);
  const writer = h.writer(next, true);
  await expect.poll(writer.ready, { timeout: 2_000 }).toBe(true);
  expect(h.read()).toEqual(first);
  const temporary = fs.readdirSync(h.directory).filter((name) => name.endsWith(".tmp"));
  expect(temporary).toHaveLength(1);
  expect(JSON.parse(fs.readFileSync(join(h.directory, temporary[0]!), "utf8"))).toEqual(next);
  expect(fs.statSync(join(h.directory, temporary[0]!)).mode & 0o777).toBe(0o644);
  writer.release();
  expect(await writer.done).toEqual({ code: 0, receipt: { ok: true, generation: 2 }, stderr: "" });
  expect(h.read()).toEqual(next);
  expect(fs.statSync(h.targetPath).mode & 0o777).toBe(0o644);
  expect(fs.readdirSync(h.directory).filter((name) => name.endsWith(".tmp") || name.endsWith(".lock"))).toEqual([]);
}, 10_000);

it("overlapping retarget writers route arriving connections by the target at accept without moving existing streams", async () => {
  const h = harness(await api()), old = await backend("old"), next = await backend("next");
  await h.set({ generation: 1, ...old });
  const port = await h.start(true), held = await open(port);
  expect(await exchange(held, "held")).toBe("old:held");
  const acceptedGenerations: number[] = [1];
  async function arriving() {
    const socket = await open(port), peer = socket.localPort!;
    const response = await exchange(socket, "arrival");
    const snapshot = h.accepted.find((entry) => entry.peer === peer)!.target!;
    expect(snapshot).toEqual({ generation: snapshot.generation, ...(snapshot.generation % 2 === 0 ? next : old) });
    const name = snapshot.port === old.port ? "old" : "next";
    expect(response).toBe(`${name}:arrival`);
    await finish(socket, `${name}:finished`);
  }
  for (const generation of [2, 3, 4]) {
    const before = h.read(), target = { generation, ...(generation % 2 === 0 ? next : old) };
    const winner = h.writer(target, true);
    await expect.poll(winner.ready, { timeout: 2_000 }).toBe(true);
    const loser = h.writer({ generation: generation + 10, ...old });
    await Promise.all([arriving(), arriving()]);
    const refused = await loser.done;
    expect(refused.code).toBe(0);
    expect(refused.stderr).toBe("");
    expect(own(refused.receipt, "ok")).toBe(false);
    expect(h.read()).toEqual(before);
    winner.release();
    // These accepts race the actual rename; each must agree with its own accept-time snapshot.
    await Promise.all([
      winner.done.then((result) => expect(result).toEqual({ code: 0, receipt: { ok: true, generation }, stderr: "" })),
      arriving(), arriving(), arriving()
    ]);
    expect(h.read()).toEqual(target);
    acceptedGenerations.push(generation);
    await arriving();
    await expect(h.set({ ...target, generation: generation - 1 })).rejects.toBeInstanceOf(LocalDeployError);
    expect(h.read()).toEqual(target);
    expect(await exchange(held, `held-${generation}`)).toBe(`old:held-${generation}`);
  }
  expect(acceptedGenerations).toEqual([1, 2, 3, 4]);
  const observed = h.accepted.map((entry) => entry.target!.generation);
  expect(observed).toEqual([...observed].sort((a, b) => a - b));
  expect(new Set(observed)).toEqual(new Set([1, 2, 3, 4]));
  await finish(held, "old:finished");
  await noLeaks();
}, 10_000);

it("a delayed half-close reply is delivered in full before both socket halves close", async () => {
  const h = harness(await api()), payload = Buffer.alloc(192 * 1024 + 17, "delayed reply");
  let request = "";
  const target = await backend("delayed", (socket) => {
    socket.on("data", (chunk) => { request += chunk.toString(); });
    socket.on("end", () => {
      const timer = setTimeout(() => socket.end(payload), 75);
      cleanups.push(() => clearTimeout(timer));
    });
  });
  await h.set({ generation: 1, ...target });
  const socket = await open(await h.start()), data = readAll(socket), done = closed(socket);
  socket.end("request-complete");
  expect(await within(data, Buffer.alloc(0))).toEqual(payload);
  expect(request).toBe("request-complete");
  expect(await within(done, false)).toBe(true);
  await noLeaks();
}, 10_000);

it("an upstream connect failure closes the downstream and leaves the forwarder serving", async () => {
  const h = harness(await api()), unavailable = track(net.createServer());
  const unusedPort = await listen(unavailable);
  await new Promise<void>((resolve) => unavailable.close(() => resolve()));
  await h.set({ generation: 1, host: "127.0.0.1", port: unusedPort });
  const port = await h.start(), failed = await open(port, false);
  failed.resume();
  expect(await within(closed(failed), false)).toBe(true);
  expect(h.connect).toHaveBeenCalledTimes(1);
  await noLeaks();
  const target = await backend("recovered");
  await h.set({ generation: 2, ...target });
  const recovered = await open(port);
  expect(await exchange(recovered, "ok")).toBe("recovered:ok");
  await finish(recovered, "recovered:finished");
  await noLeaks();
}, 10_000);

it("an upstream reset closes the downstream and leaves the forwarder serving", async () => {
  const h = harness(await api());
  const target = await backend("reset", (socket) => socket.once("data", () => socket.resetAndDestroy()));
  await h.set({ generation: 1, ...target });
  const port = await h.start(), failed = await open(port, false);
  failed.resume();
  const done = closed(failed);
  failed.write("trigger reset");
  expect(await within(done, false)).toBe(true);
  expect(h.connect).toHaveBeenCalledTimes(1);
  await noLeaks();
  const healthy = await backend("healthy");
  await h.set({ generation: 2, ...healthy });
  const recovered = await open(port);
  expect(await exchange(recovered, "ok")).toBe("healthy:ok");
  await finish(recovered, "healthy:finished");
  await noLeaks();
}, 10_000);

it("a downstream disconnect during transfer closes its upstream without leaking sockets", async () => {
  const h = harness(await api());
  let upstreamClosed = false;
  const target = await backend("stream", (socket) => {
    socket.resume();
    socket.on("end", () => socket.end());
    const timer = setInterval(() => { if (!socket.writableNeedDrain) socket.write("streaming\n"); }, 10);
    const stop = () => clearInterval(timer);
    cleanups.push(stop);
    socket.once("close", () => { upstreamClosed = true; stop(); });
  });
  await h.set({ generation: 1, ...target });
  const socket = await open(await h.start());
  expect(await exchange(socket, "start")).toBe("streaming");
  // RST is a full disconnect, unlike FIN: a FIN must preserve the delayed reply tested above.
  socket.resetAndDestroy();
  await expect.poll(() => upstreamClosed, { timeout: 1_500 }).toBe(true);
  await noLeaks();
}, 10_000);

it("a paused reader receives more than one MiB in full after forwarding backpressure", async () => {
  const h = harness(await api()), payload = Buffer.alloc(8 * 1024 * 1024 + 37, "backpressure-byte-pattern");
  let producerBackpressured = false;
  const target = await backend("large", (socket) => {
    socket.resume();
    socket.on("end", () => {
      producerBackpressured = !socket.write(payload);
      socket.end();
    });
  });
  await h.set({ generation: 1, ...target });
  const socket = await open(await h.start()), data = readAll(socket), done = closed(socket);
  socket.pause();
  socket.end("send payload");
  await expect.poll(() => producerBackpressured, { timeout: 1_500 }).toBe(true);
  await expect.poll(() => h.upstreams.some((upstream) => upstream.isPaused() && !upstream.readableEnded), { timeout: 1_500 }).toBe(true);
  socket.resume();
  const received = await within(data, Buffer.alloc(0), 3_000);
  expect(received.length).toBe(payload.length);
  expect(received.equals(payload)).toBe(true);
  expect(await within(done, false)).toBe(true);
  await noLeaks();
}, 10_000);
