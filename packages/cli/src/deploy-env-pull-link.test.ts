import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// `omega deploy env pull` creates its file with a hard link (create only). These tests replace linkSync to stand in for
// a file system without hard links, and for any other link failure.
const link = vi.hoisted(() => ({ fail: undefined as undefined | ((target: string) => void) }));
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return { ...actual, linkSync: (existing: string, target: string) => { link.fail?.(String(target)); actual.linkSync(existing, target); } };
});
const { deployCommand } = await import("./deploy-command.js");

const BASE = "http://127.0.0.1:43125/omega";
const ID = "dep-0123456789abcdef";
const directories: string[] = [];
afterEach(async () => {
  link.fail = undefined;
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function linkError(code: string): Error {
  return Object.assign(new Error(`simulated link failure ${code}`), { code });
}

async function pullWith(fail: (target: string) => void) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-deploy-env-pull-link-"));
  directories.push(dir);
  const tokenFile = path.join(dir, "token");
  await writeFile(tokenFile, `${randomUUID()}\n`, { mode: 0o600 });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const reply = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { "content-type": "application/json" } });
    const root = `${new URL(BASE).pathname}/workspace/deployments`;
    if (url.pathname === root && init?.method === "GET") {
      return reply({ deployments: [{ id: ID, name: "sample", revision: 3, status: "live", url: null, studioUrl: null, message: null, liveRevision: 3 }] });
    }
    if (url.pathname === `${root}/${ID}` && init?.method === "GET") {
      return reply({
        schemaVersion: "omega-workspace-deployments/v1", id: ID, name: "sample", revision: 3, status: "live", url: "http://127.0.0.1:9000", studioUrl: null,
        message: null, kind: "project", liveRevision: 3, revisionCount: 3, createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-02T00:00:00.000Z",
        revisions: [{ revision: 3, status: "live", message: null, changeMessage: null, createdAt: "2026-11-01T00:00:00.000Z", env: { ALPHA: "simple" }, secretRefs: [], studio: true }]
      });
    }
    throw new Error(`Unexpected fixture request ${init?.method ?? "GET"} ${url.pathname}`);
  });
  link.fail = fail;
  const out: string[] = [], err: string[] = [];
  const file = path.join(dir, "pulled.env");
  const code = await deployCommand(["env", "pull", "--control-plane", BASE, "--token-file", tokenFile, "--name", "sample", "--out", file], {
    print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} as NodeJS.ProcessEnv
  });
  return { dir, file, code, out, err };
}

describe("omega deploy env pull: creating the file without hard links", () => {
  it.each(["EPERM", "ENOTSUP", "EXDEV"])("moves the file into place when link fails with %s (a file system without hard links)", async (code) => {
    const run = await pullWith(() => { throw linkError(code); });
    expect(run.code).toBe(0);
    expect(await readFile(run.file, "utf8")).toContain("ALPHA=simple\n");
    expect((await stat(run.file)).mode & 0o777).toBe(0o600);
    expect((await readdir(run.dir)).sort()).toEqual(["pulled.env", "token"]);
  });

  it("refuses, without --yes, a file that appeared before the fallback moves its file into place", async () => {
    // Another writer creates the file between the existence check and the move.
    const run = await pullWith((target) => { writeFileSync(target, "KEEP=me\n"); throw linkError("EPERM"); });
    expect(run.code).toBe(2);
    expect(run.err.join("\n")).toContain("--yes");
    expect(await readFile(run.file, "utf8")).toBe("KEEP=me\n");
    expect((await readdir(run.dir)).sort()).toEqual(["pulled.env", "token"]);
  });

  it("reports any other link failure, exits 1 and leaves nothing behind", async () => {
    const run = await pullWith(() => { throw linkError("EIO"); });
    expect(run.code).toBe(1);
    expect(run.err.join("\n")).toContain("(EIO); nothing was written");
    expect(await readdir(run.dir)).toEqual(["token"]);
  });
});
