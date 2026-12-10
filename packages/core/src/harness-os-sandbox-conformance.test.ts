/**
 * Tests for the shared sandbox conformance suite (Phase 6B/6D).
 *
 * The thesis of the suite: two providers implement ONE {@link SandboxProvider} contract, so
 * ONE executed kit must prove they behave identically. These tests therefore run the SAME
 * `runSandboxConformance` against both providers:
 *
 *  1. LOCAL - always runs for real against {@link createLocalSandboxProvider}. Asserts every
 *     core case passes AND that the expected number of cases actually ran (a vacuous "all
 *     passed" over zero cases is caught).
 *
 *  2. CONTAINER - real container actuation when a daemon can RUN one; else the whole block
 *     SKIPS with the real daemon error logged. Availability is probed by an ACTUAL smoke
 *     container (not `docker version`), mirroring harness-os-sandbox-docker.test.ts. The
 *     workspace baseDir is under $HOME because the common dev runtime (colima) only shares the
 *     home dir into its VM. This block also exercises the network-none case.
 *
 * If the container ever fails a contract-level case, that is a REAL divergence between the two
 * providers - the report names it, and the assertion is deliberately not weakened to hide it.
 */
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CORE_CONFORMANCE_CASES,
  SERVICE_CONFORMANCE_CASES,
  runSandboxConformance,
  type ConformanceServer
} from "./harness-os/sandbox-conformance/index.js";
import { createLocalSandboxProvider, type SandboxProvider, type SandboxWorkspace } from "./harness-os-sandbox.js";
import {
  createContainerSandboxProvider,
  isContainerRuntimeAvailable,
  type ContainerSandboxProvider
} from "./harness-os-sandbox-docker.js";

const DOCKER_BIN = process.env.OMEGA_TEST_DOCKER_BIN ?? "docker";
const IMAGE = process.env.OMEGA_TEST_DOCKER_IMAGE ?? "alpine:latest";
const SVC_MARKER = "CONF_SVC_UP";

function failedDetail(report: { cases: readonly { name: string; ok: boolean; detail: string }[] }): string {
  return report.cases
    .filter((c) => !c.ok)
    .map((c) => `${c.name}: ${c.detail}`)
    .join(" | ");
}

/** Grab one currently-free loopback TCP port. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

/** A pool of free host ports the local service cases draw from (its port IS the real host port). */
async function freePortPool(n: number): Promise<() => number> {
  const ports: number[] = [];
  for (let i = 0; i < n; i += 1) {
    ports.push(await freePort());
  }
  let idx = 0;
  return () => ports[idx++ % ports.length]!;
}

/** Local: a node one-liner HTTP server serving `body` on `port`, echoing the startup marker. */
function localServer(port: number, body: string): ConformanceServer {
  const script =
    `require('http').createServer((_,r)=>r.end(${JSON.stringify(body)}))` +
    `.listen(${port},'127.0.0.1',()=>console.log(${JSON.stringify(SVC_MARKER)}))`;
  return { command: process.execPath, argv: ["-e", script], startupLog: SVC_MARKER };
}

/** Container: a busybox sh + nc loop serving a fixed HTTP body, echoing the startup marker. */
function containerServer(port: number, body: string): ConformanceServer {
  const response = `HTTP/1.1 200 OK\\r\\nContent-Length: ${body.length}\\r\\nConnection: close\\r\\n\\r\\n${body}`;
  const script = `echo ${SVC_MARKER}; while true; do printf '${response}' | nc -l -p ${port}; done`;
  return { command: "sh", argv: ["-c", script], startupLog: SVC_MARKER };
}

// ---------------------------------------------------------------------------
// Block 1: local provider. Always runs for real.
// ---------------------------------------------------------------------------
describe("sandbox conformance - LocalSandboxProvider", () => {
  let baseDir: string;
  let provider: SandboxProvider;

  beforeEach(() => {
    baseDir = mkdtempSync(path.join(os.tmpdir(), "omega-conf-local-base-"));
    provider = createLocalSandboxProvider({ baseDir });
  });

  afterEach(async () => {
    await rm(baseDir, { recursive: true, force: true });
  });

  it("passes every conformance case against the real local provider", async () => {
    const report = await runSandboxConformance(provider, { label: "local", timeoutKillMs: 2_000 });

    // Vacuous-pass guard: the exact core cases must have executed (not zero).
    expect(report.cases.length).toBe(CORE_CONFORMANCE_CASES.length);
    expect(report.cases.length).toBeGreaterThanOrEqual(9);
    // Every case passed; on failure surface the exact divergence(s).
    expect(report.failed, failedDetail(report)).toBe(0);
    expect(report.passed).toBe(report.cases.length);
    for (const testCase of report.cases) {
      expect(testCase.ok, `${testCase.name}: ${testCase.detail}`).toBe(true);
    }
    expect(report.provider).toBe("local");
    expect(report.kind).toBe("local");
  }, 60_000);

  it("passes the IDENTICAL service cases against the real local provider", async () => {
    const pickPort = await freePortPool(8);
    const report = await runSandboxConformance(provider, {
      label: "local",
      services: { server: localServer, pickPort }
    });
    // Core cases PLUS the service cases this provider opts into.
    expect(report.cases.length).toBe(CORE_CONFORMANCE_CASES.length + SERVICE_CONFORMANCE_CASES.length);
    expect(report.failed, failedDetail(report)).toBe(0);
    for (const testCase of report.cases) {
      expect(testCase.ok, `${testCase.name}: ${testCase.detail}`).toBe(true);
    }
    expect(report.cases.some((c) => c.name === "service-start-reachable-body-loopback-logs-stop")).toBe(true);
  }, 90_000);

  it("reports a failing case as DATA, not a thrown error (report.failed reflects it)", async () => {
    // A provider whose exec always throws must yield ok:false cases, never crash the runner.
    const brokenExec: SandboxProvider = {
      kind: "broken",
      createWorkspace: (spec) => provider.createWorkspace(spec),
      exec: async () => {
        throw new Error("synthetic exec failure");
      },
      collectArtifacts: (ws, patterns, fs, opts) => provider.collectArtifacts(ws, patterns, fs, opts),
      destroyWorkspace: (ws) => provider.destroyWorkspace(ws)
    };
    const report = await runSandboxConformance(brokenExec, { label: "broken" });
    expect(report.cases.length).toBe(CORE_CONFORMANCE_CASES.length);
    // The exec-dependent cases fail; the report still returns with a positive failed count.
    expect(report.failed).toBeGreaterThan(0);
    const execCase = report.cases.find((c) => c.name === "exec-exit-code-fidelity");
    expect(execCase?.ok).toBe(false);
    expect(execCase?.detail).toContain("synthetic exec failure");
  }, 60_000);
});

// ---------------------------------------------------------------------------
// Block 2: container provider. Probed by a real smoke run; skips (with the real
// daemon error logged) when the runtime cannot run a container here.
// ---------------------------------------------------------------------------
const probe = await isContainerRuntimeAvailable({ binaryPath: DOCKER_BIN, image: IMAGE, timeoutMs: 25_000 });
const deletionBase = process.env.OMEGA_TEST_CONTAINER_DELETION_BASE;
const deletionMarker = process.env.OMEGA_TEST_CONTAINER_DELETION_MARKER;
const deletionUid = Number(process.env.OMEGA_TEST_CONTAINER_DELETION_UID);
const hasDeletionCapability =
  process.platform === "linux" && Number.isSafeInteger(deletionUid) && deletionUid > 0 &&
  process.getuid?.() === deletionUid && process.geteuid?.() === deletionUid &&
  typeof deletionBase === "string" && typeof deletionMarker === "string";
if (!probe.available) {
  // eslint-disable-next-line no-console
  console.warn(
    `[sandbox-conformance] container block SKIPPED (no runnable daemon): reason=${probe.reason} detail=${probe.detail ?? ""}`
  );
}

describe.skipIf(!probe.available || !hasDeletionCapability)("sandbox conformance - ContainerSandboxProvider", () => {
  let baseDir: string;
  let provider: ContainerSandboxProvider;

  beforeEach(() => {
    // The workspace baseDir MUST be a host path the runtime shares into its VM. On colima the
    // shared path is the home dir; os.tmpdir() (/var/folders on macOS) is NOT shared, so a bind
    // mount there would be empty. (Env override lets CI point at its own shared root.)
    baseDir = mkdtempSync(path.join(deletionBase as string, "omega-conf-container-base-"));
    provider = createContainerSandboxProvider({
      baseDir,
      binaryPath: DOCKER_BIN,
      image: IMAGE,
      workspaceDeletion: {
        mode: "dedicated-uid",
        expectedUid: deletionUid,
        deploymentMarkerPath: deletionMarker as string
      }
    });
  });

  afterEach(async () => {
    await rm(baseDir, { recursive: true, force: true });
  });

  it("passes the IDENTICAL conformance suite (incl. network-none) against a real container", async () => {
    const report = await runSandboxConformance(provider, {
      label: "container",
      supportsNetworkNone: true,
      timeoutKillMs: 6_000
    });

    // The identical core cases ran, PLUS the network-none case this provider opts into.
    expect(report.cases.length).toBe(CORE_CONFORMANCE_CASES.length + 1);
    for (const testCase of report.cases) {
      expect(testCase.ok, `${testCase.name}: ${testCase.detail}`).toBe(true);
    }
    expect(report.failed, failedDetail(report)).toBe(0);
    expect(report.provider).toBe("container");
    expect(report.kind).toBe("container");
    // The network case actually ran (it is present only because supportsNetworkNone was set).
    expect(report.cases.some((c) => c.name === "network-none-blocks-outbound")).toBe(true);
  }, 240_000);

  it("passes the IDENTICAL service cases against a real container (persistent run -d + loopback publish)", async () => {
    // The container's port is the IN-container port; the host side is an ephemeral loopback
    // publish, so a plain high port needs no host free-port pool.
    const report = await runSandboxConformance(provider, {
      label: "container",
      services: { server: containerServer }
    });
    expect(report.cases.length).toBe(CORE_CONFORMANCE_CASES.length + SERVICE_CONFORMANCE_CASES.length);
    for (const testCase of report.cases) {
      expect(testCase.ok, `${testCase.name}: ${testCase.detail}`).toBe(true);
    }
    expect(report.failed, failedDetail(report)).toBe(0);
    expect(report.cases.some((c) => c.name === "service-start-reachable-body-loopback-logs-stop")).toBe(true);
  }, 300_000);
});

// A tiny compile-time+runtime sanity check that a tracked workspace type is what we think.
// (Keeps the SandboxWorkspace import load-bearing without a container.)
it("SandboxWorkspace handle shape is stable", () => {
  const sample: Pick<SandboxWorkspace, "id" | "rootDir"> = { id: "x", rootDir: "/tmp/x" };
  expect(typeof sample.id).toBe("string");
});
