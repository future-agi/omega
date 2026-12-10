import { realpathSync, statSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { functionModel } from "@omega/core/testing";
import { createOmegaAgent } from "./create.js";
import type { OmegaAgentSandboxBackend, OmegaAgentSandboxRunRequest } from "./types.js";
import { call, cleanup, toolText, workspace } from "./phase3.fixture.js";

/**
 * The sandboxed shell must never see a file the workspace file tools refuse: configured credential files in any
 * path form (inside the output directory, through a linked ancestor, behind a link, as a directory) and files
 * reached through a link in any output-directory component.
 */
const dirs: string[] = [];
afterEach(() => cleanup(dirs));
const CRED = ["configured-", "cred-", "7720"].join("");
/** macOS firmlink spelling of a path: the same file, but no realpath form of one names the other. */
const firm = (p: string) => path.join("/System/Volumes/Data", p);
const FIRMLINKS = (() => {
  try { const t = realpathSync(tmpdir()); return realpathSync(firm(t)) !== t && statSync(firm(t)).ino === statSync(t).ino; } catch { return false; }
})();

interface Seen { readonly staged: string[]; readonly out: string[]; readonly text: string }
async function files(root: string, rel = ""): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(path.join(root, rel), { withFileTypes: true })) {
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...await files(root, child)); else out.push(child);
  }
  return out.sort();
}
function recorder(): OmegaAgentSandboxBackend & { calls: OmegaAgentSandboxRunRequest[]; seen: Seen[] } {
  const calls: OmegaAgentSandboxRunRequest[] = [], seen: Seen[] = [];
  return { kind: "recorder", networkDisabled: true, description: "Records the staged view.", calls, seen, async run(request) {
    calls.push(request);
    const staged = await files(request.stagedRoot), out = await files(request.outputHostDir);
    const text = (await Promise.all([...staged.map((f) => readFile(path.join(request.stagedRoot, f), "utf8")), ...out.map((f) => readFile(path.join(request.outputHostDir, f), "utf8"))])).join("\n");
    seen.push({ staged, out, text });
    await writeFile(path.join(request.outputHostDir, "result.txt"), "written by command\n");
    return { exitCode: 0, stdout: "ok", stderr: "", timedOut: false, cancelled: false, truncated: false };
  } };
}
/** First turn: file_read each path, then one sandbox_shell call; second turn: report every tool result. */
function reader(paths: readonly string[]) {
  return functionModel({ respond: (request, { call: n }) => n === 1
    ? { toolCalls: [...paths.map((p, i) => call(`r${i}`, "file_read", { path: p })), call("s", "sandbox_shell", { command: "cat everything" })] }
    : JSON.stringify({ reads: paths.map((_, i) => toolText(request, `r${i}`)), shell: toolText(request, "s") }) });
}
async function base(): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), "omega-p3-protect-")));
  dirs.push(dir);
  return dir;
}

describe("Omega Agents sandboxed shell never stages what the file tools refuse", () => {
  it("omits configured credential files inside the output directory and under a configured credential directory", async () => {
    const root = await workspace(dirs);
    await mkdir(path.join(root, "out")); await mkdir(path.join(root, "vault"));
    await writeFile(path.join(root, "out", "gcp.json"), `{"private_key":"${CRED}"}`);
    await writeFile(path.join(root, "vault", "notes.txt"), CRED);
    await writeFile(path.join(root, "out", "plain.txt"), "visible\n");
    const backend = recorder();
    const handle = await createOmegaAgent({ provider: reader(["out/gcp.json", "vault/notes.txt"]), workspaceRoot: root, approval: () => true,
      env: { FOO_KEY_FILE: path.join(root, "out", "gcp.json"), BAR_CREDENTIALS: path.join(root, "vault") }, sandbox: { backend, outputDir: "out" } });
    const report = JSON.parse((await handle.run("Look.")).output) as { reads: string[]; shell: string };
    await handle.close();
    expect(report.reads.join("\n")).not.toContain(CRED);
    expect(backend.seen).toHaveLength(1);
    expect(backend.seen[0]!.out).toEqual(["plain.txt"]);
    expect(backend.seen[0]!.staged).not.toContain("vault/notes.txt");
    expect(backend.seen[0]!.text).not.toContain(CRED);
    const tool = JSON.parse(report.shell) as { omitted: string[]; copied: string[] };
    expect(tool.omitted).toEqual(expect.arrayContaining(["out/gcp.json", "vault"]));
    expect(tool.copied).toEqual(["out/result.txt"]);
    expect(await readFile(path.join(root, "out", "gcp.json"), "utf8")).toContain(CRED);
  });

  it("protects configured credential files named through a linked ancestor or a link, like the file tools", async () => {
    const dir = await base();
    const real = path.join(dir, "real"), alias = path.join(dir, "alias");
    await mkdir(path.join(real, "ws", "out"), { recursive: true }); await mkdir(path.join(real, "ws", "data"));
    await writeFile(path.join(real, "ws", "gcp.json"), CRED);
    await writeFile(path.join(real, "ws", "out", "sa.json"), CRED);
    await writeFile(path.join(real, "ws", "data", "actual.json"), CRED);
    await writeFile(path.join(real, "ws", "data", "east.csv"), "region,amount\neast,1\n");
    await symlink(real, alias);
    await symlink(path.join(real, "ws", "data", "actual.json"), path.join(real, "ws", "gcp-link"));
    const ws = path.join(alias, "ws");
    const backend = recorder();
    const handle = await createOmegaAgent({ provider: reader(["gcp.json", "out/sa.json", "data/actual.json"]), workspaceRoot: ws, approval: () => true,
      env: { FOO_KEY_FILE: path.join(ws, "gcp.json"), FOO_TOKEN_FILE: path.join(ws, "out", "sa.json"), BAZ_SA: path.join(ws, "gcp-link") },
      sandbox: { backend, outputDir: "out" } });
    const report = JSON.parse((await handle.run("Look.")).output) as { reads: string[]; shell: string };
    await handle.close();
    expect(report.reads.join("\n")).not.toContain(CRED);
    expect(backend.seen).toHaveLength(1);
    expect(backend.seen[0]!.staged).toEqual([".omega-stage", "data/east.csv"]);
    expect(backend.seen[0]!.out).toEqual([]);
    expect(backend.seen[0]!.text).not.toContain(CRED);
  });

  it("refuses an output directory with a link in any component and never stages outside files", async () => {
    const dir = await base();
    const ws = path.join(dir, "ws"), elsewhere = path.join(dir, "elsewhere");
    await mkdir(path.join(elsewhere, "out"), { recursive: true }); await mkdir(ws);
    await writeFile(path.join(elsewhere, "out", "private-notes.txt"), CRED);
    await writeFile(path.join(ws, "readme.txt"), "hello\n");
    await symlink(elsewhere, path.join(ws, "build"));
    for (const outputDir of ["build/out", "build"]) {
      const backend = recorder();
      const handle = await createOmegaAgent({ provider: reader(["build/out/private-notes.txt"]), workspaceRoot: ws, approval: () => true, sandbox: { backend, outputDir } });
      const report = JSON.parse((await handle.run("Look.")).output) as { reads: string[]; shell: string };
      await handle.close();
      expect(report.reads.join("\n")).not.toContain(CRED);
      expect(backend.calls).toHaveLength(0);
      expect(report.shell).toMatch(/not a plain directory/);
      expect(report.shell).not.toContain(CRED);
    }
    expect(await readdir(path.join(elsewhere, "out"))).toEqual(["private-notes.txt"]);
    expect(await readdir(path.join(ws, ".omega", "agents", "sandbox"))).toEqual([]);
  });

  // On a case-insensitive filesystem (macOS APFS) the host may spell outputDir in another letter case than the
  // folder on disk. Protection must be judged on the on-disk spelling, as the file tools judge it.
  it.each([
    { disk: "out", configured: "OUT" },
    { disk: "Out", configured: "out" },
    { disk: "build/out", configured: "Build/out" }
  ])("protects credentials inside a case-variant output directory ($configured for $disk)", async ({ disk, configured }) => {
    const root = await workspace(dirs);
    await mkdir(path.join(root, disk, "vault"), { recursive: true });
    await writeFile(path.join(root, disk, "gcp.json"), `{"private_key":"${CRED}"}`);
    await writeFile(path.join(root, disk, "vault", "notes.txt"), CRED);
    await writeFile(path.join(root, disk, "plain.txt"), "visible\n");
    if (disk.includes("/")) await writeFile(path.join(root, path.dirname(disk), "readme.txt"), "hello\n");
    const folded = await lstat(path.join(root, configured)).then(() => true, () => false);
    const seen: Seen[] = [];
    // A command that copies everything it can read into a plainly named output file.
    const backend: OmegaAgentSandboxBackend = { kind: "recorder", networkDisabled: true, description: "Copies what it sees.", async run(request) {
      const staged = await files(request.stagedRoot), out = await files(request.outputHostDir);
      const text = (await Promise.all([...staged.map((f) => readFile(path.join(request.stagedRoot, f), "utf8")), ...out.map((f) => readFile(path.join(request.outputHostDir, f), "utf8"))])).join("\n");
      seen.push({ staged, out, text });
      await writeFile(path.join(request.outputHostDir, "copied-notes.txt"), text);
      await writeFile(path.join(request.outputHostDir, "result.txt"), "written by command\n");
      return { exitCode: 0, stdout: text, stderr: "", timedOut: false, cancelled: false, truncated: false };
    } };
    const handle = await createOmegaAgent({ provider: reader([`${disk}/gcp.json`, `${configured}/gcp.json`, `${configured}/vault/notes.txt`]), workspaceRoot: root, approval: () => true,
      env: { FOO_KEY_FILE: path.join(root, disk, "gcp.json"), BAR_CREDENTIALS: path.join(root, disk, "vault") }, sandbox: { backend, outputDir: configured } });
    const report = JSON.parse((await handle.run("Look.")).output) as { reads: string[]; shell: string };
    await handle.close();
    expect(report.reads.join("\n")).not.toContain(CRED);
    expect(report.shell).not.toContain(CRED);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.text).not.toContain(CRED);
    expect(seen[0]!.out).not.toContain("gcp.json");
    expect(await readFile(path.join(root, configured, "copied-notes.txt"), "utf8")).not.toContain(CRED);
    expect(await readFile(path.join(root, disk, "gcp.json"), "utf8")).toBe(`{"private_key":"${CRED}"}`);
    if (folded) {
      // One output directory, staged once, under its on-disk name; omissions and copies name the real paths.
      expect(seen[0]!.out).toEqual(["plain.txt"]);
      expect(seen[0]!.staged).toEqual([".omega-stage", ...(disk.includes("/") ? [`${path.dirname(disk)}/readme.txt`] : []), "data/east.csv", "data/west.csv"].sort());
      const tool = JSON.parse(report.shell) as { omitted: string[]; copied: string[] };
      expect(tool.omitted).toEqual(expect.arrayContaining([`${disk}/gcp.json`, `${disk}/vault`]));
      expect(tool.copied).toEqual([`${disk}/copied-notes.txt`, `${disk}/result.txt`]);
      expect(await readdir(path.join(root, disk))).toEqual(expect.arrayContaining(["copied-notes.txt", "result.txt"]));
    }
  });

  // A configured credential named by another spelling of the same file (here a macOS firmlink) is refused by
  // identity, by the file tools and by staging alike: a file, a file inside outputDir, a directory, outputDir itself.
  it.runIf(FIRMLINKS)("protects configured credentials named through another spelling of the same file", async () => {
    const root = await workspace(dirs);
    await mkdir(path.join(root, "out")); await mkdir(path.join(root, "vault")); await mkdir(path.join(root, "build"));
    await writeFile(path.join(root, "gcp.json"), CRED);
    await writeFile(path.join(root, "out", "sa.json"), CRED);
    await writeFile(path.join(root, "vault", "notes.txt"), CRED);
    await writeFile(path.join(root, "build", "notes.txt"), CRED);
    await writeFile(path.join(root, "out", "plain.txt"), "visible\n");
    const env = { FOO_KEY_FILE: firm(path.join(root, "gcp.json")), FOO_TOKEN_FILE: firm(path.join(root, "out", "sa.json")),
      BAR_CREDENTIALS: firm(path.join(root, "vault")), BUILD_CREDENTIALS: firm(path.join(root, "build")) };
    for (const [outputDir, copied] of [["out", ["out/result.txt"]], ["build", []]] as const) {
      const backend = recorder();
      const handle = await createOmegaAgent({ provider: reader(["gcp.json", "out/sa.json", "vault/notes.txt", "build/notes.txt"]),
        workspaceRoot: root, approval: () => true, env, sandbox: { backend, outputDir } });
      const report = JSON.parse((await handle.run("Look.")).output) as { reads: string[]; shell: string };
      await handle.close();
      expect(report.reads.join("\n")).not.toContain(CRED);
      expect(report.reads.every((text) => /Protected workspace path refused/.test(text))).toBe(true);
      expect(backend.seen).toHaveLength(1);
      expect(backend.seen[0]!.text).not.toContain(CRED);
      expect(backend.seen[0]!.out).toEqual(outputDir === "out" ? ["plain.txt"] : []);
      expect(JSON.parse(report.shell)).toMatchObject({ copied });
    }
    expect(await readFile(path.join(root, "build", "notes.txt"), "utf8")).toBe(CRED);
    // A workspace that is itself a configured credential directory under another spelling: nothing is readable or staged.
    const backend = recorder();
    const handle = await createOmegaAgent({ provider: reader(["data/east.csv"]), workspaceRoot: root, approval: () => true, env: { WS_CREDENTIALS: firm(root) }, sandbox: { backend, outputDir: "out" } });
    const report = JSON.parse((await handle.run("Look.")).output) as { reads: string[]; shell: string };
    await handle.close();
    expect(report.reads[0]).toMatch(/Protected workspace path refused/);
    expect(backend.seen[0]).toMatchObject({ staged: [".omega-stage"], out: [] });
  });

  it("still stages and copies back a plain nested output directory", async () => {
    const root = await workspace(dirs);
    await mkdir(path.join(root, "build", "out"), { recursive: true });
    await writeFile(path.join(root, "build", "out", "prev.txt"), "previous\n");
    const backend = recorder();
    const handle = await createOmegaAgent({ provider: reader([]), workspaceRoot: root, approval: () => true, sandbox: { backend, outputDir: "build/out" } });
    const report = JSON.parse((await handle.run("Build.")).output) as { shell: string };
    await handle.close();
    expect(backend.seen[0]!.out).toEqual(["prev.txt"]);
    expect(backend.seen[0]!.staged).toEqual([".omega-stage", "data/east.csv", "data/west.csv"]);
    expect(JSON.parse(report.shell)).toMatchObject({ copied: ["build/out/result.txt"] });
    expect(await readFile(path.join(root, "build", "out", "result.txt"), "utf8")).toBe("written by command\n");
  });
});
