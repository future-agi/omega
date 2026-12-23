import { fork, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ModuleKind, ScriptTarget, transpileModule } from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFsGatewayDedupeStore } from "./fs-stores.js";

let home: string;
let fixture: string;
const children: ChildProcess[] = [];

// Two independent Node processes claim one message id on the current source (not dist, which may be stale).
// Process A pauses right after reading the ledger, so without the lock both would see it empty and both claim.
const claimer = `
import fs from "node:fs";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
const [home, pause] = process.argv.slice(2);
const ledger = path.join(home, "gateway-dedupe.json");
const releaseFile = path.join(home, "release-a");
const read = fs.readFileSync;
const open = fs.openSync;
const sleeper = new Int32Array(new SharedArrayBuffer(4));
let paused = false;
let contended = false;
fs.readFileSync = function (file, ...args) {
  const value = read.call(this, file, ...args);
  if (file === ledger && pause === "pause" && !paused) {
    paused = true;
    process.send("loaded");
    const deadline = performance.now() + 10000;
    while (!fs.existsSync(releaseFile)) {
      if (performance.now() >= deadline) throw new Error("Parent did not release claimer A");
      Atomics.wait(sleeper, 0, 0, 5);
    }
  }
  return value;
};
fs.openSync = function (file, ...args) {
  try {
    return open.call(this, file, ...args);
  } catch (error) {
    if (file === ledger + ".lock" && error.code === "EEXIST" && !contended) {
      contended = true;
      process.send("contended");
    }
    throw error;
  }
};
syncBuiltinESMExports();
const { createFsGatewayDedupeStore } = await import("./fs-stores.js");
const claimed = createFsGatewayDedupeStore({ OMEGA_HOME: home }).claim("telegram:42:10");
process.send({ claimed }, () => process.disconnect());
`;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "omega-dedupe-race-"));
  fixture = path.join(home, "runtime");
  mkdirSync(fixture);
  writeFileSync(path.join(fixture, "package.json"), '{"type":"module"}');
  for (const name of ["fs-stores", "identity-store", "pairing"]) {
    const source = readFileSync(new URL(`./${name}.ts`, import.meta.url), "utf8");
    writeFileSync(
      path.join(fixture, `${name}.js`),
      transpileModule(source, {
        compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2022 },
      }).outputText,
    );
  }
  writeFileSync(path.join(fixture, "claimer.mjs"), claimer);
});

afterEach(async () => {
  await Promise.all(
    children.splice(0).map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      child.kill("SIGKILL");
      await exited;
    }),
  );
  rmSync(home, { recursive: true, force: true });
});

const isClaim = (message: unknown): message is { claimed: boolean } =>
  typeof message === "object" && message !== null && "claimed" in message;

function start(pause: boolean) {
  const child = fork(path.join(fixture, "claimer.mjs"), [home, pause ? "pause" : "run"], {
    execArgv: [],
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  children.push(child);
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const received: unknown[] = [];
  child.on("message", (message) => received.push(message));
  return async (match: (message: unknown) => boolean): Promise<unknown> => {
    while (!received.some(match)) {
      if (child.exitCode !== null) throw new Error(`Child exited early: ${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return received.find(match);
  };
}

describe("filesystem dedupe claims across processes", () => {
  it("admits a message id to exactly one of two overlapping gateway processes", async () => {
    writeFileSync(path.join(home, "gateway-dedupe.json"), '{"version":1,"rows":[]}');
    const a = start(true);
    await a((message) => message === "loaded");
    const b = start(false);
    // With the lock, B waits on A's claim; without it, B claims on the empty ledger A already read.
    await b((message) => message === "contended" || isClaim(message));
    writeFileSync(path.join(home, "release-a"), "release");
    const claims = (await Promise.all([a(isClaim), b(isClaim)])) as Array<{ claimed: boolean }>;

    expect(claims.filter((claim) => claim.claimed)).toHaveLength(1);
    expect(existsSync(path.join(home, "gateway-dedupe.json.lock"))).toBe(false);
  }, 15000);
});

it("waits for an abandoned lock once, however many messages a stop releases", () => {
  const store = createFsGatewayDedupeStore({ OMEGA_HOME: home });
  const messages = ["telegram:42:10", "telegram:42:20", "telegram:42:30"];
  for (const id of messages) expect(store.claim(id)).toBe(true);
  const lock = path.join(home, "gateway-dedupe.json.lock");
  writeFileSync(lock, "abandoned");
  const at = performance.now();
  for (const id of messages) expect(() => store.release?.(id)).toThrow(/gateway dedupe store lock/);
  expect(performance.now() - at).toBeGreaterThanOrEqual(1_000);
  expect(performance.now() - at).toBeLessThan(1_900);
  rmSync(lock);
  store.release?.(messages[0]!);
  expect(messages.map((id) => store.claim(id))).toEqual([true, false, false]);
});

describe("a message whose process ended while answering it", () => {
  const id = "telegram:42:10";
  type Row = {
    key: string;
    claimedAt: number;
    owner?: Record<string, unknown>;
    starts?: number;
    gaveUp?: true;
  };
  const ledger = () => path.join(home, "gateway-dedupe.json");
  const rows = () => (JSON.parse(readFileSync(ledger(), "utf8")) as { rows: Row[] }).rows;
  /** Begins the message here, then rewrites whose it is, as another process would have written it. */
  const begunBy = (owner: Record<string, unknown>, ageMs = 0) => {
    rmSync(ledger(), { force: true });
    const store = createFsGatewayDedupeStore({ OMEGA_HOME: home });
    expect(store.begin!(id)).toBe("started");
    const own = rows()[0]!;
    store.release!(id);
    const row = {
      ...own,
      claimedAt: Date.now() - ageMs,
      owner: { ...own.owner, id: "x", ...owner },
    };
    writeFileSync(ledger(), JSON.stringify({ version: 1, rows: [row] }));
    return createFsGatewayDedupeStore({ OMEGA_HOME: home });
  };

  it("is begun again at once, and by one process only", () => {
    const { pid } = spawnSync(process.execPath, ["-e", ""]);
    expect(begunBy({ pid }).begin!(id)).toBe("started");
    expect(createFsGatewayDedupeStore({ OMEGA_HOME: home }).begin!(id)).toBe("running");
    expect(rows()).toHaveLength(1);
  });

  it("is not begun again while its process answers it, however long that takes", async () => {
    const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1e6)"], {
      stdio: "ignore",
    });
    children.push(other);
    const start =
      process.platform === "linux"
        ? readFileSync(`/proc/${other.pid}/stat`, "utf8").split(") ")[1]!.split(" ")[19]
        : undefined;
    expect(begunBy({ pid: other.pid, start }).begin!(id)).toBe("running");
    if (process.platform === "linux") {
      expect(begunBy({ pid: other.pid, start }, 3_600_000).begin!(id)).toBe("running");
      expect(begunBy({ pid: other.pid, start: "1" }).begin!(id)).toBe("started"); // the pid is another program's now
    }
  });

  it("is begun again after 30 seconds of silence when its process cannot be looked up", () => {
    expect(begunBy({ place: "another container" }, 20_000).begin!(id)).toBe("running");
    expect(begunBy({ place: "another container" }, 31_000).begin!(id)).toBe("started");
  });

  it("is given up when that happened three times, and never begun again", () => {
    const { pid } = spawnSync(process.execPath, ["-e", ""]);
    const start = () => createFsGatewayDedupeStore({ OMEGA_HOME: home });
    /** Begins the message in a process that then ends. */
    const beginAndEnd = () => {
      const state = start().begin!(id);
      const ended = rows().map((row) => ({ ...row, owner: { ...row.owner, id: "x", pid } }));
      writeFileSync(ledger(), JSON.stringify({ version: 1, rows: ended }));
      return state;
    };
    expect([1, 2].map(beginAndEnd)).toEqual(["started", "started"]);
    const stopped = start();
    expect(stopped.begin!(id)).toBe("started");
    stopped.release!(id); // a clean stop: the count starts again
    expect([1, 2, 3].map(beginAndEnd)).toEqual(["started", "started", "started"]);
    expect([4, 5].map(beginAndEnd)).toEqual(["given-up", "given-up"]);

    const cut = start();
    expect(cut.begin!(id)).toBe("given-up");
    expect(start().begin!(id)).toBe("running"); // one process says so
    cut.release!(id); // its notice was not sent
    writeFileSync(
      ledger(),
      readFileSync(ledger(), "utf8")
        .replace(/"pid": \d+/, `"pid": ${pid}`)
        .replace(/"id": "[^"]+"/, '"id": "x"'),
    );
    const last = start();
    expect(last.begin!(id)).toBe("given-up");
    last.finish!(id);
    expect(rows()).toEqual([{ key: id, claimedAt: expect.any(Number), gaveUp: true }]);
    expect(start().begin!(id)).toBe("answered");

    const refused = start();
    expect(refused.begin!("telegram:42:20")).toBe("started");
    refused.finish!("telegram:42:20", true); // its reply could not be delivered
    expect(rows()[1]).toEqual({
      key: "telegram:42:20",
      claimedAt: expect.any(Number),
      gaveUp: true,
    });
    expect(start().begin!("telegram:42:20")).toBe("answered");
  });

  it("is answered for good once finished, and stays its process's own until then", () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    try {
      const store = createFsGatewayDedupeStore({ OMEGA_HOME: home });
      expect(store.begin!(id)).toBe("started");
      const at = rows()[0]!.claimedAt;
      vi.advanceTimersByTime(60_000);
      expect(rows()[0]!.claimedAt - at).toBe(60_000); // not silent, so nobody else takes it
      expect([store.begin!(id), store.claim(id)]).toEqual(["running", false]);
      store.finish!(id);
      expect(rows()).toEqual([{ key: id, claimedAt: expect.any(Number) }]);
      expect([store.begin!(id), store.claim(id)]).toEqual(["answered", false]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
