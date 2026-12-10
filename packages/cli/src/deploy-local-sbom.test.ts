import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deployCommand, deployHelp } from "./deploy-command.js";

// Synthetic record and SBOM files only: no Docker daemon, no network.
const NAME = "sample";
const pkg = (n: number) => ({ name: `pkg-${String(n).padStart(2, "0")}`, version: `1.0.${n}`, license: "MIT", source: "registry.npmjs.org" });
const DOC = { format: "omega-sbom/1", node: "22.0.0", runtime: Array.from({ length: 15 }, (_x, i) => pkg(i)), project: Array.from({ length: 10 }, (_x, i) => pkg(i + 15)) };
const TEXT = `${JSON.stringify(DOC)}\n`;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
let root: string, directory: string;

function revision(n: number, withSbom: boolean, text = TEXT) {
  return { revision: n, image: `omega-deploy-${NAME}:r${n}`, container: `omega-deploy-${NAME}-r${n}`, createdAt: "2026-11-01T00:00:00Z", status: n === 2 ? "live" : "replaced",
    bundleSha256: String(n).repeat(64), contentSha256: "c".repeat(64),
    ...(withSbom ? { sbom: { file: path.join(directory, `sbom-r${n}.json`), sha256: sha(text), runtimePackages: 15, projectPackages: 10 } } : {}) };
}
function record(revisions: unknown[]) {
  writeFileSync(path.join(directory, "deployment.json"), JSON.stringify({ schema: "omega-local-deployment/1", name: NAME, prefix: "omega-deploy", port: 43123,
    volume: `omega-deploy-${NAME}-data`, studio: false, current: 2, revisions }));
}
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-local-sbom-cli-")));
  directory = path.join(root, ".omega", "deploy", "local", NAME);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(directory, "sbom-r2.json"), TEXT, { mode: 0o600 });
  record([revision(1, false), revision(2, true)]);
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected network"));
});
afterEach(() => { vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }); });
function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (text: string) => { out.push(text); }, printError: (text: string) => { err.push(text); }, env: {} } };
}
const flags = () => ["--local-docker", "--project", root, "--name", NAME];

describe("omega deploy sbom --local-docker", () => {
  it("LSB-01 prints the recorded summary for the current revision and the first 20 components", async () => {
    const run = capture();
    expect(await deployCommand(["sbom", ...flags()], run.io)).toBe(0);
    expect(run.out[0]).toBe("sample revision 2 SBOM: omega-sbom/1, 25 components (15 runtime, 10 project); node 22.0.0.");
    expect(run.out).toHaveLength(1 + 20 + 1);
    expect(run.out[1]).toBe("  pkg-00  1.0.0");
    expect(run.out.at(-1)).toBe("  … and 5 more; --json or --out <new file> lists all.");
  });

  it("LSB-02 --json prints the whole document", async () => {
    const run = capture();
    expect(await deployCommand(["sbom", ...flags(), "--json"], run.io)).toBe(0);
    expect(JSON.parse(run.out.join("\n"))).toEqual(DOC);
  });

  it("LSB-03 --revision reads that revision", async () => {
    writeFileSync(path.join(directory, "sbom-r1.json"), TEXT);
    record([revision(1, true), revision(2, true)]);
    const run = capture();
    expect(await deployCommand(["sbom", ...flags(), "--revision", "1"], run.io)).toBe(0);
    expect(run.out[0]).toContain("revision 1 SBOM");
  });

  it("LSB-04 a revision without an SBOM says so and exits 1", async () => {
    const run = capture();
    expect(await deployCommand(["sbom", ...flags(), "--revision", "1"], run.io)).toBe(1);
    expect(run.err.join("\n")).toMatch(/Revision 1 of sample has no recorded SBOM/u);
  });

  it("LSB-05 --out writes a new 0600 file and refuses an existing one or a symlink", async () => {
    const target = path.join(root, "out.json"), run = capture();
    expect(await deployCommand(["sbom", ...flags(), "--out", target], run.io)).toBe(0);
    expect(readFileSync(target, "utf8")).toBe(TEXT);
    expect(statSync(target).mode & 0o777).toBe(0o600);
    const again = capture();
    expect(await deployCommand(["sbom", ...flags(), "--out", target], again.io)).toBe(1);
    expect(again.err.join("\n")).toMatch(/already exists/u);
    const link = path.join(root, "link.json");
    symlinkSync(path.join(root, "nowhere"), link);
    const linked = capture();
    expect(await deployCommand(["sbom", ...flags(), "--out", link], linked.io)).toBe(1);
    expect(linked.err.join("\n")).toMatch(/already exists/u);
    expect(existsSync(path.join(root, "nowhere"))).toBe(false);
  });

  it("LSB-06 --json with --out is a usage error", async () => {
    const run = capture();
    expect(await deployCommand(["sbom", ...flags(), "--json", "--out", path.join(root, "x.json")], run.io)).toBe(1);
    expect(run.err.join("\n")).toMatch(/not both/u);
  });

  it("LSB-07 a missing deployment says so and exits 1", async () => {
    const run = capture();
    expect(await deployCommand(["sbom", "--local-docker", "--project", root, "--name", "absent"], run.io)).toBe(1);
    expect(run.err.join("\n")).toContain("No local Docker deployment named absent");
  });

  it("LSB-08 vulnerabilities --local-docker is no longer refused: it reads the recorded SBOM (replaces the old refusal pin)", async () => {
    vi.mocked(globalThis.fetch).mockResolvedValue(new Response(JSON.stringify({ results: Array.from({ length: 25 }, () => ({})) })));
    const run = capture();
    expect(await deployCommand(["vulnerabilities", ...flags()], run.io)).toBe(0);
    expect(run.err).toEqual([]);
    expect(run.out[0]).toContain("sample revision 2: 0 findings");
  });

  it("LSB-09 help lists the local form", () => {
    expect(deployHelp()).toContain("omega deploy sbom --local-docker [--project <dir>] [--name <name>] [--env-name <env>] [--revision <n>] [--json | --out <new file>]");
  });
});
