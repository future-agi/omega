// The run count read opens a deployment's token file only inside the project's own .omega/deploy/local/<name> directory.
// readLocalTokenFile refuses a symlinked token FILE (lstat, O_NOFOLLOW, an inode match); these cases put the symlink one level
// up, on a DIRECTORY of the path (<name>, local/ or deploy/), pointing at a folder outside that holds a "token". Each such read
// answers no count, sends no request (the stand-in fetch records none) and does not reach the token file reader at all.
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const reads = vi.hoisted(() => ({ names: [] as string[] }));
vi.mock("./local-record.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("./local-record.js")>();
  return { ...real, readLocalTokenFile: (root: string, name: string) => { reads.names.push(name); return real.readLocalTokenFile(root, name); } };
});

const { readRuntimeRunCount } = await import("./local-runtime-runs.js");
const { recordDirectory, tokenFileOf } = await import("./local-record.js");

const SCRATCH = fileURLToPath(new URL("../../.omega", import.meta.url));
const INSIDE = "synthetic-run-count-inside-token-000000000000";
const OUTSIDE = "synthetic-run-count-outside-token-00000000000";
const PORT = 41_999;
let dir: string, root: string, outside: string;

/** A stand-in fetch that records every request and answers a run list page with total 4. */
function recorder() {
  const seen: Array<{ url: string; authorization: string | null }> = [];
  const fetcher = async (url: string, init: RequestInit) => {
    seen.push({ url, authorization: new Headers(init.headers).get("authorization") });
    return new Response(JSON.stringify({ runs: [], total: 4, nextOffset: null }), { status: 200 });
  };
  return { seen, fetcher };
}

beforeEach(async () => {
  await mkdir(SCRATCH, { recursive: true });
  dir = await mkdtemp(path.join(SCRATCH, "local-runtime-runs-containment-"));
  root = path.join(dir, "project");
  outside = path.join(dir, "outside");
  mkdirSync(path.join(outside, "evil"), { recursive: true });
  writeFileSync(path.join(outside, "token"), `${OUTSIDE}\n`, { mode: 0o600 });
  writeFileSync(path.join(outside, "evil", "token"), `${OUTSIDE}\n`, { mode: 0o600 });
  reads.names.length = 0;
});

afterEach(async () => { if (dir !== undefined) await rm(dir, { recursive: true, force: true }); });

describe("the run count read keeps the token file inside the project's .omega/deploy/local/<name>", () => {
  it("reads a token file in a real <name> directory and sends it as the bearer (the control case)", async () => {
    mkdirSync(recordDirectory(root, "walk"), { recursive: true });
    writeFileSync(tokenFileOf(root, "walk"), `${INSIDE}\n`, { mode: 0o600 });
    const { seen, fetcher } = recorder();
    expect(await readRuntimeRunCount(root, "walk", PORT, fetcher)).toBe(4);
    expect(seen).toEqual([{ url: `http://127.0.0.1:${PORT}/studio/v1/runs?limit=1`, authorization: `Bearer ${INSIDE}` }]);
  });

  it("reads through a project root that is itself a symlink, since its real path holds the token directory", async () => {
    mkdirSync(recordDirectory(root, "walk"), { recursive: true });
    writeFileSync(tokenFileOf(root, "walk"), `${INSIDE}\n`, { mode: 0o600 });
    const linked = path.join(dir, "project-link");
    symlinkSync(root, linked, "dir");
    const { seen, fetcher } = recorder();
    expect(await readRuntimeRunCount(linked, "walk", PORT, fetcher)).toBe(4);
    expect(seen).toHaveLength(1);
  });

  it("reads no count and sends nothing when the <name> directory is a symlink to a folder outside holding a token", async () => {
    mkdirSync(path.dirname(recordDirectory(root, "evil")), { recursive: true });
    symlinkSync(outside, recordDirectory(root, "evil"), "dir");
    const { seen, fetcher } = recorder();
    expect(await readRuntimeRunCount(root, "evil", PORT, fetcher)).toBeUndefined();
    expect(seen).toEqual([]);
    expect(reads.names).toEqual([]);
  });

  it("reads no count and sends nothing when <name> links to another deployment's directory inside local/", async () => {
    mkdirSync(recordDirectory(root, "walk"), { recursive: true });
    writeFileSync(tokenFileOf(root, "walk"), `${INSIDE}\n`, { mode: 0o600 });
    symlinkSync(recordDirectory(root, "walk"), recordDirectory(root, "alias"), "dir");
    const { seen, fetcher } = recorder();
    expect(await readRuntimeRunCount(root, "alias", PORT, fetcher)).toBeUndefined();
    expect(seen).toEqual([]);
    expect(reads.names).toEqual([]);
  });

  it("reads no count and sends nothing when local/ is a symlink to a folder outside", async () => {
    mkdirSync(path.join(root, ".omega", "deploy"), { recursive: true });
    symlinkSync(outside, path.join(root, ".omega", "deploy", "local"), "dir");
    const { seen, fetcher } = recorder();
    expect(await readRuntimeRunCount(root, "evil", PORT, fetcher)).toBeUndefined();
    expect(seen).toEqual([]);
    expect(reads.names).toEqual([]);
  });

  it("reads no count and sends nothing when deploy/ is a symlink to a folder outside", async () => {
    mkdirSync(path.join(outside, "local", "evil"), { recursive: true });
    writeFileSync(path.join(outside, "local", "evil", "token"), `${OUTSIDE}\n`, { mode: 0o600 });
    mkdirSync(path.join(root, ".omega"), { recursive: true });
    symlinkSync(outside, path.join(root, ".omega", "deploy"), "dir");
    const { seen, fetcher } = recorder();
    expect(await readRuntimeRunCount(root, "evil", PORT, fetcher)).toBeUndefined();
    expect(seen).toEqual([]);
    expect(reads.names).toEqual([]);
  });

  it("reads no count and sends nothing for a name outside the deployment name pattern", async () => {
    mkdirSync(path.join(root, ".omega", "deploy"), { recursive: true });
    writeFileSync(path.join(root, ".omega", "deploy", "token"), `${OUTSIDE}\n`, { mode: 0o600 });
    const { seen, fetcher } = recorder();
    for (const name of ["..", "../local", "Evil", ""]) expect(await readRuntimeRunCount(root, name, PORT, fetcher), name).toBeUndefined();
    expect(seen).toEqual([]);
    expect(reads.names).toEqual([]);
  });
});
