import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { codeWorkerAdapterKitCli } from "./cli.js";

const BIN = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const capture = () => { let out = ""; return { io: { write: (c: string) => { out += c; } }, text: () => out }; };
const scratch = () => mkdtemp(path.join(tmpdir(), "omega-cwa-cli-"));

describe("omega-code-worker-adapter-kit cli (in process, real files)", () => {
  it("prints help for no command, help and --help", async () => {
    for (const args of [[], ["help"], ["--help"]]) {
      const out = capture();
      expect(await codeWorkerAdapterKitCli(args, { stdout: out.io })).toBe(0);
      expect(out.text()).toContain("omega-code-worker-adapter-kit run <kit-module|manifest.json>");
    }
  });

  it("manifest without a command is a usage error; a positional command works and text mode names the file", async () => {
    await expect(codeWorkerAdapterKitCli(["manifest"], { stdout: capture().io })).rejects.toThrow(/Usage: omega-code-worker-adapter-kit manifest/);
    const dir = await scratch();
    const out = capture();
    expect(await codeWorkerAdapterKitCli(["manifest", "my-worker", "--adapter-id", "code-worker:pos", "--manifest-out", "m/manifest.json"], { cwd: dir, stdout: out.io })).toBe(0);
    expect(out.text()).toContain("Code worker adapter manifest: code-worker:pos");
    expect(out.text()).toContain("manifest: m/manifest.json");
    expect(JSON.parse(await readFile(path.join(dir, "m/manifest.json"), "utf8")).adapterId).toBe("code-worker:pos");
  });

  it("terminal-profile writes each requested artifact and the text mode lists them; no command is a usage error", async () => {
    await expect(codeWorkerAdapterKitCli(["terminal-profile"], { stdout: capture().io })).rejects.toThrow(/Usage: omega-code-worker-adapter-kit terminal-profile/);
    const dir = await scratch();
    const out = capture();
    expect(await codeWorkerAdapterKitCli(["profile", "--command", "worker-cli", "--profile-id", "p1", "--out", "p.json", "--runtime-out", "r.json", "--manifest-out", "m.json", "--summary-out", "s.json"], { cwd: dir, stdout: out.io })).toBe(0);
    for (const needle of ["Terminal worker profile: p1", "profile: p.json", "runtime: r.json", "manifest: m.json", "summary: s.json"]) expect(out.text()).toContain(needle);
    const runtime = JSON.parse(await readFile(path.join(dir, "r.json"), "utf8"));
    const manifest = JSON.parse(await readFile(path.join(dir, "m.json"), "utf8"));
    expect(runtime.command).toBe("worker-cli");
    expect(manifest.protocol).toBe("omega-delegated-worker-adapter-manifest/v0");
    expect(JSON.parse(await readFile(path.join(dir, "p.json"), "utf8")).profileId).toBe("p1");
  });
});

// Loading a kit MODULE is a dynamic import of a file outside the test runner's root, so these run the built binary.
const bin = (args: string[], cwd: string) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { cwd, encoding: "utf8", timeout: 60_000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
};

describe.skipIf(!existsSync(BIN))("omega-code-worker-adapter-kit run (built binary, real modules)", () => {
  it("a manifest.json, a default export and a named function export all produce a kit result", async () => {
    const dir = await scratch();
    expect(bin(["manifest", "--command", "w", "--adapter-id", "code-worker:run-me", "--out", "manifest.json"], dir).code).toBe(0);
    const fromJson = bin(["run", "manifest.json", "--json", "--allow-failed", "--out", "kit.json"], dir);
    expect(fromJson.code, fromJson.err).toBe(0);
    const payload = JSON.parse(fromJson.out);
    expect(payload).toMatchObject({ action: "code-worker-adapter-kit.run", adapterId: "code-worker:run-me", files: { result: "kit.json" } });
    expect(payload.result).toBeUndefined(); // a result file was written, so the inline copy is omitted
    expect(JSON.parse(await readFile(path.join(dir, "kit.json"), "utf8")).adapterId).toBe("code-worker:run-me");

    const manifest = JSON.parse(await readFile(path.join(dir, "manifest.json"), "utf8"));
    await writeFile(path.join(dir, "kit.mjs"), `export const named = (ctx) => ({ manifest: ${JSON.stringify(manifest)}, ctxArgs: ctx.args.length });\nexport default ${JSON.stringify(manifest)};\n`);
    const viaDefault = bin(["./kit.mjs", "--json", "--allow-failed"], dir);
    expect(JSON.parse(viaDefault.out).adapterId).toBe("code-worker:run-me");
    expect(JSON.parse(viaDefault.out).result).toBeDefined(); // no file written: the result is inline
    const viaNamed = bin(["run", "./kit.mjs", "--export", "named", "--json", "--allow-failed"], dir);
    expect(JSON.parse(viaNamed.out).adapterId).toBe("code-worker:run-me");

    const text = bin(["run", "./kit.mjs", "--allow-failed", "--summary-out", "sum.json"], dir);
    expect(text.out).toMatch(/Code worker adapter kit: \w+\nAdapter: code-worker:run-me\nReady: (yes|no)\nsummary: sum\.json/);
    expect(existsSync(path.join(dir, "sum.json"))).toBe(true);
  }, 120_000);

  it("no module is a usage error, a missing export names the module and export, and an unusable export is refused", async () => {
    const dir = await scratch();
    expect(bin(["run"], dir)).toMatchObject({ code: 1, err: expect.stringContaining("Usage: omega-code-worker-adapter-kit run") });
    await writeFile(path.join(dir, "bad.mjs"), "export default { nothing: 1 };\nexport const other = 1;\n");
    expect(bin(["run", "./bad.mjs", "--export", "absent"], dir)).toMatchObject({ code: 1, err: expect.stringContaining("does not export absent") });
    expect(bin(["run", "./bad.mjs"], dir)).toMatchObject({ code: 1, err: expect.stringMatching(/must export a kit result, kit options, or delegated-worker adapter manifest/) });
  }, 120_000);

  it("a not-ready kit exits 1 unless --allow-failed, and the JSON still says it failed", async () => {
    const dir = await scratch();
    await writeFile(path.join(dir, "k.mjs"), 'export default { manifestInput: { command: "w", adapterId: "code-worker:notready" } };\n');
    const plain = bin(["run", "./k.mjs", "--json"], dir);
    const allowed = bin(["run", "./k.mjs", "--json", "--allow-failed"], dir);
    expect(JSON.parse(plain.out)).toMatchObject({ ready: false, status: "failed" });
    expect(plain.code).toBe(1);
    expect(allowed.code).toBe(0);
    expect(JSON.parse(allowed.out)).toMatchObject({ ready: false, status: "failed" });
  }, 120_000);
});

describe.skipIf(!existsSync(BIN))("omega-code-worker-adapter-kit binary", () => {
  it("exits 1 with the message on stderr for a usage error, and 0 for help", async () => {
    const [bad, help] = await Promise.all([binExit(["manifest"]), binExit(["help"])]);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("Usage: omega-code-worker-adapter-kit manifest");
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("terminal-profile");
    // Two cold starts of node dist/cli.js run together, each loading @omega/core: 3.6 s and 3.5 s on 4 vCPUs under full-suite load; 11 s is about 3x the larger.
  }, 11_000);
});

// Awaited, not spawnSync: the worker's event loop and vitest's RPC stay live while the child runs, and the test's own
// limit can fire. Resolves on "close", after the child has exited and both of its output streams have ended.
function binExit(args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], { stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (status) => resolve({ status, stdout, stderr }));
  });
}
