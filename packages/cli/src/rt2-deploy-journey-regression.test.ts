/**
 * Wave-2 Red-Team Permanent Adversarial Regression Suite (`@omega/cli` & `@omega/agent-server` deploy journey)
 * Covers: DJ-001, DJ-002, DJ-101, DJ-102, and DJ-108.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { bundleProject, BundleError } from "@omega/agent-server";
import { deployCommand, parseEnvFile } from "./deploy-command.js";
import { runDeployPreflight } from "./deploy-preflight.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string, files: Record<string, string> = {}): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  return dir;
}

function captureIo(env: NodeJS.ProcessEnv = {}) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      print: (line: string) => out.push(line),
      printError: (line: string) => err.push(line),
      env
    }
  };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("DJ-001: --canary, --promote, and --rollback hit the real control plane & fail closed without auth", () => {
  let cpUrl = "";
  let closeServer: () => Promise<void>;
  const calls: Array<{ method: string; path: string; auth?: string; body?: unknown }> = [];

  beforeAll(async () => {
    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      const method = req.method ?? "GET";
      const raw = await readBody(req);
      const body = raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
      calls.push({ method, path: u.pathname, ...(req.headers.authorization !== undefined ? { auth: req.headers.authorization } : {}), ...(body !== undefined ? { body } : {}) });

      const send = (status: number, payload: unknown): void => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(payload));
      };

      if (req.headers.authorization !== "Bearer cp-secret-token") {
        return send(401, { error: "unauthorized" });
      }
      if (method === "GET" && u.pathname === "/workspace/deployments") {
        return send(200, { deployments: [{ id: "dep_canary_1", name: "test-app", revision: 2, liveRevision: 2 }] });
      }
      if (method === "POST" && u.pathname === "/workspace/deployments/dep_canary_1/canary") {
        return send(201, { canary: { status: "active", stableRevision: body?.["stableRevision"], canaryRevision: body?.["canaryRevision"], trafficPercent: body?.["initialPercent"] } });
      }
      if (method === "POST" && u.pathname === "/workspace/deployments/dep_canary_1/canary/promote") {
        return send(200, { canary: { status: "promoted", trafficPercent: body?.["percent"] ?? 100 } });
      }
      if (method === "POST" && u.pathname === "/workspace/deployments/dep_canary_1/canary/rollback") {
        return send(200, { canary: { status: "rolled_back", activeServingRevision: 2 } });
      }
      return send(404, { error: "not_found" });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cpUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    closeServer = () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  });

  afterAll(async () => {
    await closeServer();
  });

  it("refuses --canary and --promote with non-zero exit when control-plane token or URL is missing (NEVER exits 0 as local no-op)", async () => {
    const r1 = captureIo({});
    expect(await deployCommand(["--canary", "10", "--control-plane", cpUrl, "--name", "test-app"], r1.io)).toBe(1);
    expect(r1.err.join("\n")).not.toContain("Deploy preflight");

    const r2 = captureIo({});
    expect(await deployCommand(["--promote", "--control-plane", cpUrl, "--name", "test-app"], r2.io)).toBe(1);
    expect(r2.err.join("\n")).not.toContain("Deploy preflight");

    const r3 = captureIo({});
    expect(await deployCommand(["--promote", "--name", "test-app"], r3.io)).toBe(1);
  });

  it("wires --canary, --promote, and canary --rollback directly to the control-plane APIs", async () => {
    const tokenDir = makeTempDir("dj001-tok-", { "token.txt": "cp-secret-token\n" });
    const tokenFile = path.join(tokenDir, "token.txt");
    calls.length = 0;

    // 1. --canary 10
    const canaryRun = captureIo({});
    const canaryExit = await deployCommand(
      ["--canary", "10", "--control-plane", cpUrl, "--token-file", tokenFile, "--name", "test-app", "--json"],
      canaryRun.io
    );
    expect(canaryExit).toBe(0);
    expect(calls.some((c) => c.method === "POST" && c.path === "/workspace/deployments/dep_canary_1/canary")).toBe(true);
    const canaryOut = JSON.parse(canaryRun.out.join("\n")) as { mode: string; canary: { trafficPercent: number } };
    expect(canaryOut.mode).toBe("canary");
    expect(canaryOut.canary.trafficPercent).toBe(10);

    // 2. --promote
    const promoteRun = captureIo({});
    const promoteExit = await deployCommand(
      ["--promote", "--control-plane", cpUrl, "--token-file", tokenFile, "--name", "test-app", "--json"],
      promoteRun.io
    );
    expect(promoteExit).toBe(0);
    expect(calls.some((c) => c.method === "POST" && c.path === "/workspace/deployments/dep_canary_1/canary/promote")).toBe(true);

    // 3. canary --rollback
    const rbRun = captureIo({});
    const rbExit = await deployCommand(
      ["--rollback", "--control-plane", cpUrl, "--token-file", tokenFile, "--name", "test-app", "--reason", "high-latency", "--json"],
      rbRun.io
    );
    expect(rbExit).toBe(0);
    expect(calls.some((c) => c.method === "POST" && c.path === "/workspace/deployments/dep_canary_1/canary/rollback")).toBe(true);
    // Token never leaks in stdout or stderr
    expect(canaryRun.out.join("\n") + promoteRun.out.join("\n") + rbRun.out.join("\n")).not.toContain("cp-secret-token");
  });
});

describe("DJ-002 & DJ-102: Canonical Bundler/Preflight Exclusion Parity & Python .venv Symlink Resilience", () => {
  it("DJ-002: bundleProject never ships secret-bearing dist/, .next/, coverage/, __pycache__/, .venv/, venv/, .pytest_cache/", () => {
    const fakeStripe = ["sk", "live", "TESTFAKE0123456789ABCDEF"].join("_");
    const dir = makeTempDir("dj002-", {
      "omega.studio.json": JSON.stringify({ name: "app", entries: [{ id: "main", kind: "agent", module: "./agent.js", export: "run" }] }),
      "agent.js": "export const run = () => 'ok';\n",
      "dist/leaked.js": `export const STRIPE = "${fakeStripe}";\n`,
      ".next/server.js": `export const STRIPE = "${fakeStripe}";\n`,
      "coverage/report.js": `export const STRIPE = "${fakeStripe}";\n`,
      "__pycache__/mod.pyc": fakeStripe,
      ".venv/secret.py": `K = "${fakeStripe}"\n`,
      "venv/secret.py": `K = "${fakeStripe}"\n`,
      ".pytest_cache/cache.txt": fakeStripe
    });

    const preflight = runDeployPreflight({ projectDir: dir });
    expect(preflight.ok).toBe(true);
    expect(preflight.secretScan.passed).toBe(true);

    const bundle = bundleProject(dir);
    const bundledPaths = bundle.files.map((f) => f.path);
    expect(bundledPaths).toEqual(["agent.js", "omega.studio.json"]);
    for (const excludedDir of ["dist/", ".next/", "coverage/", "__pycache__/", ".venv/", "venv/", ".pytest_cache/"]) {
      expect(bundle.excluded.some((e) => e.path === excludedDir), excludedDir).toBe(true);
    }
  });

  it("DJ-102: Python/LangGraph project with broken .venv symlinks & venv/ bundles cleanly while still refusing real project symlinks", () => {
    const dir = makeTempDir("dj102-", {
      "langgraph.json": JSON.stringify({ graphs: { agent: "./agent.py:graph" } }),
      "agent.py": "graph = object()\n",
      "venv/lib/blob.bin": "x".repeat(4096),
      "__pycache__/agent.cpython-312.pyc": "bytecode",
      ".pytest_cache/README.md": "cache"
    });
    mkdirSync(path.join(dir, ".venv", "bin"), { recursive: true });
    // Broken symlink inside .venv/ (common on macOS/Linux Python virtualenvs)
    symlinkSync("/nonexistent/bin/python3", path.join(dir, ".venv", "bin", "python"));

    const bundle = bundleProject(dir);
    expect(bundle.files.map((f) => f.path)).toEqual(["agent.py", "langgraph.json"]);
    expect(bundle.excluded.some((e) => e.path === ".venv/" && e.reason === "dependencies")).toBe(true);
    expect(bundle.excluded.some((e) => e.path === "venv/" && e.reason === "dependencies")).toBe(true);

    // Real project symlink outside excluded directories is STILL refused
    symlinkSync("/etc/hosts", path.join(dir, "bad-link.txt"));
    expect(() => bundleProject(dir)).toThrow(BundleError);
  });
});

describe("DJ-101: --dry-run Validates Manifests, Entrypoints, Flags, and Positional Project Paths", () => {
  it("fails closed on syntax-broken JSON, missing entrypoints, invalid --region/--port/--tier, and honors positional dir", async () => {
    // 1. Broken JSON manifest -> exit 1 (ok: false)
    const brokenDir = makeTempDir("dj101-broken-", { "omega.studio.json": "{{{ broken json" });
    const brokenRun = captureIo({});
    expect(await deployCommand(["--dry-run", "--project", brokenDir, "--json"], brokenRun.io)).toBe(1);
    expect((JSON.parse(brokenRun.out.join("\n")) as { ok: boolean }).ok).toBe(false);

    // 2. package.json without entrypoint -> exit 1 (ok: false)
    const noEntryDir = makeTempDir("dj101-noentry-", { "package.json": JSON.stringify({ name: "no-entry-app" }) });
    const noEntryRun = captureIo({});
    expect(await deployCommand(["--dry-run", "--project", noEntryDir, "--json"], noEntryRun.io)).toBe(1);
    expect((JSON.parse(noEntryRun.out.join("\n")) as { ok: boolean }).ok).toBe(false);

    // 3. Valid project passed as positional directory argument -> exit 0 (ok: true)
    const validDir = makeTempDir("dj101-valid-", {
      "omega.studio.json": JSON.stringify({ name: "pos-app", entries: [{ id: "main", kind: "agent", module: "./index.js", export: "run" }] }),
      "index.js": "export const run = () => 'ok';\n"
    });
    const posRun = captureIo({});
    expect(await deployCommand([validDir, "--dry-run", "--json"], posRun.io)).toBe(0);
    const posReport = JSON.parse(posRun.out.join("\n")) as { ok: boolean; projectDir: string };
    expect(posReport.ok).toBe(true);
    expect(posReport.projectDir).toBe(validDir);

    // 4. Invalid flags (--region mars-1, --port 999999, --tier nuclear) -> non-zero exit (2)
    const badRegion = captureIo({});
    expect(await deployCommand(["--dry-run", "--project", validDir, "--region", "mars-1", "--json"], badRegion.io)).toBe(2);

    const badPort = captureIo({});
    expect(await deployCommand(["--dry-run", "--project", validDir, "--port", "999999", "--json"], badPort.io)).toBe(2);

    const badTier = captureIo({});
    expect(await deployCommand(["--dry-run", "--project", validDir, "--tier", "nuclear", "--json"], badTier.io)).toBe(2);
  });
});

describe("DJ-108: parseEnvFile Multiline Double-Quoted PEM Support", () => {
  it("parses multiline double-quoted PEM values cleanly alongside single-line and unquoted vars", () => {
    const header = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");
    const footer = ["-----END", "PRIVATE KEY-----"].join(" ");
    const pemLines = [
      header,
      "body-line-one-placeholder-value",
      "ABCD",
      footer
    ];
    const dotenv = [
      "# comment",
      "PLAIN=hello",
      `TLS_PRIVATE_KEY="${pemLines.join("\n")}"`,
      "SINGLE='keep \\n literal'",
      'ESCAPED="line1\\nline2"',
      "AFTER=world"
    ].join("\n") + "\n";

    const parsed = parseEnvFile(dotenv, "prod.env");
    expect(parsed).toEqual({
      PLAIN: "hello",
      TLS_PRIVATE_KEY: pemLines.join("\n"),
      SINGLE: "keep \\n literal",
      ESCAPED: "line1\nline2",
      AFTER: "world"
    });

    // Unterminated multiline double-quoted value fails closed without echoing body text
    const sentinel = ["pem", "body", "never", "echo"].join("-");
    let errMsg = "";
    try {
      parseEnvFile(`KEY="${header}\n${sentinel}\n`, "broken.env");
    } catch (error) {
      errMsg = (error as Error).message;
    }
    expect(errMsg).toContain("unterminated double-quoted value");
    expect(errMsg).not.toContain(sentinel);
  });
});
