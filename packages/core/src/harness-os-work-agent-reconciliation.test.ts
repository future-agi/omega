// Phase 12C.2 — reconciliation receipt tests.
//
// Proves the data category's verification story is EXECUTED, not asserted: (1) a happy reconcile over real
// stored CSV (row count + sum equality against the input); (2) a failing aggregate that surfaces the delta;
// (3) a missing input artifact fails closed; (4) an unsupported format is a typed refusal (never pretends);
// (5) explicit tolerance — a float sum passes within tolerance and fails outside / with no tolerance
// (exact); (6) a bounded invariant (in_set); (7) the executable oracle wired into a REAL RealityHarness
// passes/fails a receipt.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  createInProcessReconciliationExecutor,
  createReconciliationOracle,
  isReconciliationError,
  reconcile,
  type DatasetFormat,
  type DatasetRef,
  type ReconciliationSpec
} from "./harness-os/work-agent/index.js";
import { createArtifactFs } from "./harness-os-artifact-fs.js";
import type { ArtifactFS } from "./harness-os-artifact-fs.js";
import { createRealityHarness } from "./harness-os-reality-harness.js";
import { createGroundTruthContract } from "./harness-os-contracts.js";

const tmpDirs: string[] = [];
function storeFixture(): ArtifactFS {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-reconcile-"));
  tmpDirs.push(dir);
  return createArtifactFs({ root: dir });
}
afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

/** Archive a dataset's bytes into the store and return a DatasetRef pointing at its content address. */
async function archive(store: ArtifactFS, name: string, format: DatasetFormat, content: string): Promise<DatasetRef> {
  const ref = await store.put(content, { kind: "dataset", label: name });
  expect(ref.sha256).toBeTruthy();
  return { name, artifactHash: ref.sha256!, format };
}

const NOT_STORED_HASH = "b".repeat(64);
const INPUT_CSV = "id,amount\n1,100\n2,200.5\n3,50\n"; // 3 rows, sum(amount) = 350.5

describe("reconcile — happy path over real stored CSV", () => {
  it("passes row-count and sum-equality checks against the input", async () => {
    const store = storeFixture();
    const input = await archive(store, "input", "csv", INPUT_CSV);
    const output = await archive(store, "output", "csv", INPUT_CSV); // a faithful transform preserves both
    const spec: ReconciliationSpec = {
      inputs: [input],
      output,
      checks: [
        { id: "rows", kind: "row_count", dataset: "output", equalsDataset: "input" },
        { id: "sum", kind: "aggregate_equality", dataset: "output", column: "amount", op: "sum", equals: { dataset: "input" } }
      ]
    };
    const receipt = await reconcile(spec, store);
    expect(receipt.ok).toBe(true);
    expect(receipt.refusals).toEqual([]);
    expect(receipt.checks.map((c) => c.passed)).toEqual([true, true]);
    expect(receipt.checks[1]?.observed).toBe(350.5);
  });
});

describe("reconcile — a check that runs but does not reconcile", () => {
  it("surfaces the delta as a passed:false check (not a refusal)", async () => {
    const store = storeFixture();
    const output = await archive(store, "output", "csv", INPUT_CSV);
    const spec: ReconciliationSpec = {
      inputs: [],
      output,
      checks: [{ id: "sum", kind: "aggregate_equality", dataset: "output", column: "amount", op: "sum", expected: 351 }]
    };
    const receipt = await reconcile(spec, store);
    expect(receipt.ok).toBe(false);
    expect(receipt.refusals).toEqual([]); // it CHECKED and failed — not a refusal
    expect(receipt.checks[0]?.passed).toBe(false);
    expect(receipt.checks[0]?.observed).toBe(350.5);
    expect(receipt.checks[0]?.expected).toBe(351);
    expect(receipt.checks[0]?.delta).toBeCloseTo(-0.5, 10);
  });
});

describe("reconcile — fail-closed refusals", () => {
  it("refuses a missing input artifact (not archived)", async () => {
    const store = storeFixture();
    const output = await archive(store, "output", "csv", INPUT_CSV);
    const missing: DatasetRef = { name: "input", artifactHash: NOT_STORED_HASH, format: "csv" };
    const spec: ReconciliationSpec = {
      inputs: [missing],
      output,
      checks: [{ id: "rows", kind: "row_count", dataset: "input", expected: 3 }]
    };
    const receipt = await reconcile(spec, store);
    expect(receipt.ok).toBe(false);
    expect(receipt.refusals.map((r) => r.code)).toContain("artifact_not_archived");
  });

  it("refuses an unsupported dataset format (never pretends to parse)", async () => {
    const store = storeFixture();
    const output = await archive(store, "output", "parquet" as unknown as DatasetFormat, "PAR1binary");
    const spec: ReconciliationSpec = {
      inputs: [],
      output,
      checks: [{ id: "rows", kind: "row_count", dataset: "output", expected: 1 }]
    };
    const receipt = await reconcile(spec, store);
    expect(receipt.ok).toBe(false);
    expect(receipt.refusals[0]?.code).toBe("unsupported_format");
  });

  it("throws typed structural errors (invalid store, empty checks)", async () => {
    const store = storeFixture();
    const output = await archive(store, "output", "csv", INPUT_CSV);
    const expectErr = async (run: Promise<unknown>, code: "invalid_store" | "invalid_spec") => {
      try {
        await run;
        throw new Error("should have thrown");
      } catch (error) {
        expect(isReconciliationError(error, code)).toBe(true);
      }
    };
    const spec: ReconciliationSpec = { inputs: [], output, checks: [{ id: "r", kind: "row_count", dataset: "output", expected: 3 }] };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await expectErr(reconcile(spec, {} as any), "invalid_store");
    await expectErr(reconcile({ inputs: [], output, checks: [] }, store), "invalid_spec");
  });
});

describe("reconcile — explicit tolerance (never a silent epsilon)", () => {
  const FLOAT_CSV = "id,v\n1,0.1\n2,0.2\n"; // sum(v) = 0.30000000000000004 in IEEE-754

  it("fails an exact comparison but passes within a declared tolerance", async () => {
    const store = storeFixture();
    const output = await archive(store, "output", "csv", FLOAT_CSV);
    const base = { dataset: "output", column: "v", op: "sum" as const, expected: 0.3 };
    const exact = await reconcile(
      { inputs: [], output, checks: [{ id: "exact", kind: "aggregate_equality", ...base }] },
      store
    );
    expect(exact.checks[0]?.passed).toBe(false); // no tolerance ⇒ exact ⇒ 0.30000000000000004 !== 0.3

    const within = await reconcile(
      { inputs: [], output, checks: [{ id: "tol", kind: "aggregate_equality", ...base, tolerance: 1e-9 }] },
      store
    );
    expect(within.checks[0]?.passed).toBe(true);
    expect(within.checks[0]?.tolerance).toBe(1e-9);

    const outside = await reconcile(
      { inputs: [], output, checks: [{ id: "tol2", kind: "aggregate_equality", ...base, expected: 0.4, tolerance: 1e-9 }] },
      store
    );
    expect(outside.checks[0]?.passed).toBe(false);
  });
});

describe("reconcile — a bounded invariant", () => {
  it("fails in_set when a value is outside the allowed set", async () => {
    const store = storeFixture();
    const output = await archive(store, "output", "csv", "id,status\n1,active\n2,closed\n3,pending\n");
    const spec: ReconciliationSpec = {
      inputs: [],
      output,
      checks: [{ id: "status", kind: "invariant", dataset: "output", invariant: { type: "in_set", column: "status", allowed: ["active", "closed"] } }]
    };
    const receipt = await reconcile(spec, store);
    expect(receipt.ok).toBe(false);
    expect(receipt.checks[0]?.observed).toBe(1); // one violation: "pending"
  });
});

describe("reconcile — JSONL via the in-process executor", () => {
  it("parses JSONL and reconciles a sum", async () => {
    const store = storeFixture();
    const output = await archive(store, "output", "jsonl", '{"id":1,"amount":10}\n{"id":2,"amount":32}\n');
    const receipt = await reconcile(
      { inputs: [], output, checks: [{ id: "sum", kind: "aggregate_equality", dataset: "output", column: "amount", op: "sum", expected: 42 }] },
      store,
      createInProcessReconciliationExecutor()
    );
    expect(receipt.ok).toBe(true);
    expect(receipt.checks[0]?.observed).toBe(42);
  });
});

describe("createReconciliationOracle — the executable check on a real RealityHarness", () => {
  const contract = createGroundTruthContract({
    subjectKind: "task",
    requiredTrustTier: "strong",
    allowedOracleKinds: ["execution"]
  });

  function oracleFor(store: ArtifactFS) {
    return createReconciliationOracle({
      store,
      specOf: (ctx) => ctx.subject.metadata?.spec as unknown as ReconciliationSpec | undefined
    });
  }

  it("PASSES a receipt when the output reconciles against the input", async () => {
    const store = storeFixture();
    const input = await archive(store, "input", "csv", INPUT_CSV);
    const output = await archive(store, "output", "csv", INPUT_CSV);
    const spec: ReconciliationSpec = {
      inputs: [input],
      output,
      checks: [{ id: "sum", kind: "aggregate_equality", dataset: "output", column: "amount", op: "sum", equals: { dataset: "input" } }]
    };
    const reality = createRealityHarness({ oracles: [oracleFor(store)] });
    const receipt = await reality.verify({
      subject: { kind: "task", id: "data-ok", metadata: { spec } as never },
      contract
    });
    expect(receipt.status).toBe("passed");
    expect(receipt.verifier.trustTier).toBe("strong");
  });

  it("FAILS a receipt when the numbers do not reconcile", async () => {
    const store = storeFixture();
    const output = await archive(store, "output", "csv", INPUT_CSV);
    const spec: ReconciliationSpec = {
      inputs: [],
      output,
      checks: [{ id: "sum", kind: "aggregate_equality", dataset: "output", column: "amount", op: "sum", expected: 999 }]
    };
    const reality = createRealityHarness({ oracles: [oracleFor(store)] });
    const receipt = await reality.verify({
      subject: { kind: "task", id: "data-bad", metadata: { spec } as never },
      contract
    });
    expect(receipt.status).toBe("failed");
  });
});
