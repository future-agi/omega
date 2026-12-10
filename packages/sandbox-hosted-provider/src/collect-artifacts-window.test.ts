/**
 * PPOLL-SANDBOX-c: `HostedSandboxProvider.collectArtifacts` keeps its bounded walk and sorts the window. A `*` or `?`
 * pattern lists the first `maxFiles` files in the order the machine's file system returns them, sorts that window by
 * byte order (`find <root> -type f | head -n <maxFiles> | LC_ALL=C sort`), and matches the pattern against it. So the
 * order of what it stores is the same on every machine, and which files enter the window in a workspace that holds more
 * than `maxFiles` follows the file system's order. At 5c2818923 it listed up to `maxFiles * 4` files, unsorted, and kept
 * the first `maxFiles` matches in the file system's order.
 *
 * The backend here runs each script with this host's real `sh`, `head`, `sort` and `readlink`, and a stand-in `find`
 * first on PATH that lists a workspace's files in one fixed order no sort gives (a real `find` lists them in this host's
 * file system order, which can be sorted by chance). Any other `find` call goes to the real one. No network, no model.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ArtifactFS, ArtifactRef } from "@omega/core";
import type { HostedBackend } from "./backend.js";
import { createHostedSandboxProvider } from "./provider.js";

/** The order the stand-in file system lists the workspace's files in: not byte order, not reverse byte order. */
const WALK_ORDER = ["a.txt", "D.txt", "B.txt", "c.txt"];

let scratch: string;
let stubDir: string;
const scripts: string[] = [];

beforeAll(() => {
  scratch = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-hosted-window-")));
  stubDir = path.join(scratch, "bin");
  mkdirSync(stubDir);
  const stub = [
    "#!/bin/sh",
    "# The machine's find, for a workspace listing: the files in WALK_ORDER, as a file system might return them.",
    'if [ "$#" -eq 3 ] && [ "$2" = "-type" ] && [ "$3" = "f" ]; then',
    `  for name in ${WALK_ORDER.join(" ")}; do [ -f "$1/$name" ] && printf '%s/%s\\n' "$1" "$name"; done`,
    "  exit 0",
    "fi",
    'exec /usr/bin/find "$@"',
    ""
  ].join("\n");
  writeFileSync(path.join(stubDir, "find"), stub);
  chmodSync(path.join(stubDir, "find"), 0o755);
});
afterAll(() => {
  if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
});

/** A backend that runs every script here with `sh -c`, the stand-in `find` first on PATH, and records each script. */
function shellBackend(): HostedBackend {
  return {
    service: "window",
    networkBlocked: false,
    async create() {
      return "sbx-window";
    },
    async run(_id, request) {
      scripts.push(request.script);
      const env = Object.assign(Object.create(null) as Record<string, string>, { PATH: `${stubDir}:/usr/bin:/bin`, HOME: scratch, LANG: "en_US.UTF-8" }, request.env);
      const done = spawnSync("sh", ["-c", request.script], { env, encoding: "utf8", timeout: 20_000 });
      return { exitCode: done.status ?? 137, output: `${done.stdout ?? ""}${done.stderr ?? ""}` };
    },
    async writeFile(_id, file, bytes) {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, bytes);
    },
    async readFile(_id, file) {
      return new Uint8Array(await readFile(file));
    },
    async remove() {}
  };
}

function memoryArtifactFs(): ArtifactFS {
  let next = 0;
  return {
    async put(_bytes: Uint8Array, meta?: { kind?: string; label?: string; metadata?: unknown }) {
      next += 1;
      return { id: `art-${next}`, kind: meta?.kind ?? "file", label: meta?.label, metadata: meta?.metadata } as unknown as ArtifactRef;
    }
  } as unknown as ArtifactFS;
}

/** The labels `collectArtifacts` stores for `patterns`, in its order, and the listing script it sent. */
async function collect(patterns: readonly string[], options: { maxFiles?: number } = {}): Promise<{ labels: unknown[]; listings: string[] }> {
  const provider = createHostedSandboxProvider({ backend: shellBackend(), baseDir: scratch });
  const workspace = await provider.createWorkspace({ files: Object.fromEntries(WALK_ORDER.map((name) => [name, name])) });
  try {
    scripts.length = 0;
    const refs = await provider.collectArtifacts(workspace, patterns, memoryArtifactFs(), options);
    return { labels: refs.map((ref) => (ref as { label?: unknown }).label), listings: scripts.filter((script) => script.startsWith("find ")) };
  } finally {
    await provider.destroyWorkspace(workspace);
    await provider.close();
  }
}

describe("PPOLL-SANDBOX-c HostedSandboxProvider.collectArtifacts: the first maxFiles of the walk, sorted by byte order", () => {
  it("maxFiles 2: the window is the first two files the walk lists (a.txt, D.txt), stored in byte order", async () => {
    const { labels, listings } = await collect(["*.txt"], { maxFiles: 2 });
    // At 5c2818923: ["a.txt", "D.txt"], the walk's order (it listed all four and kept the first two matches).
    // Sorting the whole walk before the cut would give ["B.txt", "D.txt"] and walk everything.
    expect(labels).toEqual(["D.txt", "a.txt"]);
    expect(listings).toHaveLength(1);
    expect(listings[0]).toMatch(/^find '[^']+' -type f \| head -n 2 \| LC_ALL=C sort$/u);
  });

  it("a workspace inside the window: every match, in byte order whatever order the walk listed them in", async () => {
    const { labels, listings } = await collect(["*.txt"]);
    // At 5c2818923: ["a.txt", "D.txt", "B.txt", "c.txt"], the walk's order.
    expect(labels).toEqual(["B.txt", "D.txt", "a.txt", "c.txt"]);
    expect(listings[0]).toMatch(/ \| head -n 1000 \| LC_ALL=C sort$/u);
  });

  it("control (unchanged): a literal path is not bounded by the walk, and patterns keep their order", async () => {
    expect((await collect(["c.txt"], { maxFiles: 1 })).labels).toEqual(["c.txt"]);
    expect((await collect(["c.txt", "a.txt"])).labels).toEqual(["c.txt", "a.txt"]);
    expect((await collect(["c.txt"])).listings).toEqual([]); // no walk without a wildcard
  });
});
