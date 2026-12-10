import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

import { createFakeTurbopufferTransport } from "./backends/memory-turbopuffer-fake.js";

/**
 * The hosted-store live-conformance runner. These tests run the runner against FAKES and an empty
 * environment: they prove the runner's own behaviour (gating, naming skips, never printing a
 * credential), not any service. The module is loaded inside each test so a missing module fails by name.
 */
const load = async () => import("./memory-hosted-live-conformance.js");

const SECRET = "sekrit-value-0123456789";
const scratch = mkdtempSync(join(tmpdir(), "hosted-live-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const STORES = ["neptune", "neptune-analytics", "turbopuffer", "upstash-vector", "azure-ai-search", "databricks-vector-search", "s3-vectors", "mochow"];

describe("hosted live conformance runner", () => {
  it("lists the eight memory-package hosted stores, each with its account, resources and variables", async () => {
    const { describeHostedLiveRequirements } = await load();
    const rows = describeHostedLiveRequirements();
    expect(rows.map((row) => row.store)).toEqual(STORES);
    for (const row of rows) {
      expect(row.account.length).toBeGreaterThan(10);
      expect(row.variables.length).toBeGreaterThan(0);
    }
  });

  it("reports every store SKIPPED, naming the missing variable, when the environment is empty", async () => {
    const { runHostedLiveConformance } = await load();
    const summary = await runHostedLiveConformance({ env: {} });
    expect(summary.stores.map((row) => row.store)).toEqual(STORES);
    for (const row of summary.stores) {
      expect(row.status).toBe("SKIPPED");
      expect(row.missing?.length).toBeGreaterThan(0);
    }
    expect(summary.stores.find((row) => row.store === "turbopuffer")?.missing).toContain("OMEGA_TEST_TURBOPUFFER_URL|TURBOPUFFER_URL");
    expect(summary.counts).toEqual({ PASS: 0, FAIL: 0, SKIPPED: 8 });
  });

  it("gives same-millisecond runs distinct namespace-safe IDs and accepts an explicit ID", async () => {
    const { runHostedLiveConformance } = await load();
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
    try {
      const [first, second, explicit] = await Promise.all([
        runHostedLiveConformance({ env: {} }),
        runHostedLiveConformance({ env: {} }),
        runHostedLiveConformance({ env: {}, runId: "caller_id" })
      ]);
      expect(first.runId).not.toBe(second.runId);
      for (const runId of [first.runId, second.runId]) expect(runId).toMatch(/^live[0-9a-f]{32}$/u);
      expect(explicit.runId).toBe("caller_id");
    } finally {
      clock.mockRestore();
    }
  });

  it("runs the kit when the variables are present (fake transport injected) and reports a value-free PASS", async () => {
    const { runHostedLiveConformance } = await load();
    const summary = await runHostedLiveConformance({
      env: { OMEGA_TEST_TURBOPUFFER_URL: "https://example.invalid", OMEGA_TEST_TURBOPUFFER_API_KEY: SECRET },
      stores: ["turbopuffer"],
      connect: { turbopuffer: () => createFakeTurbopufferTransport() }
    });
    const row = summary.stores[0]!;
    expect(row.status).toBe("PASS");
    expect(row.verdict).toBe("PASS");
    expect(row.notRun).toContain("F-stored-perturb");
    expect(JSON.stringify(summary)).not.toContain(SECRET);
  }, 120_000);

  it("FAILS, not skips, when credentials are present but the service cannot be used, and scrubs the secret", async () => {
    const { runHostedLiveConformance } = await load();
    const summary = await runHostedLiveConformance({
      env: { OMEGA_TEST_UPSTASH_VECTOR_REST_URL: "x", UPSTASH_VECTOR_REST_URL: "https://example.invalid", UPSTASH_VECTOR_REST_TOKEN: SECRET },
      stores: ["upstash-vector"],
      connect: {
        "upstash-vector": () => {
          throw new Error(`401 unauthorized for token ${SECRET}`);
        }
      }
    });
    const row = summary.stores[0]!;
    expect(row.status).toBe("FAIL");
    expect(row.error).toContain("[redacted]");
    expect(JSON.stringify(summary)).not.toContain(SECRET);
  });

  it("reads the environment as own data only: a getter is never invoked and an inherited value is ignored", async () => {
    const { runHostedLiveConformance } = await load();
    let invoked = 0;
    const env = Object.create({ OMEGA_TEST_TURBOPUFFER_URL: "https://inherited.invalid" }) as Record<string, string>;
    Object.defineProperty(env, "OMEGA_TEST_TURBOPUFFER_API_KEY", {
      enumerable: true,
      get() {
        invoked += 1;
        return SECRET;
      }
    });
    const summary = await runHostedLiveConformance({ env, stores: ["turbopuffer"] });
    expect(invoked).toBe(0);
    expect(summary.stores[0]?.status).toBe("SKIPPED");
    expect(summary.stores[0]?.missing).toEqual(expect.arrayContaining(["OMEGA_TEST_TURBOPUFFER_URL|TURBOPUFFER_URL", "OMEGA_TEST_TURBOPUFFER_API_KEY|TURBOPUFFER_API_KEY"]));
  });

  it("skips a dedicated-slot store, naming the shortfall, when fewer slots than the kit needs are listed", async () => {
    const { runHostedLiveConformance } = await load();
    const summary = await runHostedLiveConformance({
      env: {
        OMEGA_TEST_DATABRICKS_URL: "https://example.invalid",
        OMEGA_TEST_DATABRICKS_TOKEN: SECRET,
        OMEGA_TEST_DATABRICKS_RECORDS_INDEX: "main.t.r1",
        OMEGA_TEST_DATABRICKS_VECTORS_INDEX: "main.t.v1"
      },
      stores: ["databricks-vector-search"]
    });
    const row = summary.stores[0]!;
    expect(row.status).toBe("SKIPPED");
    expect(row.reason).toMatch(/needs \d+ dedicated index pairs, found 1/);
    expect(JSON.stringify(summary)).not.toContain(SECRET);
  });

  it("writes one value-free JSON summary from one command and exits 0 when everything is skipped", async () => {
    const { runHostedLiveConformanceCommand } = await load();
    const out = join(scratch, "summary.json");
    const code = await runHostedLiveConformanceCommand(["--out", out], { env: { UNRELATED: SECRET }, log: () => undefined });
    expect(code).toBe(0);
    const written = JSON.parse(readFileSync(out, "utf8")) as { counts: { SKIPPED: number } };
    expect(written.counts.SKIPPED).toBe(8);
    expect(readFileSync(out, "utf8")).not.toContain(SECRET);
  });

  it("exits 1 when a credentialed store fails", async () => {
    const { runHostedLiveConformanceCommand } = await load();
    const code = await runHostedLiveConformanceCommand(["--out", join(scratch, "fail.json"), "--store", "turbopuffer"], {
      env: { OMEGA_TEST_TURBOPUFFER_URL: "https://example.invalid", OMEGA_TEST_TURBOPUFFER_API_KEY: SECRET },
      connect: { turbopuffer: () => { throw new Error("boom"); } },
      log: () => undefined
    });
    expect(code).toBe(1);
  });
});
