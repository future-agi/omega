/**
 * R8 durability line, P2-N (lens #15890 N1, N3): the directory pins of the store-file helpers.
 * N1: one store root pin per distinct store directory held its directory descriptor for the life of the process, so a process that opened about a
 * thousand stores under `ulimit -n 1024` hit EMFILE. The held root descriptors are bounded; a pin past the bound keeps its (dev, ino) only.
 * N3 (carried): a first-use pin of a directory its owner removed stays refused for the life of the process; the guards below hold that whatever
 * directory later sits at the path (Bo's, renamed there) receives no byte, whether the pinned directory was deleted or moved away.
 * Synthetic fixtures (Ana, Bo); canaries ERASURE_CANARY_<n>; no network.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { appendStoreFileSync } from "./store-file-write.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const hasSh = process.platform === "linux" && spawnSync("sh", ["-c", "ulimit -n 256"]).status === 0;

function freshStoresUrl(dir: string): string {
  const outfile = path.join(dir, "stores-memory.mjs");
  const viteRequire = createRequire(createRequire(import.meta.url).resolve("vite"));
  const { buildSync } = viteRequire("esbuild") as typeof import("esbuild");
  buildSync({ entryPoints: [path.join(process.cwd(), "src", "stores/memory.ts")], outfile, bundle: true, platform: "node", format: "esm", logLevel: "silent", packages: "external" });
  return pathToFileURL(outfile).href;
}

describe("R8 P2-N1: store root pins do not hold one descriptor per store for the life of the process", () => {
  it.skipIf(!hasSh)("1200 distinct stores (put + get each) under ulimit -n 256 open without EMFILE and the open descriptors stay bounded", { timeout: 120_000 }, async () => {
    const top = await realpath(await mkdtemp(path.join(tmpdir(), "omega-r8-n1-")));
    dirs.push(top);
    const bundleDir = await mkdtemp(path.join(tmpdir(), "omega-r8-n1-bundle-"));
    dirs.push(bundleDir);
    const script = `
      import { readdirSync, mkdirSync } from "node:fs";
      import path from "node:path";
      const { FileMemoryStore } = await import(${JSON.stringify(freshStoresUrl(bundleDir))});
      const top = process.argv[1];
      const base = { scope: "workspace", workspaceId: "w", kind: "semantic", tags: [], importance: 0.5, metadata: { omegaRetentionClass: "operational" } };
      const fds = () => readdirSync("/proc/self/fd").length;
      const before = fds();
      let peak = before; let failures = 0; let emfile = 0; let firstError = "";
      for (let index = 0; index < 1200; index += 1) {
        const dir = path.join(top, (index % 2 === 0 ? "ana-" : "bo-") + index);
        mkdirSync(dir);
        try {
          const store = new FileMemoryStore(path.join(dir, "memory.json"), { embedder: null, selector: null, encryption: false, readLog: false });
          const who = index % 2 === 0 ? "Ana" : "Bo";
          const record = await store.put({ ...base, content: who + " keeps note " + index + " ERASURE_CANARY_1", tags: [who] });
          const back = await store.get(record.id);
          if (back === undefined) failures += 1;
        } catch (error) {
          failures += 1;
          if (error && error.code === "EMFILE") emfile += 1;
          if (firstError === "") firstError = String(error && error.code) + " at store " + index;
        }
        peak = Math.max(peak, fds());
      }
      console.log(JSON.stringify({ before, peak, after: fds(), failures, emfile, firstError }));
    `;
    const child = spawn("sh", ["-c", 'ulimit -n 256 && exec "$0" --input-type=module -e "$1" "$2"', process.execPath, script, top], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => { out += String(chunk); });
    child.stderr.on("data", (chunk) => { err += String(chunk); });
    const code = await new Promise<number | null>((resolve) => child.on("exit", (exitCode) => resolve(exitCode)));
    expect(code, err).toBe(0);
    const result = JSON.parse(out.trim().split("\n").pop()!) as { before: number; peak: number; after: number; failures: number; emfile: number; firstError: string };
    expect(result, JSON.stringify(result)).toMatchObject({ failures: 0, emfile: 0 });
    expect(result.peak - result.before, JSON.stringify(result)).toBeLessThanOrEqual(160);
  });
});

describe("R8 P2-N3: a first-use directory pin after its directory is removed", () => {
  it.skipIf(process.platform !== "linux")("a store directory its owner removed is not pinned again: Bo's directory renamed to its path receives no byte", async () => {
    const top = await realpath(await mkdtemp(path.join(tmpdir(), "omega-r8-n3-")));
    dirs.push(top);
    const ana = path.join(top, "ana"), bo = path.join(top, "bo");
    mkdirSync(ana, { mode: 0o700 });
    mkdirSync(bo, { mode: 0o700 });
    writeFileSync(path.join(bo, ".repairs.jsonl"), "Bo repair ERASURE_CANARY_2\n", { mode: 0o600 });
    const log = path.join(ana, ".repairs.jsonl");
    appendStoreFileSync(log, "Ana repair one ERASURE_CANARY_1\n");
    rmSync(ana, { recursive: true, force: true });
    expect(() => appendStoreFileSync(log, "Ana repair two ERASURE_CANARY_1\n")).toThrow();
    renameSync(bo, ana);
    expect(() => appendStoreFileSync(log, "Ana repair three ERASURE_CANARY_1\n")).toThrow();
    expect(readFileSync(log, "utf8")).toBe("Bo repair ERASURE_CANARY_2\n");
  });

  it.skipIf(process.platform !== "linux")("a store directory moved away (not deleted) and replaced by Bo's directory stays refused, and no byte reaches Bo", async () => {
    const top = await realpath(await mkdtemp(path.join(tmpdir(), "omega-r8-n3-swap-")));
    dirs.push(top);
    const ana = path.join(top, "ana");
    const bo = path.join(top, "bo");
    mkdirSync(ana, { mode: 0o700 });
    mkdirSync(bo, { mode: 0o700 });
    writeFileSync(path.join(bo, "bo-notes.txt"), "Bo mends the net ERASURE_CANARY_2\n", { mode: 0o600 });
    const log = path.join(ana, ".repairs.jsonl");
    appendStoreFileSync(log, "Ana repair one ERASURE_CANARY_1\n");
    renameSync(ana, path.join(top, "ana-away"));
    expect(() => appendStoreFileSync(log, "Ana repair two ERASURE_CANARY_1\n")).toThrow(); // the pinned directory is missing at its path but not deleted
    renameSync(bo, ana); // Bo's directory now sits at Ana's path
    expect(() => appendStoreFileSync(log, "Ana repair three ERASURE_CANARY_1\n")).toThrow();
    expect(existsSync(log) ? readFileSync(log, "utf8") : "").toBe("");
    expect(readFileSync(path.join(ana, "bo-notes.txt"), "utf8")).toBe("Bo mends the net ERASURE_CANARY_2\n");
  });
});
