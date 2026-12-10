// What `omega dev` itself writes and says, end to end at the API: the BUILT CLI as a real OS process on a copy
// of the Studio fixture project, with its real worker and its real SQLite dev store. `router` uses a function
// model (deterministic) from @omega/core/testing. Studio's own files inside the project (a --store there, a
// --token-file there) never reload the worker; the line saying traces go to Future AGI agrees with the worker,
// which is where the project's env (and so the keys) lives, at start and after a save that changes it. Nothing
// reaches a non-loopback host: no run is made with tracing on, and its FI_BASE_URL is loopback anyway.
import { existsSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { cli, fixtureCopy, followDev, killDevs, poll, removeTempDirs, startDev } from "./dev-cli.js";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** A bare mtime change: what a write by SQLite (or a `touch`) looks like to the watcher, without touching the bytes. */
const touch = (file: string) => utimesSync(file, new Date(), new Date());

beforeAll(() => { if (!existsSync(cli)) throw new Error(`This e2e drives the built CLI; build it first: ${cli} is missing`); });
afterEach(() => { killDevs(); });
afterAll(async () => { await removeTempDirs(); });

describe("omega dev's own files and lines (built CLI; router uses a function model (deterministic))", () => {
  it("--store and --token-file inside the project: Studio writing or touching them never reloads; touching an entry's file does", async () => {
    const project = await fixtureCopy("own-files");
    const store = path.join(project, "dev-runs.sqlite");
    const tokenFile = path.join(project, "studio.key");
    const dev = await startDev(project, ["--store", store, "--token-file", tokenFile]);
    const dev$ = followDev(dev);
    expect(dev.stdout()).toContain(`Runs are kept in ${store}`);
    // A run writes the store (WAL mode: its -wal and -shm files change as well).
    expect((await dev.client.run({ entry: "router", input: { question: "Which lane?" } })).status).toBe("succeeded");
    // The run also wrote its receipt to the audit trail beside the store (W6).
    const audit = path.join(project, "dev-runs-audit.sqlite");
    const own = [store, `${store}-wal`, `${store}-shm`, `${store}-journal`, tokenFile, audit, `${audit}-wal`, `${audit}-shm`]
      .filter((file) => existsSync(file));
    expect(own).toEqual(expect.arrayContaining([store, tokenFile, audit]));
    for (const file of own) touch(file);
    // Well past the watcher's 200 ms quiet period and macOS's event latency.
    await wait(2_500);
    expect(dev$.events.map((event) => event.kind)).toEqual([]);
    expect((await dev.client.info()).worker).toMatchObject({ state: "ready", generation: 1 });
    expect(dev.stdout()).not.toContain("Reloading:");
    // The positive control: the same bare mtime change on the project's own code reloads the worker.
    touch(path.join(project, "entries", "router.ts"));
    const reloading = await poll(() => dev$.events.find((event) => event.kind === "studio.worker.reloading"), (event) => event !== undefined,
      "the reload for router.ts");
    expect(reloading).toMatchObject({ files: ["entries/router.ts"] });
    await poll(() => dev.client.info(), (info) => info.worker?.state === "ready" && info.worker.generation === 2, "the next worker");
    // The default start keeps tracing off (the test env sets OMEGA_FI_TRACING=off), and says nothing about it.
    expect((await dev.client.info()).tracing.futureAgi).toBe("off");
    expect(dev.stdout()).not.toContain("Tracing to Future AGI");
    dev$.stop();
  }, 60_000);

  it("the tracing line omega dev prints agrees with info: on when the project's env sets the Future AGI keys (they reach only the worker)",
    async () => {
      const project = await fixtureCopy("tracing");
      const keys = { FI_API_KEY: `studio-e2e-fi-key-${Date.now()}`, FI_SECRET_KEY: `studio-e2e-fi-secret-${Date.now()}` };
      const manifestPath = path.join(project, "omega.studio.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
      expect(manifest.env).toBeUndefined();
      writeFileSync(manifestPath, JSON.stringify({ ...manifest, env: keys }));
      // INTENDED-CHANGE: FI_BASE_URL is a destination name, so it comes from the launch environment, not the project's env.
      // A value the shell sets wins over the manifest's, so this start leaves OMEGA_FI_TRACING unset.
      const dev = await startDev(project, [], { OMEGA_FI_TRACING: undefined, FI_BASE_URL: "http://127.0.0.1:9" });
      expect((await dev.client.info()).tracing.futureAgi).toBe("on");
      expect(dev.stdout().match(/^Tracing to Future AGI is on .*$/gm)).toHaveLength(1);
      for (const value of Object.values(keys)) expect(dev.stdout()).not.toContain(value);
    }, 60_000);

  it("a save that turns tracing on (the keys added to the project's env) says so in the terminal after the reload; a save that " +
    "turns it off says that too", async () => {
    const project = await fixtureCopy("tracing-reload");
    const keys = { FI_API_KEY: `studio-e2e-fi-key-${Date.now()}`, FI_SECRET_KEY: `studio-e2e-fi-secret-${Date.now()}` };
    const manifestPath = path.join(project, "omega.studio.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    // INTENDED-CHANGE: FI_BASE_URL is a destination name, so it comes from the launch environment, not the project's env.
    const dev = await startDev(project, [], { OMEGA_FI_TRACING: undefined, FI_BASE_URL: "http://127.0.0.1:9" });
    const dev$ = followDev(dev);
    expect((await dev.client.info()).tracing.futureAgi).toBe("off");
    expect(dev.stdout()).not.toContain("Tracing to Future AGI");
    const reloaded = async (count: number) => {
      await poll(() => dev$.events.filter((event) => event.kind === "studio.worker.reloaded").length, (n) => n >= count, `reload ${count}`);
      // The line is printed by the same event the stream carries; give stdout a moment to arrive.
      await poll(() => dev.stdout().match(/^Reloaded \(worker pid \d+\).*$/gm)?.length ?? 0, (n) => n >= count, `reload line ${count}`);
    };
    // FI_BASE_URL is loopback and no run is made: nothing is sent anywhere.
    writeFileSync(manifestPath, JSON.stringify({ ...manifest, env: keys }));
    await reloaded(1);
    expect((await dev.client.info()).tracing.futureAgi).toBe("on");
    const on = await poll(() => dev.stdout(), (out) => /^Tracing to Future AGI is on .*$/m.test(out), "the tracing-on line");
    expect(on.match(/^Tracing to Future AGI is on .*$/gm)).toHaveLength(1);
    // After the reload line, never before it.
    expect(on.indexOf("Tracing to Future AGI is on")).toBeGreaterThan(on.search(/^Reloaded \(worker pid/m));
    writeFileSync(manifestPath, JSON.stringify(manifest));
    await reloaded(2);
    expect((await dev.client.info()).tracing.futureAgi).toBe("off");
    const off = await poll(() => dev.stdout(), (out) => /^Tracing to Future AGI is off/m.test(out), "the tracing-off line");
    expect(off.match(/^Tracing to Future AGI is on .*$/gm)).toHaveLength(1);
    for (const value of Object.values(keys)) expect(off).not.toContain(value);
    dev$.stop();
  }, 60_000);
});
