import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { ArtifactFS } from "../../../../harness-os-artifact-fs.js";
import type { TaskStepResult } from "../../types.js";
import { pngBytes, xlsxBytes } from "./files.fixture.js";
import { harvestFixture, removeScratchDirs, scratchDir, sharedStore } from "./harvest-context.fixture.js";
import { createWorkspaceArtifactHarvest } from "./harvest.js";
import { WORKSPACE_ARTIFACT_MANIFEST_RELATIVE } from "./manifest.js";
import { resolveWorkspaceArtifactHarvestOptions, type WorkspaceArtifactHarvestOptions } from "./options.js";
import { WORKSPACE_ARTIFACT_REFUSALS_PROTOCOL, WORKSPACE_ARTIFACT_STEP, WORKSPACE_HARVEST_SOURCE } from "./steps.js";
import { XLSX } from "./zip-package.js";

/** Real processes run here (the script, and a verifier per artifact); a loaded host needs more than 5 s. */
const REAL_PROCESS_TIMEOUT_MS = 60_000;

afterEach(removeScratchDirs);

const sha = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

async function put(root: string, relative: string, content: string | Uint8Array): Promise<void> {
  await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
  await writeFile(path.join(root, relative), content);
}

async function harvestOnce(input: {
  rootDir: string;
  store: ArtifactFS;
  hostStateDir?: string;
  taskId?: string;
  workspaceId?: string;
  options?: WorkspaceArtifactHarvestOptions;
  recorded?: readonly TaskStepResult[];
  act: () => Promise<void>;
}) {
  const fixture = harvestFixture({
    rootDir: input.rootDir,
    artifacts: input.store,
    ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
    ...(input.workspaceId !== undefined ? { workspaceId: input.workspaceId } : {})
  });
  const harvest = createWorkspaceArtifactHarvest(
    fixture.ctx,
    resolveWorkspaceArtifactHarvestOptions(input.options),
    input.hostStateDir ?? input.rootDir
  )!;
  await harvest.begin();
  await input.act();
  const result = await harvest.harvestTurn({ nextIndex: 5, recorded: input.recorded ?? [] });
  return { ...fixture, result, harvest };
}

const kept = (steps: readonly TaskStepResult[]) => steps.filter((step) => step.artifactRefs.length > 0);
const refusalsOf = (steps: readonly TaskStepResult[]) => steps.filter((step) => step.artifactRefs.length === 0);

describe("workspace harvest: files a turn creates become verified run artifacts", { timeout: REAL_PROCESS_TIMEOUT_MS }, () => {
  it("records a script's chart.png and report.xlsx with sniffed types, exact hashes and passed receipts", async () => {
    const root = await scratchDir("omega-harvest-ws-");
    const store = await sharedStore();
    const png = pngBytes(16, 9);
    const xlsx = xlsxBytes();
    await put(root, "input.csv", "region,revenue\n");
    const run = await harvestOnce({
      rootDir: root,
      store,
      act: async () => {
        await put(root, "out/report.xlsx", xlsx);
        await put(root, "chart.png", png);
      }
    });

    expect(run.result.nextIndex).toBe(7);
    expect(run.committed).toEqual(run.result.committed);
    expect(run.committed.map((step) => step.index)).toEqual([5, 6]);
    const [chart, report] = run.committed;
    expect(chart!.command[0]).toBe(WORKSPACE_ARTIFACT_STEP);
    expect(chart!.command[1]).toContain('"path":"chart.png"');
    expect(chart!.status).toBe("passed");
    expect(chart!.receiptStatus).toBe("passed");
    expect(chart!.artifactRefs[0]).toMatchObject({
      kind: "file",
      contentType: "image/png",
      sha256: sha(png),
      sizeBytes: png.byteLength,
      metadata: { relativePath: "chart.png", workspaceId: "workspace-harvest", source: WORKSPACE_HARVEST_SOURCE, mediaTypeSource: "magic" }
    });
    expect(report!.artifactRefs[0]).toMatchObject({ contentType: XLSX, sha256: sha(xlsx), metadata: { relativePath: "out/report.xlsx" } });
    expect([...await store.get(chart!.artifactRefs[0]!)]).toEqual([...png]);
    expect([...await store.get(report!.artifactRefs[0]!)]).toEqual([...xlsx]);
    // Every receipt was a REAL content check over the file on disk (the fixture runs the argv).
    expect(run.verifications.map((input) => input.artifact)).toEqual([
      { relativePath: "chart.png", sha256: sha(png) },
      { relativePath: "out/report.xlsx", sha256: sha(xlsx) }
    ]);
    expect(run.promotions).toHaveLength(2);
    expect(run.memory.filter((entry) => entry.kind === "observe")).toHaveLength(2);
  });

  it("does not record files that were already there, and does record the ones the turn changed", async () => {
    const root = await scratchDir("omega-harvest-baseline-");
    const store = await sharedStore();
    await put(root, "untouched.txt", "keep");
    await put(root, "edited.md", "# v1");
    const run = await harvestOnce({ rootDir: root, store, act: () => put(root, "edited.md", "# v2, longer") });
    expect(run.committed.map((step) => step.artifactRefs[0]?.metadata?.["relativePath"])).toEqual(["edited.md"]);
    expect(run.committed[0]!.artifactRefs[0]!.contentType).toBe("text/markdown");
  });

  it("skips a file a writer tool already recorded with the same bytes at the same path", async () => {
    const root = await scratchDir("omega-harvest-dedup-");
    const store = await sharedStore();
    const writerRef = await store.put("from file_write", { kind: "file", metadata: { relativePath: "notes.txt" } });
    const writerStep = { index: 0, artifactRefs: [writerRef] } as unknown as TaskStepResult;
    const run = await harvestOnce({
      rootDir: root,
      store,
      recorded: [writerStep],
      act: async () => {
        await put(root, "notes.txt", "from file_write");
        await put(root, "other.txt", "new");
      }
    });
    expect(run.committed.map((step) => step.artifactRefs[0]?.metadata?.["relativePath"])).toEqual(["other.txt"]);
  });

  it("does not refuse an over-cap file a writer tool already recorded with the same bytes, but does refuse a changed one", async () => {
    const root = await scratchDir("omega-harvest-overcap-");
    const store = await sharedStore();
    const big = Buffer.alloc(4096, 3);
    const writerRef = await store.put(big, { kind: "file", metadata: { relativePath: "big.bin" } });
    const writerStep = { index: 0, artifactRefs: [writerRef] } as unknown as TaskStepResult;
    const same = await harvestOnce({
      rootDir: root, store, recorded: [writerStep], options: { maxFileBytes: 1024 },
      act: () => put(root, "big.bin", big)
    });
    expect(same.committed).toEqual([]);
    const root2 = await scratchDir("omega-harvest-overcap-changed-");
    const changed = await harvestOnce({
      rootDir: root2, store, recorded: [writerStep], options: { maxFileBytes: 1024 },
      act: () => put(root2, "big.bin", Buffer.alloc(4096, 4))
    });
    expect(changed.committed.map((step) => step.resultMeta?.["refused"])).toEqual([[{ path: "big.bin", reason: "too_large" }]]);
  });

  it("never records executor-private state or hidden files", async () => {
    const root = await scratchDir("omega-harvest-private-");
    const store = await sharedStore();
    const run = await harvestOnce({
      rootDir: root,
      store,
      act: async () => {
        await put(root, ".omega/agent-loop.transcript.v1.json", '{"messages":["private"]}');
        await put(root, ".env", "TOKEN=secret");
        await put(root, "node_modules/x/index.js", "x");
      }
    });
    expect(run.committed).toEqual([]);
  });
});

describe("workspace harvest: refusals are named, logged and never stored", { timeout: REAL_PROCESS_TIMEOUT_MS }, () => {
  it("names a symlink, an empty file, an oversized file and the per-run cap in one failed step", async () => {
    const root = await scratchDir("omega-harvest-refuse-");
    const other = await scratchDir("omega-harvest-refuse-other-");
    const store = await sharedStore();
    await put(other, "tenant-b.csv", "TENANT-B-ROWS");
    const priorHarvest = await store.put("earlier", { kind: "file", metadata: { relativePath: "earlier.txt", source: WORKSPACE_HARVEST_SOURCE } });
    const run = await harvestOnce({
      rootDir: root,
      store,
      options: { maxFileBytes: 1024, maxArtifactsPerRun: 2 },
      recorded: [{ index: 0, artifactRefs: [priorHarvest] } as unknown as TaskStepResult],
      act: async () => {
        await put(root, "a.txt", "first kept");
        await put(root, "b.txt", "over the cap");
        await put(root, "big.bin", Buffer.alloc(4096, 1));
        await put(root, "empty.txt", "");
        await symlink(path.join(other, "tenant-b.csv"), path.join(root, "link.csv"));
      }
    });

    expect(kept(run.committed).map((step) => step.artifactRefs[0]!.metadata!["relativePath"])).toEqual(["a.txt"]);
    const [refusal] = refusalsOf(run.committed);
    expect(refusal).toBeDefined();
    expect(refusal!.status).toBe("failed");
    expect(refusal!.command[0]).toBe(WORKSPACE_ARTIFACT_STEP);
    expect(refusal!.resultMeta).toEqual({
      protocol: WORKSPACE_ARTIFACT_REFUSALS_PROTOCOL,
      refused: [
        { path: "b.txt", reason: "run_count_cap" },
        { path: "big.bin", reason: "too_large" },
        { path: "empty.txt", reason: "empty" },
        { path: "link.csv", reason: "symlink" }
      ],
      omitted: 0
    });
    expect(refusal!.failureReason).toContain("big.bin (larger than the 1024 bytes per-file cap)");
    expect(refusal!.failureReason).toContain("link.csv (a symbolic link");
    expect(refusal!.failureReason).toContain("b.txt (over this run's limit of 2 recorded files)");
    expect(refusal!.memoryEventIds).toHaveLength(4);
    expect(run.memory.filter((entry) => entry.kind === "claim").map((entry) => entry.text)).toEqual(
      expect.arrayContaining([expect.stringContaining("link.csv was not kept as a run artifact: a symbolic link")])
    );
    // Nothing refused reached the store; the other tenant's bytes never did.
    const stored = (await store.list()).map((entry) => entry.sha256);
    expect(stored).not.toContain(sha(Buffer.from("TENANT-B-ROWS")));
    expect(stored).not.toContain(sha(Buffer.alloc(4096, 1)));
    expect(stored).not.toContain(sha(Buffer.from("over the cap")));
  });

  it("records a verifier fault as a failed step with its reason, and keeps going", async () => {
    const root = await scratchDir("omega-harvest-verify-fault-");
    const store = await sharedStore();
    const fixture = harvestFixture({ rootDir: root, artifacts: store, verify: async () => { throw new Error("oracle offline"); } });
    const harvest = createWorkspaceArtifactHarvest(fixture.ctx, resolveWorkspaceArtifactHarvestOptions(), root)!;
    await harvest.begin();
    await put(root, "a.png", pngBytes());
    await put(root, "b.png", pngBytes(2, 2));
    const result = await harvest.harvestTurn({ nextIndex: 0, recorded: [] });
    expect(result.committed.map((step) => [step.status, step.failureReason])).toEqual([
      ["failed", "verification could not run: oracle offline"],
      ["failed", "verification could not run: oracle offline"]
    ]);
    expect(result.committed.every((step) => step.artifactRefs[0]?.contentType === "image/png")).toBe(true);
  });

  it("names a store fault as a refusal", async () => {
    const root = await scratchDir("omega-harvest-store-fault-");
    const store = await sharedStore();
    const failing = new Proxy(store, {
      get(target, property) {
        if (property === "put") return async () => { throw new Error("disk full"); };
        return Reflect.get(target, property) as unknown;
      }
    });
    const run = await harvestOnce({ rootDir: root, store: failing, act: () => put(root, "a.txt", "x") });
    expect(run.committed).toHaveLength(1);
    expect(run.committed[0]!.resultMeta).toMatchObject({ refused: [{ path: "a.txt", reason: "store_failed" }] });
  });

  it("reports an unscannable workspace once per drive instead of guessing", async () => {
    const root = await scratchDir("omega-harvest-bound-");
    const store = await sharedStore();
    const fixture = harvestFixture({ rootDir: root, artifacts: store });
    const harvest = createWorkspaceArtifactHarvest(fixture.ctx, resolveWorkspaceArtifactHarvestOptions({ maxScanEntries: 2 }), root)!;
    await harvest.begin();
    for (let index = 0; index < 4; index += 1) await put(root, `f${index}.txt`, "x");
    const first = await harvest.harvestTurn({ nextIndex: 0, recorded: [] });
    const second = await harvest.harvestTurn({ nextIndex: first.nextIndex, recorded: first.committed });
    expect(first.committed).toHaveLength(1);
    expect(first.committed[0]!.resultMeta).toMatchObject({ refused: [{ path: ".", reason: "scan_incomplete" }] });
    expect(second.committed).toEqual([]);
  });
});

describe("workspace harvest: runs and tenants stay apart", { timeout: REAL_PROCESS_TIMEOUT_MS }, () => {
  it("keeps its baseline under the host state dir, never in the workspace, and a resumed drive continues from it", async () => {
    const root = await scratchDir("omega-harvest-resume-ws-");
    const hostStateDir = await scratchDir("omega-harvest-resume-host-");
    const store = await sharedStore();
    await put(root, "seed.txt", "SEED-CONTENT-7f3a");
    const first = await harvestOnce({ rootDir: root, store, hostStateDir, act: () => put(root, "one.png", pngBytes()) });
    expect(first.committed).toHaveLength(1);
    expect((await readdir(root)).sort()).toEqual(["one.png", "seed.txt"]);
    const manifest = JSON.parse(await readFile(path.join(hostStateDir, WORKSPACE_ARTIFACT_MANIFEST_RELATIVE), "utf8")) as { taskId: string; entries: Record<string, string> };
    expect(manifest.taskId).toBe("task-harvest");
    expect(Object.keys(manifest.entries).sort()).toEqual(["one.png", "seed.txt"]);
    // Paths and lstat identity tuples only: no file content ever lands in the manifest.
    expect(JSON.stringify(manifest)).not.toContain("SEED-CONTENT-7f3a");
    expect(Object.values(manifest.entries).every((key) => /^(file|symlink|other):\d+:\d+:\d+:\d+$/u.test(key))).toBe(true);

    // Between drives the agent's process wrote another file; the next drive's first harvest records it,
    // and does not re-record one.png.
    await put(root, "two.png", pngBytes(3, 3));
    const second = await harvestOnce({ rootDir: root, store, hostStateDir, recorded: first.committed, act: async () => {} });
    expect(second.committed.map((step) => step.artifactRefs[0]!.metadata!["relativePath"])).toEqual(["two.png"]);
  });

  it("gives a later task in the same workspace a fresh baseline, so it never re-records the earlier task's files", async () => {
    const root = await scratchDir("omega-harvest-shared-ws-");
    const store = await sharedStore();
    const taskOne = await harvestOnce({ rootDir: root, store, taskId: "task-1", act: () => put(root, "one.csv", "a,b\n") });
    expect(taskOne.committed).toHaveLength(1);
    const taskTwo = await harvestOnce({ rootDir: root, store, taskId: "task-2", act: () => put(root, "two.csv", "c,d\n") });
    expect(taskTwo.committed.map((step) => step.artifactRefs[0]!.metadata!["relativePath"])).toEqual(["two.csv"]);
  });

  it("keeps two tenants' workspaces apart even with one shared store and a planted cross-tenant link", async () => {
    const tenantA = await scratchDir("omega-harvest-tenant-a-");
    const tenantB = await scratchDir("omega-harvest-tenant-b-");
    const store = await sharedStore();
    const secretB = Buffer.from("TENANT-B quarterly numbers");
    await put(tenantB, "private/q3.csv", secretB);
    const runA = await harvestOnce({
      rootDir: tenantA,
      store,
      taskId: "task-a",
      workspaceId: "workspace-a",
      act: async () => {
        await put(tenantA, "a.png", pngBytes());
        await symlink(path.join(tenantB, "private"), path.join(tenantA, "stolen"));
        await symlink(path.join(tenantB, "private", "q3.csv"), path.join(tenantA, "q3.csv"));
      }
    });
    const runB = await harvestOnce({
      rootDir: tenantB,
      store,
      taskId: "task-b",
      workspaceId: "workspace-b",
      act: () => put(tenantB, "b.txt", "tenant b output")
    });

    expect(kept(runA.committed).map((step) => [step.artifactRefs[0]!.metadata!["relativePath"], step.artifactRefs[0]!.metadata!["workspaceId"]]))
      .toEqual([["a.png", "workspace-a"]]);
    expect(refusalsOf(runA.committed)[0]!.resultMeta).toMatchObject({
      refused: [{ path: "q3.csv", reason: "symlink" }, { path: "stolen", reason: "symlink" }]
    });
    expect(kept(runB.committed).map((step) => [step.artifactRefs[0]!.metadata!["relativePath"], step.artifactRefs[0]!.metadata!["workspaceId"]]))
      .toEqual([["b.txt", "workspace-b"]]);
    // A's run never stored B's bytes (B's own run did not touch them either: they were in B's baseline).
    expect((await store.list()).map((entry) => entry.sha256)).not.toContain(sha(secretB));
  });
});

describe("workspace harvest: where it cannot run", { timeout: REAL_PROCESS_TIMEOUT_MS }, () => {
  it("is absent without an artifact store", async () => {
    const root = await scratchDir("omega-harvest-nostore-");
    const fixture = harvestFixture({ rootDir: root, artifacts: undefined });
    expect(createWorkspaceArtifactHarvest(fixture.ctx, resolveWorkspaceArtifactHarvestOptions(), root)).toBeUndefined();
  });

  it("logs once that a non-host-visible workspace cannot be harvested, and records nothing", async () => {
    const root = await scratchDir("omega-harvest-remote-");
    const fixture = harvestFixture({ rootDir: root, artifacts: await sharedStore(), hostVisible: false });
    const harvest = createWorkspaceArtifactHarvest(fixture.ctx, resolveWorkspaceArtifactHarvestOptions(), root)!;
    await harvest.begin();
    await put(root, "a.png", pngBytes());
    expect(await harvest.harvestTurn({ nextIndex: 3, recorded: [] })).toEqual({ committed: [], nextIndex: 3 });
    expect(fixture.memory.map((entry) => entry.text)).toEqual([
      "workspace artifact harvest is unavailable for this sandbox provider; only files a file tool names are recorded"
    ]);
  });

  it("rejects out-of-range configuration when it is resolved", () => {
    expect(() => resolveWorkspaceArtifactHarvestOptions({ maxFileBytes: 0 })).toThrow(TypeError);
    expect(() => resolveWorkspaceArtifactHarvestOptions({ maxArtifactsPerRun: 1.5 })).toThrow(TypeError);
    expect(() => resolveWorkspaceArtifactHarvestOptions({ maxFileBytes: 2 ** 40 })).toThrow(TypeError);
    expect(() => resolveWorkspaceArtifactHarvestOptions({ excludedDirectoryNames: ["a/b"] })).toThrow(TypeError);
  });
});

describe("workspace harvest: exec-backed container sandboxes", { timeout: REAL_PROCESS_TIMEOUT_MS }, () => {
  it("harvests a workbook created by python3 inside a supportsExecWorkspaceFilesystem sandbox with sniffed mediaType, sha256, and verified receipt", async () => {
    const { spawnSync } = await import("node:child_process");
    const { readFile } = await import("node:fs/promises");
    const containerWorkspace = await scratchDir("omega-harvest-exec-ws-");
    const hostStateDir = await scratchDir("omega-harvest-exec-state-");
    const store = await sharedStore();

    // Seed baseline file + excluded dirs + symlink before the turn runs.
    await put(containerWorkspace, "starter.txt", "before\n");
    await put(containerWorkspace, ".git/HEAD", "ref: refs/heads/main\n");
    await put(containerWorkspace, "node_modules/pkg/index.js", "module.exports = 1;\n");
    await symlink(path.join(containerWorkspace, "starter.txt"), path.join(containerWorkspace, "linked.txt"));

    const verifications: Array<{ relativePath?: string; sha256?: string }> = [];
    const committed: import("../../types.js").TaskStepResult[] = [];
    const memory: Array<{ kind?: string; text?: string }> = [];
    let memId = 0;

    const ctx = {
      task: { id: "task-exec-harvest", stepResults: [] },
      spec: { id: "agent-exec-harvest" },
      // Intentionally distinct hostStateDir (private executor state) vs containerWorkspace (simulated container /workspace)
      workspace: { id: "computer-exec-1", rootDir: hostStateDir },
      sandbox: {
        kind: "container",
        supportsExecWorkspaceFilesystem: true as const,
        exec: async (_workspace: unknown, input: { command: string; args?: readonly string[]; cwd?: string; stdin?: string }) => {
          const cwd = input.cwd && input.cwd !== "." ? path.join(containerWorkspace, input.cwd) : containerWorkspace;
          const run = spawnSync(input.command, [...(input.args ?? [])], {
            cwd,
            input: input.stdin,
            encoding: "utf8",
            maxBuffer: 32 * 1024 * 1024
          });
          return {
            exitCode: run.status ?? 1,
            stdout: run.stdout ?? "",
            stderr: run.stderr ?? "",
            durationMs: 1,
            timedOut: false,
            truncated: false,
            evidence: { command: input.command, exitCode: run.status ?? 1 }
          };
        },
        collectArtifacts: async (_workspace: unknown, patterns: readonly string[], artifactFs: typeof store) => {
          const refs = [];
          for (const pattern of patterns) {
            const bytes = await readFile(path.join(containerWorkspace, ...pattern.split("/")));
            refs.push(await artifactFs.put(bytes, {
              kind: "file",
              label: pattern,
              metadata: { workspaceId: "computer-exec-1", relativePath: pattern }
            }));
          }
          return refs;
        }
      },
      artifacts: store,
      appendMemory: (append: { kind?: string; text?: string }) => {
        memory.push(append);
        return { id: `mem-${++memId}` };
      },
      verify: async (input: { artifact?: { relativePath: string; sha256?: string } }) => {
        verifications.push({ relativePath: input.artifact?.relativePath, sha256: input.artifact?.sha256 });
        const target = path.join(containerWorkspace, ...(input.artifact?.relativePath ?? "").split("/"));
        const bytes = await readFile(target);
        const actual = sha(bytes);
        return { id: `gtr-exec-${verifications.length}`, status: actual === input.artifact?.sha256 ? "passed" : "failed" };
      },
      promoteWork: () => {},
      commitStep: async (step: import("../../types.js").TaskStepResult) => {
        committed.push(step);
      }
    } as unknown as import("../../types.js").ManagedTaskExecutionContext;

    const harvest = createWorkspaceArtifactHarvest(ctx, resolveWorkspaceArtifactHarvestOptions(), hostStateDir)!;
    await harvest.begin();

    // Simulate a shell / python3 command writing w18_sheets/q4_bench.xlsx + an ignored cache file
    const workbook = xlsxBytes();
    await put(containerWorkspace, "w18_sheets/q4_bench.xlsx", workbook);
    await put(containerWorkspace, "__pycache__/helper.pyc", new Uint8Array([1, 2, 3]));
    await put(containerWorkspace, "dist/bundle.js", "console.log(1)\n");

    const turn1 = await harvest.harvestTurn({ nextIndex: 1, recorded: [] });
    expect(turn1.committed).toHaveLength(1);
    const step = turn1.committed[0]!;
    expect(step.status).toBe("passed");
    expect(step.receiptStatus).toBe("passed");
    expect(step.artifactRefs).toHaveLength(1);
    const ref = step.artifactRefs[0]!;
    expect(ref.metadata?.["relativePath"]).toBe("w18_sheets/q4_bench.xlsx");
    expect(ref.metadata?.["source"]).toBe(WORKSPACE_HARVEST_SOURCE);
    expect(ref.contentType).toBe("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    expect(ref.sha256).toBe(sha(workbook));
    expect(Buffer.from(await store.get(ref))).toEqual(Buffer.from(workbook));
    expect(verifications).toEqual([{ relativePath: "w18_sheets/q4_bench.xlsx", sha256: sha(workbook) }]);

    // A second turn with no new writes harvests nothing (baseline updated & persisted).
    const turn2 = await harvest.harvestTurn({ nextIndex: turn1.nextIndex, recorded: committed });
    expect(turn2.committed).toHaveLength(0);
    expect(memory.filter((entry) => entry.kind === "claim")).toHaveLength(0);
  });

  it("degrades safely when python3 exec scan fails on a supportsExecWorkspaceFilesystem sandbox", async () => {
    const hostStateDir = await scratchDir("omega-harvest-exec-fail-");
    const store = await sharedStore();
    const memory: Array<{ kind?: string; text?: string }> = [];
    let memId = 0;
    const ctx = {
      task: { id: "task-exec-fail", stepResults: [] },
      spec: { id: "agent-exec-fail" },
      workspace: { id: "computer-exec-fail", rootDir: hostStateDir },
      sandbox: {
        kind: "container",
        supportsExecWorkspaceFilesystem: true as const,
        exec: async () => ({ exitCode: 127, stdout: "", stderr: "python3: not found", durationMs: 1, timedOut: false, truncated: false, evidence: {} }),
        collectArtifacts: async () => []
      },
      artifacts: store,
      appendMemory: (append: { kind?: string; text?: string }) => {
        memory.push(append);
        return { id: `mem-${++memId}` };
      },
      verify: async () => ({ id: "gtr-1", status: "passed" }),
      commitStep: async () => {}
    } as unknown as import("../../types.js").ManagedTaskExecutionContext;

    const harvest = createWorkspaceArtifactHarvest(ctx, resolveWorkspaceArtifactHarvestOptions(), hostStateDir)!;
    await harvest.begin();
    const res = await harvest.harvestTurn({ nextIndex: 1, recorded: [] });
    expect(res).toEqual({ committed: [], nextIndex: 1 });
    expect(memory.some((entry) => entry.text?.includes("exec workspace could not be scanned"))).toBe(true);
  });
});
