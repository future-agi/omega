/**
 * R6 durability line, F-D (P2, regression): a real SIGKILL during the read-log rewrite leaves `<document>.reads.jsonl.<16 hex>` holding the read ids
 * (and the search's query hash, caller and org) of the record erased next. The erase in another process does not say verified while those bytes are in
 * the store directory: it sweeps the temp no live writer holds, or reports `verified: false` with `store_temp_present`.
 * Synthetic fixtures (Ana, Bo); canaries ERASURE_CANARY_<n>; no network.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { FileMemoryStore } from "./stores/memory.js";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true }))); });

const ANA = "Ana waters the ferns";
const BO = "Bo mends the net";
const QUERY = "ERASURE_CANARY_95 ferns";
const base = { scope: "workspace" as const, workspaceId: "w", kind: "semantic" as const, tags: [] as string[], importance: 0.5, metadata: { omegaRetentionClass: "operational" } };
const OPTIONS = { embedder: null, selector: null, encryption: false, readLog: { maxEntries: 2 } } as const;

/** The query hash a search entry keeps: sha256 of the trimmed, lower-cased text with runs of whitespace as one space. */
const queryHash = createHash("sha256").update(QUERY.trim().toLowerCase().replace(/\s+/g, " ")).digest("hex");

function freshStoresUrl(dir: string): string {
  const outfile = path.join(dir, "stores-memory.mjs");
  const viteRequire = createRequire(createRequire(import.meta.url).resolve("vite"));
  const { buildSync } = viteRequire("esbuild") as typeof import("esbuild");
  buildSync({ entryPoints: [path.join(process.cwd(), "src", "stores/memory.ts")], outfile, bundle: true, platform: "node", format: "esm", logLevel: "silent", packages: "external" });
  return pathToFileURL(outfile).href;
}

/** The names of the files in `dir` whose bytes hold `canary`. */
function filesHolding(dir: string, canary: string): string[] {
  return readdirSync(dir).filter((name) => lstatSync(path.join(dir, name)).isFile() && readFileSync(path.join(dir, name)).includes(canary)).sort();
}

describe("R6 F-D: a real SIGKILL during the read-log rewrite", () => {
  it("the erase of the read id in the parent is not verified while the killed rewrite's temp holds it", { timeout: 120_000 }, async () => {
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), "omega-r6-fd-sigkill-")));
    dirs.push(dir);
    const bundleDir = await mkdtemp(path.join(tmpdir(), "omega-r6-fd-sigkill-bundle-"));
    dirs.push(bundleDir);
    const file = path.join(dir, "memory.json");
    const seed = new FileMemoryStore(file, { embedder: null, selector: null, encryption: false, readLog: false } as never);
    const ana = await seed.put({ ...base, content: ANA });
    const bo = await seed.put({ ...base, content: BO });
    // The child reads Bo three times, then searches the canary query (which returns Ana): the fourth entry passes the cap of 2 plus a tenth, so the
    // append rewrites the log to its newest two entries through a random temp. The child kills itself with SIGKILL when that temp is about to be renamed.
    const script = `
      import fsp from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";
      const { FileMemoryStore } = await import(${JSON.stringify(freshStoresUrl(bundleDir))});
      const store = new FileMemoryStore(process.argv[1], ${JSON.stringify(OPTIONS)});
      const rename = fsp.rename;
      fsp.rename = async (from, to, ...rest) => { if (String(to).endsWith(".reads.jsonl")) process.kill(process.pid, "SIGKILL"); return rename(from, to, ...rest); };
      syncBuiltinESMExports();
      for (let read = 0; read < 3; read += 1) await store.get(${JSON.stringify(bo.id)});
      await store.search({ text: ${JSON.stringify(QUERY)}, scopes: ["workspace"], workspaceId: "w", limit: 5 });
      await store.readAccessLog({ allTenants: true });
      console.log("not killed");
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script, file], { stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    child.stderr.on("data", (chunk) => { err += String(chunk); });
    child.stdout.on("data", (chunk) => { err += String(chunk); });
    const signal = await new Promise<NodeJS.Signals | null>((resolve) => child.on("exit", (_code, killed) => resolve(killed)));
    expect(signal, err).toBe("SIGKILL");
    const temps = readdirSync(dir).filter((name) => /^memory\.json\.reads\.jsonl\.[0-9a-f]{16}$/.test(name));
    expect(temps, "the state under test: the killed rewrite left its temp").toHaveLength(1);
    expect(filesHolding(dir, queryHash), "the state under test: the temp holds the search's query hash").toContain(temps[0]);
    expect(filesHolding(dir, ana.id), "the state under test: the temp holds Ana's id").toContain(temps[0]);

    const receipt = await verifiablyDeleteMemory(new FileMemoryStore(file, OPTIONS as never), ana.id);
    if (receipt.verified) {
      expect(readdirSync(dir).filter((name) => name.includes(".reads.jsonl.")), "a verified receipt: the killed rewrite's temp is gone").toEqual([]);
      expect(filesHolding(dir, queryHash), "a verified receipt: no file in the store directory holds the erased search's query hash").toEqual([]);
      expect(filesHolding(dir, ana.id).filter((name) => name !== "memory.json"), "a verified receipt: no file beside the document holds Ana's id").toEqual([]);
    } else {
      expect({ physicalResidual: receipt.physicalResidual, reason: receipt.physicalResidualReason }).toEqual({ physicalResidual: true, reason: "store_temp_present" });
    }
  });
});
