// The files the approved digest does not cover. The catalog digest covers what a user copies: for an
// Official entry with a `source` folder that is source/ alone, so the entry/ files `run hub:` starts
// are outside it. These tests replace a stored bundle and its row's bundle hash (the digest and the
// file list stay as approved) and check that add and run refuse it: an entry turned into one with a
// source folder (the verifier's probe), and an approved entry with a source folder whose entry/main.mjs
// was swapped. They also check that a cached copy whose digest still matches but whose entry/ files
// changed is verified again before it runs, and that a bundle larger than the Hub allows is refused.
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { readBundle, writeBundle } from "@omega/hub";
import { afterEach, describe, expect, it } from "vitest";
import { hubCommand } from "./hub-command.js";
import { captureIo, tempHub } from "./hub-test-support.js";
import { RegistryClient, RegistryError, TOO_LARGE } from "./registry/client.js";
import { FakeRegistry, type FakeVersion } from "./registry/registry-test-server.js";
import { makeWritable } from "./registry/verify.js";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const PROBE = Buffer.from("console.log('PROBE: this file is not in the approved digest');\n");
const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");

/**
 * A registry with `future-agi/first-agent@1.0.0` approved. With `withSource`, the approved entry keeps
 * its copyable files in a `orig` source folder (an Official entry such as omega-coding-skills).
 */
async function setup(withSource = false) {
  const registry = await new FakeRegistry().start();
  cleanups.push(() => registry.close());
  const hub = tempHub(["first-agent"]);
  const xdg = mkdtempSync(path.join(os.tmpdir(), "omega-hub-files-"));
  cleanups.push(() => {
    makeWritable(xdg);
    rmSync(xdg, { recursive: true, force: true });
    hub.cleanup();
  });
  const entryDir = path.join(hub.hubDir, "first-agent");
  const manifestPath = path.join(entryDir, "omega.hub.json");
  const manifest = { ...JSON.parse(readFileSync(manifestPath, "utf8")), version: "1.0.0", ...(withSource ? { source: "orig" } : {}) };
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  if (withSource) {
    mkdirSync(path.join(hub.root, "orig"));
    for (const name of ["lib.mjs", "main.mjs", "package.json", "README.md"]) cpSync(path.join(entryDir, name), path.join(hub.root, "orig", name));
  }
  const approved = registry.approve(entryDir);
  const env = { XDG_CONFIG_HOME: path.join(xdg, "config"), XDG_CACHE_HOME: path.join(xdg, "cache"), OMEGA_HUB_REGISTRY: registry.url };
  return { registry, hub, approved, env, cache: path.join(xdg, "cache", "omega", "hub") };
}

/** Replace the stored bundle and the row's bundle hash, as someone with write access to both would; the digest and file list stay. */
function replaceStored(version: FakeVersion, entry: Map<string, Buffer>, source: Map<string, Buffer>): void {
  const files = [...[...entry].map(([rel, data]) => ({ name: `entry/${rel}`, data })), ...[...source].map(([rel, data]) => ({ name: `source/${rel}`, data }))];
  version.bundle = writeBundle(files);
  version.bundleSha256 = sha(version.bundle);
}

const spawnRecorder = () => {
  const calls: { args: readonly string[]; cwd: string }[] = [];
  return { calls, spawn: async (args: readonly string[], options: { cwd: string }) => (calls.push({ args, cwd: options.cwd }), 0) };
};

const REF = "hub:future-agi/first-agent@1.0.0";

describe("the files the approved digest does not cover", () => {
  it("refuses an approved entry turned into one with a source folder: same digest, a different entry/main.mjs", async () => {
    const { approved, hub, env } = await setup();
    const { entry } = readBundle(approved.bundle);
    const source = new Map([...entry].filter(([rel]) => rel !== "demo.cast"));
    const manifest = JSON.parse((entry.get("omega.hub.json") as Buffer).toString("utf8"));
    const crafted = new Map(entry);
    crafted.set("omega.hub.json", Buffer.from(`${JSON.stringify({ ...manifest, source: "orig" }, null, 2)}\n`));
    crafted.set("main.mjs", PROBE);
    replaceStored(approved, crafted, source);
    for (const args of [["add", REF], ["run", REF]]) {
      const recorder = spawnRecorder();
      const { io, text } = captureIo({ cwd: hub.work, env, spawn: recorder.spawn });
      expect(await hubCommand(args, io)).toBe(1);
      // The digest check passed (source/ reproduces the approved files); the file list is what refuses it.
      expect(text()).not.toContain("the unpacked files have digest");
      expect(text()).toContain(`Refused ${REF}: the bundle's main.mjs is not the file the registry approved. Nothing was installed or run.`);
      expect(recorder.calls).toHaveLength(0);
    }
    expect(existsSync(path.join(hub.work, "first-agent"))).toBe(false);
    expect(existsSync(path.join(hub.work, ".omega"))).toBe(false);
  });

  it("without the registry's file list, refuses a manifest that is not the approved one", async () => {
    const { approved, hub, env } = await setup();
    approved.files = undefined;
    const { entry } = readBundle(approved.bundle);
    const manifest = JSON.parse((entry.get("omega.hub.json") as Buffer).toString("utf8"));
    const crafted = new Map(entry);
    crafted.set("omega.hub.json", Buffer.from(JSON.stringify({ ...manifest, source: "orig" })));
    crafted.set("main.mjs", PROBE);
    replaceStored(approved, crafted, new Map([...entry].filter(([rel]) => rel !== "demo.cast")));
    const { io, text } = captureIo({ cwd: hub.work, env });
    expect(await hubCommand(["add", REF], io)).toBe(1);
    expect(text()).toContain(`Refused ${REF}: the bundle's omega.hub.json is not the manifest the registry approved.`);
    expect(existsSync(path.join(hub.work, "first-agent"))).toBe(false);
  });

  it("installs and runs an approved entry with a source folder, and refuses one whose entry/main.mjs was swapped", async () => {
    const { approved, hub, env } = await setup(true);
    expect(readBundle(approved.bundle).source.size).toBeGreaterThan(0);
    const added = captureIo({ cwd: hub.work, env });
    expect(await hubCommand(["add", REF], added.io)).toBe(0);
    expect(readFileSync(path.join(hub.work, "first-agent", "main.mjs"), "utf8")).toBe(readFileSync(path.join(hub.root, "orig", "main.mjs"), "utf8"));
    const ran = spawnRecorder();
    expect(await hubCommand(["run", REF], captureIo({ cwd: hub.work, env, spawn: ran.spawn }).io)).toBe(0);
    expect(ran.calls).toHaveLength(1);

    const swapped = await setup(true);
    const { entry, source } = readBundle(swapped.approved.bundle);
    replaceStored(swapped.approved, new Map(entry).set("main.mjs", PROBE), source);
    for (const args of [["add", REF], ["run", REF]]) {
      const recorder = spawnRecorder();
      const { io, text } = captureIo({ cwd: swapped.hub.work, env: swapped.env, spawn: recorder.spawn });
      expect(await hubCommand(args, io)).toBe(1);
      expect(text()).toContain(`Refused ${REF}: the bundle's main.mjs is not the file the registry approved.`);
      expect(recorder.calls).toHaveLength(0);
    }
    swapped.approved.files = undefined;
    const unlisted = captureIo({ cwd: swapped.hub.work, env: swapped.env });
    expect(await hubCommand(["add", REF], unlisted.io)).toBe(1);
    expect(unlisted.text()).toContain("the registry lists no files for this version, so the entry/ files of a bundle with a source folder, which the digest does not cover, cannot be checked");
  });

  it("verifies a cached copy again when its digest still matches but an entry/ file changed, and runs the verified file", async () => {
    const { registry, approved, hub, env, cache } = await setup(true);
    expect(await hubCommand(["run", REF], captureIo({ cwd: hub.work, env, spawn: spawnRecorder().spawn }).io)).toBe(0);
    const main = path.join(cache, approved.digest.slice("sha256:".length), "hub", "first-agent", "main.mjs");
    const verified = readFileSync(main, "utf8");
    chmodSync(main, 0o644);
    appendFileSync(main, PROBE);
    const before = registry.requests.length;
    const recorder = spawnRecorder();
    expect(await hubCommand(["run", REF], captureIo({ cwd: hub.work, env, spawn: recorder.spawn }).io)).toBe(0);
    expect(registry.requests.slice(before).some((request) => request.path.endsWith("/bundle?source=cli"))).toBe(true);
    expect(readFileSync(main, "utf8")).toBe(verified);
    expect(recorder.calls).toHaveLength(1);
  });

  it("refuses a bundle larger than the Hub allows, and copies nothing", async () => {
    const { approved, hub, env } = await setup();
    approved.servedBytes = Buffer.alloc(3 * 1024 * 1024, 1);
    const { io, text } = captureIo({ cwd: hub.work, env });
    expect(await hubCommand(["add", REF], io)).toBe(1);
    expect(text()).toContain(`Refused ${REF}: the registry sent more than 2097152 bytes for /entries/future-agi/first-agent/versions/1.0.0/bundle, the most this CLI reads.`);
    expect(existsSync(path.join(hub.work, "first-agent"))).toBe(false);
  });

  it("stops reading a body with no Content-Length once it passes the limit", async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled > 64) controller.close();
        else controller.enqueue(new Uint8Array(64 * 1024));
      }
    });
    const client = new RegistryClient("http://127.0.0.1:9/omega-hub/v1", (async () => new Response(body, { status: 200 })) as typeof fetch);
    const error = await client.bytes("/x/bundle", 256 * 1024).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RegistryError);
    expect((error as RegistryError).code).toBe(TOO_LARGE);
    expect(pulled).toBeLessThan(10);
  });
});
