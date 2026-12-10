/**
 * Tests for the MACHINE plane - per-customer machines, the multi-cloud provisioner protocol, and
 * warm pools.
 *
 * Proof obligations of the multi-node design:
 *
 *   P3  Warm hit vs cold provision, MEASURED through a real driver against real containers.
 *   P4  A used machine NEVER re-enters the warm set. This is the isolation invariant the whole
 *       per-customer-machine premise rests on, so it is tested from three directions: the pool does
 *       not offer it, the bind function refuses it, and a fresh claim gets a different machine.
 *   P5  The command driver honours `omega-machine-provisioner/v1` - including every way a
 *       provisioner can misbehave. A driver that believes a lying provisioner would report machines
 *       that do not exist, or leak ones it cannot address.
 *
 * The protocol tests use fixture provisioner scripts and always run. The live test drives the
 * SHIPPED reference provisioner (`provisioners/docker-machine.mjs`) against real Docker and skips
 * loudly when Docker is absent.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  createCommandMachineDriver,
  createMachineJsonlStore,
  createWarmMachinePool,
  MachineError,
  OMEGA_MACHINE_PROTOCOL,
  bindMachineToTenant,
  type MachineDriver,
  type MachineHandle,
  type MachineProvisionRequest,
  type MachineRecord,
  type MachineRecordStore
} from "./harness-os-machine.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REFERENCE_PROVISIONER = path.resolve(HERE, "..", "provisioners", "docker-machine.mjs");

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "omega-machine-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Write a fixture provisioner that answers every verb with `body` (a JS expression on `request`). */
function fixtureProvisioner(name: string, body: string): string {
  const file = path.join(dir, `${name}.mjs`);
  writeFileSync(
    file,
    `#!/usr/bin/env node
import fs from "node:fs";
let raw = "";
try { raw = fs.readFileSync(0, "utf8"); } catch {}
const request = raw.trim().length > 0 ? JSON.parse(raw) : {};
${body}
`,
    "utf8"
  );
  chmodSync(file, 0o755);
  return file;
}

function driverFor(script: string, timeoutMs = 10_000): MachineDriver {
  return createCommandMachineDriver({
    command: process.execPath,
    args: [script],
    isolationClass: "container",
    kind: "fixture",
    timeoutMs
  });
}

const SPEC = { templateId: "alpine", region: "local" } as const;

describe("machine: P5 - the provisioner protocol, including every way it can lie", () => {
  it("round-trips provision, probe, terminate and list", async () => {
    const script = fixtureProvisioner(
      "good",
      `const P = "omega-machine-provisioner/v1";
const out = (o) => process.stdout.write(JSON.stringify({ protocol: P, ok: true, ...o }) + "\\n");
if (request.verb === "provision") out({ handle: { machineId: request.machineId, providerRef: "ref-" + request.machineId, running: true, endpoint: "tcp://127.0.0.1:9999" } });
else if (request.verb === "probe") out({ probe: { running: true, exists: true } });
else if (request.verb === "terminate") out({});
else if (request.verb === "list") out({ handles: [{ machineId: "m-leaked", providerRef: "ref-leaked", running: true }] });`
    );
    const driver = driverFor(script);
    const handle = await driver.provision({ machineId: "m-1", spec: SPEC, ownershipNonce: "nonce-1" });
    expect(handle).toEqual({
      machineId: "m-1",
      providerRef: "ref-m-1",
      running: true,
      endpoint: "tcp://127.0.0.1:9999"
    });
    expect(await driver.probe(handle)).toEqual({ running: true, exists: true });
    await expect(driver.terminate(handle)).resolves.toBeUndefined();
    const owned = await driver.listOwned?.("nonce-1");
    expect(owned?.[0]?.machineId).toBe("m-leaked");
  });

  it("refuses a response carrying the wrong protocol", async () => {
    const script = fixtureProvisioner(
      "wrong-protocol",
      `process.stdout.write(JSON.stringify({ protocol: "someone-elses/v9", ok: true, handle: { providerRef: "x" } }) + "\\n");`
    );
    await expect(
      driverFor(script).provision({ machineId: "m-1", spec: SPEC, ownershipNonce: "n" })
    ).rejects.toMatchObject({ code: "protocol_violation" });
  });

  it("refuses non-JSON stdout instead of guessing", async () => {
    const script = fixtureProvisioner("garbage", `process.stdout.write("everything is fine\\n");`);
    await expect(
      driverFor(script).provision({ machineId: "m-1", spec: SPEC, ownershipNonce: "n" })
    ).rejects.toMatchObject({ code: "protocol_violation" });
  });

  it("refuses a handle with no providerRef - that machine would be unkillable", async () => {
    const script = fixtureProvisioner(
      "no-ref",
      `process.stdout.write(JSON.stringify({ protocol: "omega-machine-provisioner/v1", ok: true, handle: { running: true } }) + "\\n");`
    );
    // Accepting this would mean believing in a machine we can never terminate: a leak, and a bill.
    await expect(
      driverFor(script).provision({ machineId: "m-1", spec: SPEC, ownershipNonce: "n" })
    ).rejects.toMatchObject({ code: "protocol_violation" });
  });

  it("surfaces an explicit provisioner refusal with its message", async () => {
    const script = fixtureProvisioner(
      "refuses",
      `process.stdout.write(JSON.stringify({ protocol: "omega-machine-provisioner/v1", ok: false, error: { code: "quota", message: "region out of capacity" } }) + "\\n");
process.exit(1);`
    );
    await expect(
      driverFor(script).provision({ machineId: "m-1", spec: SPEC, ownershipNonce: "n" })
    ).rejects.toThrowError(/region out of capacity/);
  });

  it("refuses a self-contradictory ok:true with a non-zero exit", async () => {
    const script = fixtureProvisioner(
      "contradiction",
      `process.stdout.write(JSON.stringify({ protocol: "omega-machine-provisioner/v1", ok: true, handle: { providerRef: "r" } }) + "\\n");
process.exit(3);`
    );
    await expect(
      driverFor(script).provision({ machineId: "m-1", spec: SPEC, ownershipNonce: "n" })
    ).rejects.toMatchObject({ code: "protocol_violation" });
  });

  it("kills a hung provisioner instead of hanging the control plane", async () => {
    const script = fixtureProvisioner("hangs", `setTimeout(() => {}, 60_000);`);
    const startedAt = Date.now();
    await expect(
      driverFor(script, 1_200).provision({ machineId: "m-1", spec: SPEC, ownershipNonce: "n" })
    ).rejects.toMatchObject({ code: "provision_failed" });
    expect(Date.now() - startedAt).toBeLessThan(20_000);
  }, 40_000);

  it("never hands the child a blanket process.env", async () => {
    const script = fixtureProvisioner(
      "env",
      `process.stdout.write(JSON.stringify({ protocol: "omega-machine-provisioner/v1", ok: true, handle: { providerRef: String(process.env.OMEGA_MACHINE_SECRET_PROBE ?? "absent") + "|" + String(process.env.OMEGA_MACHINE_NAMED ?? "absent") } }) + "\\n");`
    );
    process.env["OMEGA_MACHINE_SECRET_PROBE"] = "leaked";
    process.env["OMEGA_MACHINE_NAMED"] = "named-value";
    try {
      const driver = createCommandMachineDriver({
        command: process.execPath,
        args: [script],
        isolationClass: "vm",
        envPassthrough: ["OMEGA_MACHINE_NAMED"]
      });
      const handle = await driver.provision({ machineId: "m-1", spec: SPEC, ownershipNonce: "n" });
      // The unnamed secret is structurally absent; only the explicitly named key crosses.
      expect(handle.providerRef).toBe("absent|named-value");
    } finally {
      delete process.env["OMEGA_MACHINE_SECRET_PROBE"];
      delete process.env["OMEGA_MACHINE_NAMED"];
    }
  });

  it("tolerates provisioner log lines before the response document", async () => {
    const script = fixtureProvisioner(
      "chatty",
      `process.stdout.write("terraform: refreshing state...\\ncreating instance\\n");
process.stdout.write(JSON.stringify({ protocol: "omega-machine-provisioner/v1", ok: true, handle: { providerRef: "i-123" } }) + "\\n");`
    );
    const handle = await driverFor(script).provision({ machineId: "m-1", spec: SPEC, ownershipNonce: "n" });
    expect(handle.providerRef).toBe("i-123");
  });

  it("rejects a driver that inflates its isolation claim", () => {
    expect(() =>
      createCommandMachineDriver({
        command: "true",
        isolationClass: "microvm" as never
      })
    ).toThrowError(MachineError);
  });
});

/** A fake driver that records calls - real enough for pool semantics, with no infrastructure. */
function countingDriver(): MachineDriver & {
  readonly provisions: string[];
  readonly terminations: string[];
  leaked: readonly MachineHandle[];
} {
  const provisions: string[] = [];
  const terminations: string[] = [];
  return {
    kind: "counting",
    isolationClass: "container",
    provisions,
    terminations,
    leaked: [],
    async provision(request: MachineProvisionRequest): Promise<MachineHandle> {
      provisions.push(request.machineId);
      return { machineId: request.machineId, providerRef: `ref-${request.machineId}`, running: true };
    },
    async probe(): Promise<{ running: boolean; exists: boolean }> {
      return { running: true, exists: true };
    },
    async terminate(handle: MachineHandle): Promise<void> {
      terminations.push(handle.machineId);
    },
    async listOwned(): Promise<readonly MachineHandle[]> {
      return this.leaked;
    }
  };
}

function poolFixture(overrides: { readonly minWarm?: number; readonly maxWarm?: number } = {}) {
  const driver = countingDriver();
  const store: MachineRecordStore = createMachineJsonlStore({ filePath: path.join(dir, "machines.jsonl") });
  let sequence = 0;
  const pool = createWarmMachinePool({
    driver,
    store,
    ownershipNonce: "deployment-nonce",
    idFactory: () => `m-${(sequence += 1)}`,
    policies: [
      {
        templateId: SPEC.templateId,
        region: SPEC.region,
        minWarm: overrides.minWarm ?? 2,
        maxWarm: overrides.maxWarm ?? 10
      }
    ]
  });
  return { driver, store, pool };
}

describe("machine: warm pools and P4 - a used machine never comes back", () => {
  it("warms to minWarm and hands a warm blank over without provisioning", async () => {
    const { driver, pool } = poolFixture({ minWarm: 2 });
    const warmed = await pool.ensureWarm();
    expect(warmed.created).toHaveLength(2);
    expect(driver.provisions).toHaveLength(2);

    const claim = await pool.claim("acme", SPEC);
    expect(claim.warmHit).toBe(true);
    expect(claim.record.tenantId).toBe("acme");
    expect(claim.record.state).toBe("bound");
    // The decisive assertion: a warm hit costs NO provisioning call.
    expect(driver.provisions).toHaveLength(2);
    expect(pool.stats()[0]?.warm).toBe(1);
    expect(pool.stats()[0]?.bound).toBe(1);
  });

  it("cold-provisions when the pool is empty, and says so honestly", async () => {
    const { driver, pool } = poolFixture({ minWarm: 0 });
    const claim = await pool.claim("acme", SPEC);
    expect(claim.warmHit).toBe(false);
    expect(driver.provisions).toHaveLength(1);
  });

  it("P4: releasing DESTROYS the machine; it never returns to the warm set", async () => {
    const { driver, store, pool } = poolFixture({ minWarm: 1 });
    await pool.ensureWarm();
    const first = await pool.claim("acme", SPEC);
    expect(pool.stats()[0]?.warm).toBe(0);

    await pool.release(first.record.machineId);
    expect(driver.terminations).toEqual([first.record.machineId]);

    // 1. The pool does not offer it again.
    expect(pool.stats()[0]?.warm).toBe(0);
    expect(store.get(first.record.machineId)?.state).toBe("terminated");
    expect(store.get(first.record.machineId)?.tenantId).toBe("acme");

    // 2. The bind function refuses it even if a caller tries directly.
    const released = store.get(first.record.machineId) as MachineRecord;
    expect(() => bindMachineToTenant(released, "globex", Date.now())).toThrowError(/already bound/i);
    expect(() => bindMachineToTenant(released, "acme", Date.now())).toThrowError(MachineError);

    // 3. The next tenant gets a DIFFERENT machine.
    const second = await pool.claim("globex", SPEC);
    expect(second.record.machineId).not.toBe(first.record.machineId);
    expect(second.record.tenantId).toBe("globex");
  });

  it("release is idempotent and does not double-terminate", async () => {
    const { driver, pool } = poolFixture({ minWarm: 1 });
    await pool.ensureWarm();
    const claim = await pool.claim("acme", SPEC);
    await pool.release(claim.record.machineId);
    await pool.release(claim.record.machineId);
    expect(driver.terminations).toEqual([claim.record.machineId]);
  });

  it("refuses to exceed the configured ceiling instead of quietly spending", async () => {
    const { pool } = poolFixture({ minWarm: 0, maxWarm: 1 });
    await pool.claim("acme", SPEC);
    await expect(pool.claim("globex", SPEC)).rejects.toMatchObject({ code: "pool_exhausted" });
  });

  it("reaps a crash orphan: a record written before a provision that never finished", async () => {
    const { driver, store, pool } = poolFixture({ minWarm: 0 });
    const now = Date.now();
    store.upsert({
      protocol: OMEGA_MACHINE_PROTOCOL,
      machineId: "m-orphan",
      driverKind: "counting",
      isolationClass: "container",
      templateId: SPEC.templateId,
      region: SPEC.region,
      state: "provisioning",
      desiredState: "ready",
      createdAtMs: now,
      updatedAtMs: now,
      ownershipNonce: "deployment-nonce",
      providerRef: "ref-m-orphan"
    });
    const reaped = await pool.reap();
    expect(reaped.terminated).toContain("m-orphan");
    expect(driver.terminations).toContain("m-orphan");
    expect(store.get("m-orphan")?.state).toBe("terminated");
  });

  it("reaps a backend machine carrying our nonce that no record claims", async () => {
    const { driver, pool } = poolFixture({ minWarm: 0 });
    driver.leaked = [{ machineId: "m-ghost", providerRef: "ref-ghost", running: true }];
    const reaped = await pool.reap();
    expect(reaped.terminated).toContain("m-ghost");
    expect(driver.terminations).toContain("m-ghost");
  });

  it("survives a restart: records are durable and blanks are still claimable", async () => {
    const filePath = path.join(dir, "durable.jsonl");
    const driver = countingDriver();
    const first = createWarmMachinePool({
      driver,
      store: createMachineJsonlStore({ filePath }),
      ownershipNonce: "deployment-nonce",
      idFactory: () => "m-durable",
      policies: [{ templateId: SPEC.templateId, region: SPEC.region, minWarm: 1, maxWarm: 4 }]
    });
    await first.ensureWarm();

    // A brand-new process reading the same log.
    const reopened = createWarmMachinePool({
      driver,
      store: createMachineJsonlStore({ filePath }),
      ownershipNonce: "deployment-nonce",
      idFactory: () => "m-after-restart",
      policies: [{ templateId: SPEC.templateId, region: SPEC.region, minWarm: 1, maxWarm: 4 }]
    });
    expect(reopened.stats()[0]?.warm).toBe(1);
    const claim = await reopened.claim("acme", SPEC);
    expect(claim.warmHit).toBe(true);
    expect(claim.record.machineId).toBe("m-durable");
  });
});

// --- P3: live containers through the SHIPPED reference provisioner ---------------------------

function dockerAvailable(): boolean {
  if (process.env["OMEGA_MACHINE_DOCKER_TEST"] === "0") {
    return false;
  }
  try {
    execFileSync("docker", ["version", "--format", "{{.Server.Version}}"], {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 15_000
    });
    execFileSync("docker", ["image", "inspect", "alpine:3.20"], {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000
    });
    return true;
  } catch {
    return false;
  }
}

const liveEnabled = dockerAvailable();
const LIVE_NONCE = `omega-machine-test-${Date.now().toString(36)}`;

describe.skipIf(!liveEnabled)("machine: P3 - warm vs cold, measured against REAL machines", () => {
  afterAll(() => {
    // Only ever removes containers carrying THIS run's nonce.
    try {
      const ids = execFileSync("docker", ["ps", "-aq", "--filter", `label=omega.machine.nonce=${LIVE_NONCE}`], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 60_000
      })
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
      if (ids.length > 0) {
        execFileSync("docker", ["rm", "-f", ...ids], { stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 });
      }
    } catch {
      // Best effort.
    }
  }, 180_000);

  it("provisions real containers, measures warm vs cold, and destroys on release", async () => {
    const driver = createCommandMachineDriver({
      command: process.execPath,
      args: [REFERENCE_PROVISIONER],
      isolationClass: "container",
      kind: "docker-reference",
      timeoutMs: 120_000
    });
    const store = createMachineJsonlStore({ filePath: path.join(dir, "live.jsonl") });
    const spec = { templateId: "alpine:3.20", region: "local" } as const;
    const pool = createWarmMachinePool({
      driver,
      store,
      ownershipNonce: LIVE_NONCE,
      policies: [{ templateId: spec.templateId, region: spec.region, minWarm: 1, maxWarm: 4 }]
    });

    // COLD: no blank exists, so this claim pays for a real container start.
    const cold = await pool.claim("tenant-cold", spec);
    expect(cold.warmHit).toBe(false);
    expect(cold.record.providerRef).toBeTruthy();

    // Pre-warm one, then claim it.
    await pool.ensureWarm();
    const warm = await pool.claim("tenant-warm", spec);
    expect(warm.warmHit).toBe(true);

    // eslint-disable-next-line no-console
    console.log(
      `[machine] P3 measured: cold provision ${cold.elapsedMs}ms -> warm claim ${warm.elapsedMs}ms ` +
        `(${(cold.elapsedMs / Math.max(1, warm.elapsedMs)).toFixed(1)}x)`
    );
    // The point of a warm pool: the claim no longer pays the provisioning cost.
    expect(warm.elapsedMs).toBeLessThan(cold.elapsedMs);

    // The containers are REAL.
    const running = execFileSync(
      "docker",
      ["ps", "-q", "--filter", `label=omega.machine.nonce=${LIVE_NONCE}`],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 }
    )
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0);
    expect(running.length).toBeGreaterThanOrEqual(2);

    // Release destroys for real, and the machine does not return to the pool.
    await pool.release(cold.record.machineId);
    await pool.release(warm.record.machineId);
    expect(store.get(cold.record.machineId)?.state).toBe("terminated");
    expect(pool.stats()[0]?.warm).toBe(0);

    const stillThere = execFileSync(
      "docker",
      ["ps", "-aq", "--filter", `label=omega.machine.id=${cold.record.machineId}`],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 }
    ).trim();
    expect(stillThere).toBe("");
  }, 300_000);
});

describe.skipIf(liveEnabled)("machine: P3 (skipped)", () => {
  it("reports loudly that no real machine was provisioned in this run", () => {
    // eslint-disable-next-line no-console
    console.warn(
      "[machine] P3 LIVE PROOF SKIPPED: Docker or the alpine:3.20 image is unavailable. Warm-vs-cold was " +
        "NOT measured against real machines in this run."
    );
    expect(liveEnabled).toBe(false);
  });
});
