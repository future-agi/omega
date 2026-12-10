import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deployCommand, deployHelp, parseDeployArgs } from "./deploy-command.js";
import { OPTION_SOURCES } from "./help-option-sources-data.js";

// The node:fs import boundary is the fault seam for a failed --out write: once armed, the next writeSync writes a few
// bytes and then fails as a full disk would, leaving a truncated file. Every other call reaches the real filesystem.
const writeFault = vi.hoisted(() => ({ armed: false }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const writeSync = new Proxy(actual.writeSync, {
    apply(target, receiver, args: unknown[]) {
      if (!writeFault.armed) return Reflect.apply(target, receiver, args) as unknown;
      writeFault.armed = false;
      const [fd, buffer] = args as [number, Buffer];
      actual.writeSync(fd, buffer, 0, 8);
      throw Object.assign(new Error("injected write failure"), { code: "ENOSPC" });
    }
  });
  return { ...actual, default: { ...actual, writeSync }, writeSync };
});

// Loopback EE control-plane fetch fixture (getWorkspaceDeployment, getWorkspaceDeploymentRevisionSbom,
// getWorkspaceDeploymentRevisionVulnerabilities): no daemon, Docker or external network.
const BASE = "http://127.0.0.1:43124/omega";
const ID = "dep-0123456789abcdef";
const directories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  writeFault.armed = false;
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function cyclonedx(components = 3, token = ""): Record<string, unknown> {
  return {
    bomFormat: "CycloneDX", specVersion: "1.5", version: 1, serialNumber: "urn:uuid:0123abcd-0123-5abc-8def-0123456789ab",
    metadata: { properties: [{ name: "omega:os-inventory", value: "collected" }], ...(token === "" ? {} : { note: `leaked ${token}` }) },
    components: Array.from({ length: components }, (_, index) => ({ type: "library", name: `pkg-${index}`, version: `1.0.${index}`, "bom-ref": `ref-${index}` }))
  };
}

function report(): Record<string, unknown> {
  return {
    schemaVersion: "omega-workspace-deployments/v1", format: "omega-vulns/1",
    mirror: { source: "osv.dev npm export", date: "2026-11-17", sha256: "a".repeat(64), ageDays: 1, stale: false },
    scanned: { runtime: 10, project: 20, unparsed: 0 },
    findings: [
      { id: "GHSA-low-0001", aliases: [], package: "left-pad", version: "1.0.0", layer: "project", severity: "LOW", fixed: "1.0.1", summary: null },
      { id: "GHSA-crit-0001", aliases: ["CVE-2026-0001"], package: "lodash", version: "4.17.0", layer: "runtime", severity: "CRITICAL", fixed: null, summary: null },
      { id: "GHSA-mod-0001", aliases: [], package: "minimist", version: "0.0.8", layer: "project", severity: "MODERATE", fixed: "1.2.6", summary: null }
    ],
    os: {
      os: { id: "debian", versionId: "12" },
      findings: [{ id: "DSA-0001", aliases: [], ecosystem: "Debian:12", package: "libssl3", version: "3.0.1", source: "openssl", matchedOn: "source", severity: "HIGH", fixed: "3.0.2", summary: null }],
      scanned: 100, skipped: 0, skippedBy: { unknownEcosystem: 0, notCollected: 0, unparsedVersion: 0 },
      mirrors: [{ ecosystem: "Debian", status: "loaded", source: "osv.dev", date: "2026-11-17", sha256: "b".repeat(64) }]
    }
  };
}

function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} } };
}

async function remote(action: "sbom" | "vulnerabilities", extra: readonly string[] = []) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-deploy-sbom-"));
  directories.push(dir);
  const file = path.join(dir, "token"), token = randomUUID();
  await writeFile(file, `${token}\n`, { mode: 0o600 });
  return { dir, token, file, args: [action, "--control-plane", BASE, "--token-file", file, "--name", "sample", ...extra] };
}

interface Stub { sbom?: () => Response; vulns?: () => Response; live?: number | null }
function reply(value: unknown, status = 200, type = "application/json"): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": type } });
}
function stub(options: Stub = {}) {
  const requests: { url: URL; init: RequestInit | undefined }[] = [];
  const live = Object.hasOwn(options, "live") ? options.live! : 2;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input)); requests.push({ url, init });
    if (url.origin !== new URL(BASE).origin) throw new Error("Unexpected fixture origin");
    const root = `${new URL(BASE).pathname}/workspace/deployments`;
    const summary = { id: ID, name: "sample", revision: 2, status: "live", url: null, studioUrl: null, message: null, liveRevision: live };
    if (url.pathname === root) return reply({ deployments: [summary] });
    if (url.pathname === `${root}/${ID}`) return reply({ ...summary, revisions: [{ revision: 1, status: "superseded" }, { revision: 2, status: live === null ? "failed" : "live" }] });
    const match = /^\/omega\/workspace\/deployments\/dep-0123456789abcdef\/revisions\/(\d+)\/(sbom|vulnerabilities)$/.exec(url.pathname);
    if (match?.[2] === "sbom") return (options.sbom ?? (() => reply(cyclonedx(), 200, "application/vnd.cyclonedx+json; version=1.5")))();
    if (match?.[2] === "vulnerabilities") return (options.vulns ?? (() => reply(report())))();
    throw new Error("Unexpected fixture path");
  });
  return requests;
}
const paths = (requests: ReturnType<typeof stub>) => requests.map((request) => request.url.pathname.replace("/omega/workspace/deployments", ""));

describe("omega deploy sbom", () => {
  it("documents the action, its options and its help-option rows", () => {
    expect(deployHelp()).toContain("omega deploy sbom --control-plane <url> --token-file <path> --name <name> [--revision <n>] [--json | --out <new file>]");
    expect(deployHelp()).toContain("omega deploy vulnerabilities --control-plane <url> --token-file <path> --name <name> [--revision <n>] [--severity <min>] [--json]");
    expect(deployHelp()).toContain("--severity <min>");
    expect(OPTION_SOURCES.some((row) => row.options.includes("--severity") && row.families?.includes("deploy") === true)).toBe(true);
    // One --out row serves every deploy command that writes a file: it must not describe them all as a JSONL export.
    const out = OPTION_SOURCES.filter((row) => row.options.includes("--out") && row.families?.includes("deploy") === true);
    expect(out).toHaveLength(1);
    expect(out[0]?.authored).toContain("bundle: ");
    expect(out[0]?.authored).toContain("sbom: a new 0600 JSON file");
    expect(out[0]?.authored).not.toContain("a new JSONL export file;");
  });

  it("refuses bad input before any request", async () => {
    expect(() => parseDeployArgs(["sbom", "--control-plane", BASE, "--token-file", "/fixed/token"])).toThrow("--name <name>");
    // sbom --local-docker reads the revision's kept SBOM; vulnerabilities --local-docker looks that SBOM up in OSV.
    expect(parseDeployArgs(["sbom", "--local-docker"])).toMatchObject({ action: "sbom", target: "local-docker" });
    expect(parseDeployArgs(["vulnerabilities", "--local-docker"])).toMatchObject({ action: "vulnerabilities", target: "local-docker" });
    expect(() => parseDeployArgs(["sbom", "--control-plane", BASE, "--token-file", "/fixed/token", "--name", "sample", "--revision", "0"])).toThrow("--revision");
    expect(() => parseDeployArgs(["sbom", "--control-plane", BASE, "--token-file", "/fixed/token", "--name", "sample", "--json", "--out", "/tmp/x.json"])).toThrow("--json or --out");
    expect(() => parseDeployArgs(["sbom", "--control-plane", BASE, "--token-file", "/fixed/token", "--name", "sample", "--severity", "high"])).toThrow("--severity");
    expect(() => parseDeployArgs(["sbom", "--control-plane", BASE, "--token-file", "/fixed/token", "--name", "sample", "--build"])).toThrow("logs");
  });

  it.each([["sbom", "0"], ["sbom", "abc"], ["vulnerabilities", "1.5"]] as const)("exits 2, a usage error, for %s --revision %s before any request", async (action, value) => {
    const requests = stub(), run = capture(), input = await remote(action, ["--revision", value]);
    expect(await deployCommand(input.args, run.io)).toBe(2);
    expect(requests).toHaveLength(0);
    expect(run.err.join("\n")).toContain("--revision must be a safe integer");
  });

  it("defaults to the live revision read from the deployment, and prints a cut summary", async () => {
    const requests = stub({ sbom: () => reply(cyclonedx(25)) }), run = capture(), input = await remote("sbom");
    expect(await deployCommand(input.args, run.io)).toBe(0);
    expect(paths(requests)).toEqual(["", `/${ID}`, `/${ID}/revisions/2/sbom`]);
    for (const request of requests) {
      expect(request.init?.method).toBe("GET");
      expect(new Headers(request.init?.headers).get("idempotency-key")).toBeNull();
    }
    const text = run.out.join("\n");
    expect(text).toContain("sample revision 2 SBOM: CycloneDX 1.5, 25 components; OS packages: collected.");
    expect(text).toContain("pkg-0  1.0.0");
    expect(text).toContain("pkg-19  1.0.19");
    expect(text).not.toContain("pkg-20 ");
    expect(text).toContain("5 more");
    expect(run.err).toEqual([]);
  });

  it("uses --revision without reading the deployment", async () => {
    const requests = stub(), run = capture(), input = await remote("sbom", ["--revision", "1"]);
    expect(await deployCommand(input.args, run.io)).toBe(0);
    expect(paths(requests)).toEqual(["", `/${ID}/revisions/1/sbom`]);
  });

  it("cuts a long component name for display", async () => {
    const long = { ...cyclonedx(1), components: [{ type: "library", name: `n${"x".repeat(300)}`, version: "1", "bom-ref": "r" }] };
    stub({ sbom: () => reply(long) });
    const run = capture(), input = await remote("sbom");
    expect(await deployCommand(input.args, run.io)).toBe(0);
    const line = run.out.find((item) => item.includes("nxxx"))!;
    expect(line.length).toBeLessThan(200);
    expect(line).toContain("…");
  });

  it("--json prints the whole document with the token masked", async () => {
    const run = capture(), input = await remote("sbom", ["--json"]);
    stub({ sbom: () => reply(cyclonedx(3, input.token)) });
    expect(await deployCommand(input.args, run.io)).toBe(0);
    const text = run.out.join("\n");
    expect(text).not.toContain(input.token);
    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect(parsed.bomFormat).toBe("CycloneDX");
    expect((parsed.components as unknown[]).length).toBe(3);
    expect((parsed.metadata as Record<string, unknown>).note).toContain("[redacted]");
  });

  it("--out writes a new 0600 file with the masked document", async () => {
    const run = capture(), input = await remote("sbom", []);
    const out = path.join(input.dir, "sbom.json");
    stub({ sbom: () => reply(cyclonedx(3, input.token)) });
    expect(await deployCommand([...input.args, "--out", out], run.io)).toBe(0);
    const stats = await lstat(out);
    expect(stats.mode & 0o777).toBe(0o600);
    const written = await readFile(out, "utf8");
    expect(written).not.toContain(input.token);
    expect((JSON.parse(written) as Record<string, unknown>).bomFormat).toBe("CycloneDX");
    expect(run.out.join("\n")).toContain(`Wrote ${out}`);
  });

  it("masks the token when the SBOM carries it as an object key (--json and --out)", async () => {
    const run = capture(), input = await remote("sbom", ["--json"]);
    const keyed = () => reply({ ...cyclonedx(1), metadata: { [input.token]: "x", properties: [] } });
    stub({ sbom: keyed });
    expect(await deployCommand(input.args, run.io)).toBe(0);
    expect(run.out.join("\n")).not.toContain(input.token);
    const out = path.join(input.dir, "keyed.json"), second = capture();
    expect(await deployCommand([...input.args.filter((arg) => arg !== "--json"), "--out", out], second.io)).toBe(0);
    expect(await readFile(out, "utf8")).not.toContain(input.token);
  });

  it("keeps both values when two keys mask to the same text, and says so once (--json, --out and human)", async () => {
    const NOTE = /^Note: 1 SBOM key\(s\) masked to the same text; numbered " \(2\)", " \(3\)" … to keep each\.$/;
    const input = await remote("sbom", ["--json"]);
    const colliding = () => reply({ ...cyclonedx(1), metadata: { "[redacted]": "first", [input.token]: "second", properties: [] } });
    const check = (document: Record<string, unknown>) => {
      const metadata = document.metadata as Record<string, unknown>;
      expect(metadata["[redacted]"]).toBe("first");
      expect(metadata["[redacted] (2)"]).toBe("second");
    };
    stub({ sbom: colliding });
    const json = capture();
    expect(await deployCommand(input.args, json.io)).toBe(0);
    check(JSON.parse(json.out.join("\n")) as Record<string, unknown>);
    expect(json.err.filter((line) => NOTE.test(line))).toHaveLength(1);
    const out = path.join(input.dir, "collide.json"), file = capture();
    expect(await deployCommand([...input.args.filter((arg) => arg !== "--json"), "--out", out], file.io)).toBe(0);
    check(JSON.parse(await readFile(out, "utf8")) as Record<string, unknown>);
    expect(file.err.filter((line) => NOTE.test(line))).toHaveLength(1);
    const human = capture();
    expect(await deployCommand(input.args.filter((arg) => arg !== "--json"), human.io)).toBe(0);
    expect(human.err.filter((line) => NOTE.test(line))).toHaveLength(1);
    for (const text of [...json.out, ...json.err, ...file.out, ...file.err, ...human.out, ...human.err, await readFile(out, "utf8")]) expect(text).not.toContain(input.token);
  });

  it("prints no collision note when no keys collide", async () => {
    const run = capture(), input = await remote("sbom", ["--json"]);
    stub({ sbom: () => reply(cyclonedx(2)) });
    expect(await deployCommand(input.args, run.io)).toBe(0);
    expect(run.err.join("\n")).not.toContain("masked to the same text");
  });

  it("masks the token before a display cut, so no token start is left behind", async () => {
    const run = capture(), input = await remote("sbom");
    stub({ sbom: () => reply({ ...cyclonedx(1), components: [{ type: "library", name: `${"a".repeat(75)}${input.token}`, version: "1", "bom-ref": "r" }] }) });
    expect(await deployCommand(input.args, run.io)).toBe(0);
    expect(run.out.join("\n")).not.toContain(input.token.slice(0, 5));
  });

  it("--out refuses a missing folder before any request", async () => {
    const requests = stub(), run = capture(), input = await remote("sbom");
    expect(await deployCommand([...input.args, "--out", path.join(input.dir, "missing", "sbom.json")], run.io)).toBe(1);
    expect(requests).toHaveLength(0);
    expect(run.err.join("\n")).toContain("does not exist");
  });

  it("--out refuses an existing file before any request", async () => {
    const requests = stub(), run = capture(), input = await remote("sbom");
    const out = path.join(input.dir, "exists.json");
    await writeFile(out, "keep");
    expect(await deployCommand([...input.args, "--out", out], run.io)).toBe(1);
    expect(requests).toHaveLength(0);
    expect(await readFile(out, "utf8")).toBe("keep");
    expect(run.err.join("\n")).toContain("--out");
  });

  it("--out accepts a folder reached through a symlink (as macOS /tmp is), but still refuses a symlink as the file", async () => {
    stub();
    const run = capture(), input = await remote("sbom");
    const real = path.join(input.dir, "real"), link = path.join(input.dir, "link");
    await mkdir(real);
    await symlink(real, link, "dir");
    expect(await deployCommand([...input.args, "--out", path.join(link, "sbom.json")], run.io)).toBe(0);
    expect(run.err).toEqual([]);
    expect((await lstat(path.join(real, "sbom.json"))).isFile()).toBe(true);
    const target = path.join(real, "target.json"), linked = path.join(input.dir, "linked.json");
    await symlink(target, linked);
    const second = capture();
    expect(await deployCommand([...input.args, "--out", linked], second.io)).toBe(1);
    await expect(lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
    expect(second.err.join("\n")).toContain("already exists");
  });

  it("--out removes its partial file when the write fails, so a retry can use the same path", async () => {
    stub();
    const run = capture(), input = await remote("sbom");
    const out = path.join(input.dir, "partial.json");
    writeFault.armed = true;
    expect(await deployCommand([...input.args, "--out", out], run.io)).toBe(1);
    expect(writeFault.armed).toBe(false);
    await expect(lstat(out)).rejects.toMatchObject({ code: "ENOENT" });
    expect(run.err.join("\n")).toContain("ENOSPC");
    expect(run.err.join("\n")).toContain("the partial file was removed");
    const retry = capture();
    expect(await deployCommand([...input.args, "--out", out], retry.io)).toBe(0);
    expect((JSON.parse(await readFile(out, "utf8")) as Record<string, unknown>).bomFormat).toBe("CycloneDX");
  });

  it("refuses when no revision is live and none is given", async () => {
    const requests = stub({ live: null }), run = capture(), input = await remote("sbom");
    expect(await deployCommand(input.args, run.io)).toBe(1);
    expect(paths(requests)).toEqual(["", `/${ID}`]);
    expect(run.err.join("\n")).toContain("--revision");
  });

  it("exits 1 with the server's code when the revision has no SBOM (404), sent once", async () => {
    const requests = stub({ sbom: () => reply({ error: { code: "not_found", message: "no sbom" } }, 404) });
    const run = capture(), input = await remote("sbom", ["--revision", "1"]);
    expect(await deployCommand(input.args, run.io)).toBe(1);
    expect(requests.filter((request) => request.url.pathname.endsWith("/sbom"))).toHaveLength(1);
    expect(run.err.join("\n")).toContain("not_found");
    expect(run.err.join("\n")).toContain("the revision has no SBOM, its image is no longer on this control plane");
  });

  it("exits 1 with invalid response for a bad shape", async () => {
    stub({ sbom: () => reply({ bomFormat: "SPDX" }) });
    const run = capture(), input = await remote("sbom", ["--revision", "1"]);
    expect(await deployCommand(input.args, run.io)).toBe(1);
    expect(run.err.join("\n")).toContain("invalid");
  });
});

describe("omega deploy vulnerabilities", () => {
  it("prints a table sorted by severity, npm and OS findings together, and exits 0 even with critical findings", async () => {
    const requests = stub(), run = capture(), input = await remote("vulnerabilities");
    expect(await deployCommand(input.args, run.io)).toBe(0);
    expect(paths(requests)).toEqual(["", `/${ID}`, `/${ID}/revisions/2/vulnerabilities`]);
    const text = run.out.join("\n");
    expect(text).toMatch(/ID\s+SEVERITY\s+PACKAGE\s+INSTALLED\s+FIXED/);
    const order = ["GHSA-crit-0001", "DSA-0001", "GHSA-mod-0001", "GHSA-low-0001"].map((id) => text.indexOf(id));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    const critical = run.out.find((line) => line.includes("GHSA-crit-0001"))!;
    expect(critical).toMatch(/CRITICAL\s+lodash\s+4\.17\.0\s+-/);
    expect(run.out.find((line) => line.includes("DSA-0001"))).toMatch(/HIGH\s+\S*libssl3\s+3\.0\.1\s+3\.0\.2/);
    expect(text).toContain("2026-11-17");
  });

  it("--severity filters client-side by the contract scale, case-insensitively", async () => {
    stub();
    const run = capture(), input = await remote("vulnerabilities", ["--severity", "high", "--revision", "2"]);
    expect(await deployCommand(input.args, run.io)).toBe(0);
    const text = run.out.join("\n");
    expect(text).toContain("GHSA-crit-0001");
    expect(text).toContain("DSA-0001");
    expect(text).not.toContain("GHSA-mod-0001");
    expect(text).not.toContain("GHSA-low-0001");
  });

  it("refuses an unknown --severity, and --out, before any request", async () => {
    const requests = stub();
    expect(() => parseDeployArgs(["vulnerabilities", "--control-plane", BASE, "--token-file", "/fixed/token", "--name", "sample", "--severity", "severe"])).toThrow("CRITICAL, HIGH, MODERATE, LOW or UNKNOWN");
    expect(() => parseDeployArgs(["vulnerabilities", "--control-plane", BASE, "--token-file", "/fixed/token", "--name", "sample", "--out", "/tmp/v.json"])).toThrow("--out");
    const run = capture(), input = await remote("vulnerabilities", ["--severity", "nope"]);
    expect(await deployCommand(input.args, run.io)).toBe(2);
    expect(requests).toHaveLength(0);
    expect(run.err.join("\n")).toContain("CRITICAL, HIGH, MODERATE, LOW or UNKNOWN");
  });

  it("--json prints the validated report with filtered, sorted findings", async () => {
    stub();
    const run = capture(), input = await remote("vulnerabilities", ["--json", "--severity", "MODERATE"]);
    expect(await deployCommand(input.args, run.io)).toBe(0);
    const parsed = JSON.parse(run.out.join("\n")) as { revision: number; severity: string; findings: { id: string }[]; os: { findings: { id: string }[] } };
    expect(parsed.revision).toBe(2);
    expect(parsed.severity).toBe("MODERATE");
    expect(parsed.findings.map((item) => item.id)).toEqual(["GHSA-crit-0001", "GHSA-mod-0001"]);
    expect(parsed.os.findings.map((item) => item.id)).toEqual(["DSA-0001"]);
  });

  it("says when there are no findings at or above the threshold and when the OS section is missing", async () => {
    stub({ vulns: () => reply({ ...report(), findings: [], os: null }) });
    const run = capture(), input = await remote("vulnerabilities");
    expect(await deployCommand(input.args, run.io)).toBe(0);
    const text = run.out.join("\n");
    expect(text).toContain("No findings");
    expect(text).toContain("OS packages: not reported");
  });

  it("exits 1 with the server's code when vulnerability data is not configured (409)", async () => {
    stub({ vulns: () => reply({ error: { code: "validation", message: "not configured" } }, 409) });
    const run = capture(), input = await remote("vulnerabilities", ["--revision", "2"]);
    expect(await deployCommand(input.args, run.io)).toBe(1);
    expect(run.err.join("\n")).toContain("validation");
    expect(run.err.join("\n")).toContain("vulnerability data is not configured on this control plane");
    expect(run.err.join("\n")).not.toContain("read it again and retry");
  });

  it("exits 1 with the server's code for a revision with no scan (404)", async () => {
    stub({ vulns: () => reply({ error: { code: "not_found", message: "none" } }, 404) });
    const run = capture(), input = await remote("vulnerabilities", ["--revision", "2"]);
    expect(await deployCommand(input.args, run.io)).toBe(1);
    expect(run.err.join("\n")).toContain("not_found");
    expect(run.err.join("\n")).toContain("no such deployment or revision in this workspace, or the revision has no vulnerability report (no SBOM to scan), or its image is no longer on this control plane");
  });

  it("exits 1 with invalid response for a bad shape", async () => {
    stub({ vulns: () => reply({ ...report(), format: "other" }) });
    const run = capture(), input = await remote("vulnerabilities", ["--revision", "2"]);
    expect(await deployCommand(input.args, run.io)).toBe(1);
    expect(run.err.join("\n")).toContain("invalid");
  });

  it("masks the token before cutting a table cell", async () => {
    const run = capture(), input = await remote("vulnerabilities");
    stub({ vulns: () => reply({ ...report(), findings: [{ id: "GHSA-x", aliases: [], package: `${"p".repeat(55)}${input.token}`, version: "1", layer: "project", severity: "LOW", fixed: null, summary: null }] }) });
    expect(await deployCommand(input.args, run.io)).toBe(0);
    expect(run.out.join("\n")).not.toContain(input.token.slice(0, 5));
  });

  it("never prints the token", async () => {
    const run = capture(), input = await remote("vulnerabilities");
    stub({ vulns: () => reply({ ...report(), findings: [{ id: "GHSA-x", aliases: [], package: `p-${input.token}`, version: "1", layer: "project", severity: "LOW", fixed: null, summary: null }] }) });
    expect(await deployCommand(input.args, run.io)).toBe(0);
    expect([...run.out, ...run.err].join("\n")).not.toContain(input.token);
  });
});
