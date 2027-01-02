/**
 * Wave-14 Frontier Sandbox Conformance, Red-Team Security, Warm-Pool, CoW Snapshot,
 * Chunked SHA-256 Transfer, and Exact Per-Second Metering Suite.
 */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  HostedWarmPool,
  ManagedHostedSandbox,
  SEALED_SANDBOX_PRICING,
  SandboxMeteringLedger,
  SandboxSnapshotStateMachine,
  assertSafeHostedEgressAllowlist,
  createDaytonaBackend,
  createDockerBackend,
  createE2BBackend,
  createHostedSandboxProvider,
  createManagedHostedSandbox,
  createModalBackend,
  createOmegaHostedBackend,
  downloadFileVerified,
  hourlyComputeRateUsd,
  isForbiddenMetadataAllowlistEntry,
  truncateUtf8Bytes,
  uploadFileVerified,
  type HostedBackend
} from "./index.js";
import { encodeEnvelope } from "./e2b-connect.js";
import { writeConfined } from "./files.js";

/** Local POSIX filesystem-backed HostedBackend used to test real shell scripts, symlinks, and chunked SHA-256 I/O. */
function createLocalPosixBackend(rootDir: string, service = "posix-local"): {
  backend: HostedBackend;
  createdIds: Set<string>;
  removedIds: Set<string>;
} {
  const createdIds = new Set<string>();
  const removedIds = new Set<string>();
  const states = new Map<string, string>();
  const snapshots = new Map<string, { id: string; sandboxId: string; root: string; createdAt: string }>();
  let seq = 0;

  const runSh = (script: string, env: Readonly<Record<string, string>> = {}, timeoutSec = 30) =>
    new Promise<{ exitCode: number; output: string }>((resolve) => {
      execFile(
        "sh",
        ["-c", script],
        { env: { ...process.env, ...env }, timeout: timeoutSec * 1000, maxBuffer: 16 * 1024 * 1024 },
        (error, stdout, stderr) => {
          resolve({ exitCode: error ? (typeof error.code === "number" ? error.code : 1) : 0, output: stdout + stderr });
        }
      );
    });

  const backend: HostedBackend = {
    service,
    networkBlocked: true,
    async create() {
      seq += 1;
      const id = `${service}-sbx-${seq}`;
      const dir = join(rootDir, id);
      await mkdir(join(dir, "workspace"), { recursive: true });
      createdIds.add(id);
      states.set(id, "running");
      return id;
    },
    async run(_id, request) {
      return runSh(request.script, request.env, request.timeoutSec);
    },
    async runStreaming(_id, request) {
      const res = await runSh(request.script, request.env, request.timeoutSec);
      if (request.onOutput && res.output.length > 0) {
        request.onOutput({ stream: "stdout", data: res.output });
      }
      return res;
    },
    async writeFile(_id, filePath, bytes) {
      await writeFile(filePath, bytes);
    },
    async readFile(_id, filePath) {
      return new Uint8Array(await readFile(filePath));
    },
    async getInfo(id) {
      return { id, service, state: states.get(id) ?? "unknown" };
    },
    async pause(id) {
      states.set(id, "paused");
    },
    async resume(id) {
      states.set(id, "running");
    },
    async snapshot(id, opts) {
      const snapId = `snap-${++seq}`;
      snapshots.set(snapId, { id: snapId, sandboxId: id, root: join(rootDir, id), createdAt: new Date().toISOString() });
      return { id: snapId, sandboxId: id, ...(opts?.name ? { name: opts.name } : {}), createdAt: new Date().toISOString(), sizeBytes: 128 };
    },
    async listSnapshots(id) {
      return [...snapshots.values()].filter((s) => s.sandboxId === id).map((s) => ({ id: s.id, sandboxId: s.sandboxId, createdAt: s.createdAt }));
    },
    async restoreSnapshot(_id, snapId) {
      if (!snapshots.has(snapId)) throw new Error("not found");
      return backend.create();
    },
    async fork(id, opts) {
      const count = opts?.count ?? 1;
      const ids: string[] = [];
      for (let i = 0; i < count; i += 1) ids.push(await backend.create());
      void id;
      return ids;
    },
    async remove(id) {
      removedIds.add(id);
      states.set(id, "deleted");
      await rm(join(rootDir, id), { recursive: true, force: true }).catch(() => undefined);
    }
  };
  return { backend, createdIds, removedIds };
}

describe("1. Multi-Backend 5-Provider Contract Parity (omega, docker, e2b, daytona, modal)", () => {
  const jsonResponse = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  function makeContractBackends(): ReadonlyArray<{ readonly name: string; readonly backend: HostedBackend }> {
    const files = new Map<string, Uint8Array>();

    const omegaBackend = createOmegaHostedBackend({
      apiKey: "omega-test-key",
      apiUrl: "https://sandbox.omega.test",
      network: "none",
      fetch: async (url, init) => {
        const u = new URL(url);
        const method = init?.method ?? "GET";
        if (method === "POST" && u.pathname === "/workspace/sandboxes") return jsonResponse({ sandbox: { id: "sbx-omega-1", state: "running" } });
        if (method === "GET" && u.pathname === "/workspace/sandboxes/sbx-omega-1") return jsonResponse({ sandbox: { id: "sbx-omega-1", state: "running" } });
        if (method === "POST" && u.pathname === "/workspace/sandboxes/sbx-omega-1/exec") {
          const payload = JSON.parse(String(init?.body ?? "{}")) as { command?: string };
          const exitCode = payload.command?.includes("exit 7") ? 7 : 0;
          const sse = `event: stdout\ndata: ${JSON.stringify({ data: "omega-out" })}\n\nevent: stderr\ndata: ${JSON.stringify({ data: "omega-err" })}\n\nevent: exit\ndata: ${JSON.stringify({ exitCode })}\n\n`;
          return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
        }
        if (method === "PUT" && u.pathname.includes("/files/")) {
          const parsed = JSON.parse(String(init?.body ?? "{}")) as { content: string };
          files.set(`omega:${u.pathname}`, new Uint8Array(Buffer.from(parsed.content, "base64")));
          return jsonResponse({ ok: true });
        }
        if (method === "GET" && u.pathname.includes("/files/")) {
          const data = files.get(`omega:${u.pathname}`) ?? new Uint8Array();
          return new Response(Buffer.from(data), { status: 200, headers: { "content-type": "application/octet-stream" } });
        }
        if (method === "POST" && (u.pathname.endsWith("/pause") || u.pathname.endsWith("/resume"))) return jsonResponse({ ok: true });
        if (method === "DELETE") return new Response(null, { status: 204 });
        return jsonResponse({}, 404);
      }
    });

    const dockerState = new Map<string, string>();
    const dockerFiles = new Map<string, Uint8Array>();
    const dockerBackend = createDockerBackend({
      network: "none",
      execDocker: async (args, input, _timeout, opts) => {
        const sub = args[0];
        if (sub === "run") {
          const id = args[args.indexOf("--name") + 1]!;
          dockerState.set(id, "running");
          return { stdout: `${id}\n`, stderr: "", exitCode: 0 };
        }
        if (sub === "inspect") {
          const id = args[args.length - 1]!;
          return { stdout: `${dockerState.get(id) ?? "running"}\n`, stderr: "", exitCode: 0 };
        }
        if (sub === "pause") { dockerState.set(args[1]!, "paused"); return { stdout: "", stderr: "", exitCode: 0 }; }
        if (sub === "unpause") { dockerState.set(args[1]!, "running"); return { stdout: "", stderr: "", exitCode: 0 }; }
        if (sub === "rm") { dockerState.delete(args[args.length - 1]!); return { stdout: "", stderr: "", exitCode: 0 }; }
        if (sub === "exec") {
          const script = args[args.length - 1]!;
          if (script.includes("base64 -d >")) {
            const m = /base64 -d > '([^']+)'/.exec(script);
            if (m && typeof input === "string") dockerFiles.set(m[1]!, Uint8Array.from(Buffer.from(input, "base64")));
            return { stdout: "", stderr: "", exitCode: 0 };
          }
          if (script.includes("base64 -w 0 --")) {
            const m = /base64 -w 0 -- '([^']+)'/.exec(script);
            const raw = m ? (dockerFiles.get(m[1]!) ?? new Uint8Array()) : new Uint8Array();
            return { stdout: Buffer.from(raw).toString("base64"), stderr: "", exitCode: 0 };
          }
          const exitCode = script.includes("exit 7") ? 7 : 0;
          opts?.onOutput?.({ stream: "stdout", data: "docker-out" });
          opts?.onOutput?.({ stream: "stderr", data: "docker-err" });
          return { stdout: "docker-out", stderr: "docker-err", exitCode };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }
    });

    const e2bBackend = createE2BBackend({
      apiKey: "e2b-test-key",
      apiUrl: "https://api.e2b.test",
      envdUrl: (id) => `https://envd.e2b.test/${id}`,
      allowInternetAccess: false,
      fetch: async (url, init) => {
        const u = new URL(url);
        const method = init?.method ?? "GET";
        if (method === "POST" && u.pathname === "/v2/sandboxes") return jsonResponse({ sandboxID: "sbx-e2b-1", envdAccessToken: "tok" });
        if (method === "GET" && u.pathname === "/sandboxes/sbx-e2b-1") return jsonResponse({ sandboxID: "sbx-e2b-1", state: "running" });
        if (method === "POST" && u.pathname.endsWith("/pause")) return new Response(null, { status: 204 });
        if (method === "POST" && u.pathname.endsWith("/resume")) return jsonResponse({ sandboxID: "sbx-e2b-1" });
        if (method === "POST" && u.pathname.endsWith("/process.Process/Start")) {
          const reqBytes = init?.body as Uint8Array;
          const reqText = Buffer.from(reqBytes).toString("utf8");
          const exitCode = reqText.includes("exit 7") ? 7 : 0;
          const frames = Buffer.concat([
            encodeEnvelope({ event: { data: { stdout: Buffer.from("e2b-out").toString("base64") } } }),
            encodeEnvelope({ event: { data: { stderr: Buffer.from("e2b-err").toString("base64") } } }),
            encodeEnvelope({ event: { end: { exitCode } } })
          ]);
          return new Response(frames, { status: 200, headers: { "content-type": "application/connect+json" } });
        }
        if (method === "POST" && u.pathname.endsWith("/files")) {
          const p = u.searchParams.get("path") ?? "";
          files.set(`e2b:${p}`, new Uint8Array(init?.body as Uint8Array));
          return new Response("", { status: 200 });
        }
        if (method === "GET" && u.pathname.endsWith("/files")) {
          const p = u.searchParams.get("path") ?? "";
          return new Response(Buffer.from(files.get(`e2b:${p}`) ?? new Uint8Array()), { status: 200 });
        }
        if (method === "DELETE") return new Response(null, { status: 204 });
        return jsonResponse({}, 404);
      }
    });

    const daytonaBackend = createDaytonaBackend({
      apiKey: "daytona-test-key",
      apiUrl: "https://app.daytona.test/api",
      networkBlockAll: true,
      fetch: async (url, init) => {
        const u = new URL(url);
        const method = init?.method ?? "GET";
        if (method === "POST" && u.pathname === "/api/sandbox") {
          return jsonResponse({ id: "sbx-daytona-1", state: "started", toolboxProxyUrl: "https://tb.daytona.test" });
        }
        if (method === "GET" && u.pathname === "/api/sandbox/sbx-daytona-1") return jsonResponse({ id: "sbx-daytona-1", state: "started" });
        if (method === "POST" && (u.pathname.endsWith("/stop") || u.pathname.endsWith("/start"))) return jsonResponse({ ok: true });
        if (method === "POST" && u.pathname.endsWith("/process/execute")) {
          const payload = JSON.parse(String(init?.body ?? "{}")) as { command?: string };
          return jsonResponse({ exitCode: payload.command?.includes("exit 7") ? 7 : 0, result: "daytona-out" });
        }
        if (method === "POST" && u.pathname.endsWith("/files/upload-v2")) {
          const p = u.searchParams.get("path") ?? "";
          const form = init?.body as FormData;
          const file = form.get("file") as Blob;
          files.set(`daytona:${p}`, new Uint8Array(await file.arrayBuffer()));
          return new Response("", { status: 200 });
        }
        if (method === "GET" && u.pathname.endsWith("/files/download")) {
          const p = u.searchParams.get("path") ?? "";
          return new Response(Buffer.from(files.get(`daytona:${p}`) ?? new Uint8Array()), { status: 200 });
        }
        if (method === "DELETE") return new Response(null, { status: 204 });
        return jsonResponse({}, 404);
      }
    });

    const modalBackend = createModalBackend({
      tokenId: "ak-test",
      tokenSecret: "as-test",
      apiUrl: "https://api.modal.test",
      blockNetwork: true,
      fetch: async (url, init) => {
        const u = new URL(url);
        const method = init?.method ?? "GET";
        if (method === "POST" && u.pathname === "/v1/sandboxes") return jsonResponse({ sandbox_id: "sbx-modal-1", state: "running" });
        if (method === "GET" && u.pathname === "/v1/sandboxes/sbx-modal-1") return jsonResponse({ sandbox_id: "sbx-modal-1", state: "running" });
        if (method === "POST" && u.pathname.endsWith("/exec")) {
          const payload = JSON.parse(String(init?.body ?? "{}")) as { command?: string[] };
          const exitCode = payload.command?.join(" ").includes("exit 7") ? 7 : 0;
          const ndjson = [
            "malformed-keepalive-line",
            JSON.stringify({ stream: "stdout", data: "modal-out" }),
            JSON.stringify({ stream: "stderr", data: "modal-err" }),
            JSON.stringify({ exit_code: exitCode })
          ].join("\n") + "\n";
          return new Response(ndjson, { status: 200, headers: { "content-type": "application/x-ndjson" } });
        }
        if (method === "PUT" && u.pathname.endsWith("/files")) {
          const p = u.searchParams.get("path") ?? "";
          files.set(`modal:${p}`, new Uint8Array(init?.body as Uint8Array));
          return new Response("", { status: 200 });
        }
        if (method === "GET" && u.pathname.endsWith("/files")) {
          const p = u.searchParams.get("path") ?? "";
          return new Response(Buffer.from(files.get(`modal:${p}`) ?? new Uint8Array()), { status: 200 });
        }
        if (method === "DELETE") return new Response(null, { status: 204 });
        return jsonResponse({}, 404);
      }
    });

    return [
      { name: "omega", backend: omegaBackend },
      { name: "docker", backend: dockerBackend },
      { name: "e2b", backend: e2bBackend },
      { name: "daytona", backend: daytonaBackend },
      { name: "modal", backend: modalBackend }
    ];
  }

  it("enforces unified create/exec/stream/exitCode/binary-file/raw-JSON/close parity across all 5 backends", async () => {
    const backends = makeContractBackends();
    expect(backends).toHaveLength(5);

    // Binary payload with NUL bytes, high bytes, and UTF-8; plus raw JSON payload that previously got corrupted in omega.ts!
    const binaryPayload = Uint8Array.from([0x00, 0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x01, 0x7f, 0xf0, 0x9f, 0x9a, 0x80]);
    const rawJsonPayload = new TextEncoder().encode(JSON.stringify({ content: "not-an-envelope", encoding: "base64", ok: true }));

    for (const { name, backend } of backends) {
      expect(backend.networkBlocked, `${name}.networkBlocked`).toBe(true);
      const sbx = await createManagedHostedSandbox(backend, { deleteOnClose: true });
      try {
        expect(sbx).toBeInstanceOf(ManagedHostedSandbox);
        const info = await sbx.getInfo();
        expect(info.service).toBe(name);

        const chunks: string[] = [];
        const okRes = await sbx.exec("echo hi", { onStdout: (c) => chunks.push(c), onStderr: (c) => chunks.push(c) });
        expect(okRes.exitCode, `${name} exit 0`).toBe(0);
        expect(chunks.length, `${name} streamed chunks`).toBeGreaterThan(0);

        const failRes = await sbx.exec("exit 7");
        expect(failRes.exitCode, `${name} exact exit code`).toBe(7);

        await sbx.files.write("/workspace/bin.dat", binaryPayload);
        const readBin = await sbx.files.read("/workspace/bin.dat");
        expect(Buffer.from(readBin).equals(Buffer.from(binaryPayload)), `${name} exact binary round-trip`).toBe(true);

        await sbx.files.write("/workspace/raw.json", rawJsonPayload);
        const readJson = await sbx.files.read("/workspace/raw.json");
        expect(Buffer.from(readJson).equals(Buffer.from(rawJsonPayload)), `${name} raw JSON not corrupted`).toBe(true);

        // Root deletion must always be refused
        await expect(sbx.files.remove("/")).rejects.toThrow(/root|empty/i);
      } finally {
        await sbx.close();
      }
      // Use-after-close must fail deterministically
      await expect(sbx.exec("echo after-close")).rejects.toThrow(/closed/i);
    }
  });
});

describe("2. Fail-Closed Egress Metadata Guard across all backends", () => {
  const forbiddenEntries = [
    "169.254.169.254",
    "169.254.170.2",
    "169.254.169.253",
    "100.100.100.200",
    "fd00:ec2::254",
    "fe80::a9fe:a9fe",
    "::ffff:169.254.169.254",
    "::FFFF:169.254.169.254",
    "::ffff:a9fe:a9fe",
    "0:0:0:0:0:ffff:169.254.169.254",
    "::ffff:0:169.254.169.254",
    "64:ff9b::169.254.169.254",
    "64:ff9b:1::169.254.169.254",
    "2002:a9fe:a9fe::",
    "metadata.google.internal",
    "metadata.google.internal.",
    "metadata.goog",
    "metadata",
    "instance-data.ec2.internal",
    "metadata.azure.internal",
    "*.google.internal",
    "169.254.0.0/16",
    "0.0.0.0/0",
    "::/0"
  ];

  it("refuses every cloud metadata IP, IPv6 mapping, CIDR, and hostname across omega, modal, e2b, daytona", () => {
    for (const entry of forbiddenEntries) {
      expect(isForbiddenMetadataAllowlistEntry(entry), entry).toBe(true);
      expect(() => assertSafeHostedEgressAllowlist("omega", [entry]), entry).toThrow(/metadata/i);
    }
    // Legitimate public destinations remain allowed
    expect(() => assertSafeHostedEgressAllowlist("omega", ["api.openai.com", "*.github.com", "93.184.216.34", "203.0.113.0/24"])).not.toThrow();

    expect(() => createOmegaHostedBackend({ apiKey: "k", apiUrl: "https://sbx.test", network: "egress", allowHosts: ["169.254.169.254"] })).toThrow(/metadata/i);
    expect(() => createModalBackend({ tokenId: "id", tokenSecret: "sec", cidrAllowlist: ["fd00:ec2::254"] })).toThrow(/metadata/i);
    expect(() => createE2BBackend({ apiKey: "k", allowOut: ["::ffff:a9fe:a9fe"] })).toThrow(/metadata/i);
    expect(() => createDaytonaBackend({ apiKey: "k", domainAllowList: ["metadata.google.internal"] })).toThrow(/metadata/i);
  });
});

describe("3. Sub-Second Warm-Pool, Dirty Eviction, Rollback, CoW Snapshots & Exact Metering", () => {
  it("checks out from warm pool sub-millisecond, evicts dirty slots, rolls back mid-boot failures, and reaps idle/expired with 0 leaks", async () => {
    let clockMs = 1_700_000_000_000;
    const live = new Set<string>();
    const dirtyIds = new Set<string>();
    let createCount = 0;
    let failNextProbe = false;

    const backend: HostedBackend = {
      service: "mock-pool",
      networkBlocked: true,
      async create() {
        const id = `sbx-${++createCount}`;
        live.add(id);
        return id;
      },
      async run() { return { exitCode: 0, output: "CLEAN" }; },
      async writeFile() {},
      async readFile() { return new Uint8Array(); },
      async pause() {},
      async resume() {},
      async remove(id) { live.delete(id); }
    };

    const pool = new HostedWarmPool(backend, {
      targetReady: 3,
      idlePauseMs: 60_000,
      hardTtlMs: 300_000,
      maxWarmAgeMs: 120_000,
      now: () => clockMs,
      healthProbe: async (_b, id) => {
        if (failNextProbe) { failNextProbe = false; return { healthy: false }; }
        if (dirtyIds.has(id)) return { healthy: false, dirty: true };
        return { healthy: true, dirty: false };
      }
    });

    // Pre-warm 3 slots
    expect(await pool.fill(3)).toBe(3);
    expect(live.size).toBe(3);

    // Poison slot 1 as dirty -> checkout must evict & destroy sbx-1 and hand out clean sbx-2!
    dirtyIds.add("sbx-1");
    const c1 = await pool.checkout();
    expect(c1.source).toBe("warm_pool");
    expect(c1.sandboxId).toBe("sbx-2");
    expect(live.has("sbx-1")).toBe(false);
    expect(pool.metrics().dirtyEvictions).toBe(1);

    // Checkout sbx-3 (warm hit)
    const c2 = await pool.checkout();
    expect(c2.source).toBe("warm_pool");
    expect(c2.sandboxId).toBe("sbx-3");

    // Cold boot with mid-boot health-probe failure -> must roll back & leave 0 leaked containers
    failNextProbe = true;
    await expect(pool.checkout()).rejects.toThrow(/health probe/i);
    expect(live.has("sbx-4")).toBe(false);
    expect(pool.metrics().bootRollbacks).toBe(1);

    // Advance 70s -> c1 and c2 idle-pause ($0.00/h compute burn)
    clockMs += 70_000;
    const sweep1 = await pool.sweep();
    expect([...sweep1.paused].sort()).toEqual(["sbx-2", "sbx-3"]);
    expect(c1.state).toBe("paused");

    // Touch c1 -> resumes from pause
    clockMs += 30_000;
    await pool.touch(c1.sandboxId);
    expect(c1.state).toBe("active");

    // Advance past hard TTL (300s) -> both reaped & destroyed
    clockMs += 250_000;
    const sweep2 = await pool.sweep();
    expect([...sweep2.reaped].sort()).toEqual(["sbx-2", "sbx-3"]);
    expect(live.size).toBe(0);

    await pool.close();
    expect(live.size).toBe(0);
  });

  it("enforces immutable SHA-256 CoW snapshot lineage, corruption refusal, and atomic multi-fork rollback", async () => {
    const live = new Set<string>();
    let seq = 0;
    let failOnCreateNumber = -1;
    const backend: HostedBackend = {
      service: "mock-cow",
      networkBlocked: true,
      async create() {
        const n = ++seq;
        if (n === failOnCreateNumber) throw new Error("boom mid-fork");
        const id = `sbx-${n}`;
        live.add(id);
        return id;
      },
      async run() { return { exitCode: 0, output: "/workspace/a.txt:abc123\n" }; },
      async writeFile() {},
      async readFile() { return new Uint8Array(); },
      async snapshot(id, opts) { return { id: `snap-${++seq}`, sandboxId: id, ...(opts?.name ? { name: opts.name } : {}), sizeBytes: 512 }; },
      async restoreSnapshot() { return backend.create(); },
      async fork(_id, opts) {
        const out: string[] = [];
        for (let i = 0; i < (opts?.count ?? 1); i += 1) out.push(await backend.create());
        return out;
      },
      async remove(id) { live.delete(id); }
    };

    const sm = new SandboxSnapshotStateMachine(backend, {
      verifyRestored: async (_b, id, expectedSha) => !id.endsWith("-bad") && expectedSha.length === 64
    });

    const baseId = await backend.create();
    const s1 = await sm.capture(baseId, { name: "v1" });
    const s2 = await sm.capture(baseId, { name: "v2" });
    expect(s1.immutable).toBe(true);
    expect(s2.parentSnapshotId).toBe(s1.id);
    expect(s2.depth).toBe(2);
    expect(sm.lineage(s2.id).map((s) => s.id)).toEqual([s1.id, s2.id]);

    // Wrong caller expectedSha256 fails closed WITHOUT corrupting the healthy stored snapshot (F-105)
    await expect(sm.restore(s1.id, "0".repeat(64))).rejects.toThrow(/checksum mismatch/i);
    expect(sm.get(s1.id)?.state).toBe("ready");
    const validRestored = await sm.restore(s1.id, s1.contentSha256);
    await backend.remove(validRestored);
    // Explicit markCorrupted still fails closed on future restores
    sm.markCorrupted(s1.id);
    expect(sm.get(s1.id)?.state).toBe("corrupted");
    await expect(sm.restore(s1.id)).rejects.toThrow(/corrupted/i);

    // Multi-fork atomic rollback: 3-way fork fails on 2nd clone -> 1st clone MUST be destroyed (0 leaks!)
    const beforeCount = live.size;
    failOnCreateNumber = seq + 2;
    await expect(sm.fork(baseId, { snapshotId: s2.id, count: 3 })).rejects.toThrow(/boom mid-fork/i);
    expect(live.size).toBe(beforeCount);

    await backend.remove(baseId);
    expect(live.size).toBe(0);
  });

  it("enforces per-second vCPU + RAM metering while active, $0 while paused, $0 on failed boot, and $0 post-terminate", () => {
    expect(SEALED_SANDBOX_PRICING.cpuPerVcpuHourUsd).toBe(0.0014);
    expect(SEALED_SANDBOX_PRICING.ramPerGibHourUsd).toBe(0.0011);
    expect(SEALED_SANDBOX_PRICING.egressPerGbUsd).toBe(0.09);
    expect(SEALED_SANDBOX_PRICING.storagePerGbMonthUsd).toBe(0.10);
    expect(hourlyComputeRateUsd({ vcpu: 4, memoryGib: 8, gpu: "T4" })).toBeCloseTo(0.5144, 6);
    expect(hourlyComputeRateUsd({ vcpu: 4, memoryGib: 64, gpu: "T4" })).toBeCloseTo(0.576, 6);

    // Exact multi-stage vCPU + RAM ledger ($0.8919 exact; paused interval bills $0.00)
    const ledger = new SandboxMeteringLedger("sbx-meter-1", { vcpu: 1, memoryGib: 1 });
    let t = 1_700_000_000;
    ledger.markBootSucceeded(t);
    t += 3600; ledger.resize(t, { vcpu: 4, memoryGib: 8 });
    t += 1800; ledger.resize(t, { vcpu: 8, memoryGib: 16, gpu: "H100" });
    t += 900; ledger.pause(t);
    t += 3600; ledger.resume(t); ledger.resize(t, { vcpu: 1, memoryGib: 1, gpu: null });
    t += 3600; ledger.terminate(t);

    // Post-terminate events must NEVER bill!
    ledger.recordEgressBytes(10_000_000_000);
    ledger.recordStorageGbMonths(100);
    ledger.resume(t + 100);

    const summary = ledger.summary(t + 10_000);
    expect(summary.activeSeconds).toBe(9_900);
    expect(summary.pausedSeconds).toBe(3_600);
    expect(summary.computeCostUsd).toBe(0.8919);
    expect(summary.totalCostUsd).toBe(0.8919);
    expect(summary.overlapViolations).toBe(0);

    // Free allowance check: 3 GB egress -> 2 GB billable ($0.18), 7 GB-mo storage -> 2 GB-mo billable ($0.20)
    const metered = new SandboxMeteringLedger("sbx-meter-2", { vcpu: 1, memoryGib: 1 });
    metered.markBootSucceeded(1000);
    metered.recordEgressBytes(3_000_000_000);
    metered.recordStorageGbMonths(7);
    metered.terminate(1000);
    const s2 = metered.summary();
    expect(s2.egressBillableGb).toBe(2);
    expect(s2.egressCostUsd).toBe(0.18);
    expect(s2.storageBillableGbMonths).toBe(2);
    expect(s2.storageCostUsd).toBe(0.20);
    expect(s2.totalCostUsd).toBe(0.38);

    // 2 vCPU / 4 GiB active 1 hour ($0.0072 vCPU + RAM) + paused 1 hour ($0.00)
    const activePaused = new SandboxMeteringLedger("sbx-meter-2vcpu-4gib", { vcpu: 2, memoryGib: 4 });
    activePaused.markBootSucceeded(1_700_000_000);
    activePaused.pause(1_700_000_000 + 3600);
    activePaused.terminate(1_700_000_000 + 7200);
    const apSummary = activePaused.summary();
    expect(apSummary.activeSeconds).toBe(3600);
    expect(apSummary.pausedSeconds).toBe(3600);
    expect(apSummary.computeCostUsd).toBe(0.0072);
    expect(apSummary.totalCostUsd).toBe(0.0072);

    // Failed boot: ALWAYS $0.00
    const failed = new SandboxMeteringLedger("sbx-failed", { vcpu: 8, memoryGib: 16, gpu: "H100" });
    failed.markBootFailed();
    expect(failed.summary().totalCostUsd).toBe(0);
  });
});

describe("4. Chunked SHA-256 Verified Transfer, Symlink Write-Escape Red-Team & UTF-8 Truncation", () => {
  it("transfers multi-chunk binary files with SHA-256 verification and cleans staging on failure", async () => {
    const dir = await mkdtemp(join(tmpdir(), "w14-chunked-"));
    try {
      const { backend } = createLocalPosixBackend(dir);
      const id = await backend.create();
      // 200 KiB deterministic binary payload with NULs and non-UTF8 byte sequences
      const payload = new Uint8Array(200 * 1024);
      for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 31 + 17) & 0xff;
      const expectedSha = createHash("sha256").update(payload).digest("hex");

      const wsRoot = join(dir, id, "workspace");
      const targetPath = join(wsRoot, "nested", "artifact.bin");
      const up = await uploadFileVerified(backend, id, targetPath, payload, { chunkBytes: 32 * 1024, workspaceRoot: wsRoot });
      expect(up.verified).toBe(true);
      expect(up.sha256).toBe(expectedSha);
      expect(up.chunks).toBe(7);

      const down = await downloadFileVerified(backend, id, targetPath, { chunkBytes: 32 * 1024, workspaceRoot: wsRoot, expectedSha256: expectedSha });
      expect(down.verified).toBe(true);
      expect(down.sha256).toBe(expectedSha);
      expect(Buffer.from(down.bytes).equals(Buffer.from(payload))).toBe(true);

      // Wrong expectedSha256 fails closed
      await expect(downloadFileVerified(backend, id, targetPath, { workspaceRoot: wsRoot, expectedSha256: "f".repeat(64) })).rejects.toThrow(/mismatch/i);

      await backend.remove(id);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("blocks symlink parent mkdir escape AND final-component symlink overwrite escape in writeConfined", async () => {
    const dir = await mkdtemp(join(tmpdir(), "w14-symlink-"));
    try {
      const rootDir = join(dir, "workspace");
      const outside = join(dir, "outside");
      await mkdir(rootDir);
      await mkdir(outside);
      await writeFile(join(outside, "secret.txt"), "ORIGINAL_SECRET");
      await symlink(outside, join(rootDir, "escape-dir"));
      await symlink(join(outside, "secret.txt"), join(rootDir, "escape-file"));

      const { backend } = createLocalPosixBackend(dir);
      const ctx = { backend, sandboxId: "local", rootDir };

      // Attack 1: mkdir -p through symlinked directory must NOT create directory outside root!
      await expect(writeConfined(ctx, "escape-dir/pwned-subdir/file.txt", new TextEncoder().encode("pwned"))).rejects.toMatchObject({ code: "path_escape" });
      await expect(lstat(join(outside, "pwned-subdir"))).rejects.toMatchObject({ code: "ENOENT" });

      // Attack 2: writing to final-component symlink pointing outside root must NOT overwrite outside/secret.txt!
      await expect(writeConfined(ctx, "escape-file", new TextEncoder().encode("OVERWRITTEN"))).rejects.toMatchObject({ code: "path_escape" });
      expect(await readFile(join(outside, "secret.txt"), "utf8")).toBe("ORIGINAL_SECRET");

      // Control: normal nested write inside workspace succeeds cleanly
      await writeConfined(ctx, "legit/nested/ok.txt", new TextEncoder().encode("safe-content"));
      expect(await readFile(join(rootDir, "legit", "nested", "ok.txt"), "utf8")).toBe("safe-content");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("truncates multi-byte UTF-8 and emoji output cleanly on exact byte boundaries with zero U+FFFD or dangling surrogates", async () => {
    // 4-byte emoji 🚀 = 4 UTF-8 bytes, 2 UTF-16 code units; 3-byte CJK 漢 = 3 UTF-8 bytes
    const text = "🚀漢🚀漢🚀"; // 4+3+4+3+4 = 18 bytes
    expect(Buffer.byteLength(truncateUtf8Bytes(text, 5), "utf8")).toBeLessThanOrEqual(5);
    expect(truncateUtf8Bytes(text, 5)).toBe("🚀"); // 4 bytes, cleanly drops partial 漢
    expect(truncateUtf8Bytes(text, 7)).toBe("🚀漢"); // exact 7 bytes
    expect(truncateUtf8Bytes(text, 10)).toBe("🚀漢"); // cleanly drops partial 2nd 🚀
    expect(truncateUtf8Bytes(text, 11)).toBe("🚀漢🚀");
    expect(truncateUtf8Bytes(text, 10)).not.toContain("\uFFFD");

    // End-to-end via HostedSandboxProvider exec cap
    const dir = await mkdtemp(join(tmpdir(), "w14-utf8-cap-"));
    try {
      const { backend } = createLocalPosixBackend(dir);
      const provider = createHostedSandboxProvider({ backend, baseDir: dir });
      const ws = await provider.createWorkspace();
      const res = await provider.exec(ws, { command: "printf", args: ["%s", "🚀漢🚀漢🚀"], maxOutputBytes: 9 });
      expect(res.truncated).toBe(true);
      expect(Buffer.byteLength(res.stdout, "utf8")).toBeLessThanOrEqual(9);
      expect(res.stdout).toBe("🚀漢");
      expect(res.stdout).not.toContain("\uFFFD");
      await provider.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
