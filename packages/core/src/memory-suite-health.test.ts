import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

/**
 * THE SUITE-HEALTH HALF OF THE PRODUCT-PARITY GATE.
 *
 * The gate it extends compares file CONTENT and public SURFACE, and both were green on 2026-07-28
 * against a product clone whose full core suite was RED: eleven failures, of which seven were stale
 * FIXTURES around a law the two trees hold byte-identically and three were a `tsx` binary the clone
 * never installs. Neither of those is a file-content difference, so neither existing half could see
 * them. This half runs both trees' FULL package suites and compares the results.
 *
 * EVERY TEST BELOW DRIVES A REAL NESTED `vitest run`. That is the point, and it is expensive on
 * purpose: the module under test derives its verdict from a runner's exit code and from the summary
 * that runner prints, and a fixture that hands it a hand-written summary string would be testing the
 * string, not the derivation. The one thing this file never does is assert against output it wrote
 * itself.
 *
 * The three fixtures are built so the gate FAILS FIRST: `productRed` fails two tests, `coreRed` fails
 * one of the same two, and `green` fails none. A check that has not been seen to fail is not evidence.
 */
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "..", "..", "..");
const PARITY = resolve(REPO_ROOT, "docs", "programs", "memory-eval", "parity");

const suiteRun = await import(`${PARITY}/suite-run.mjs`);
const gate = await import(`${PARITY}/check-suite-health.mjs`);

type SuiteRunResult = {
  ran: boolean;
  reason?: string;
  ok?: boolean;
  exitCode?: number;
  label: string;
  summary?: { tests?: { failed: number; passed: number; skipped: number; total: number } };
  failures: Array<{ file: string; name: string; id: string }>;
};

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const PASSING = `import { expect, it } from "vitest";\nit("holds", () => { expect(1).toBe(1); });\n`;
const FAILING = (name: string) => `import { expect, it } from "vitest";\nit(${JSON.stringify(name)}, () => { expect(1).toBe(2); });\n`;

/**
 * A real, runnable tree in the layout every tree on this programme uses: `<root>/packages/core/src`.
 *
 * `node_modules` is symlinked to this repository's own rather than installed, which is not a shortcut
 * — it is the case the gate has to handle. The product's clone resolves its dependencies out of a
 * PARENT workspace's store and its own `node_modules` is an empty directory, so a runner lookup that
 * only ever looked in the tree's own `node_modules` would call a healthy clone unrunnable. Building
 * the fixture the same way means `findRunner` is exercised, not bypassed.
 */
function fixtureTree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "omega-suite-health-"));
  roots.push(root);
  const src = join(root, "packages", "core", "src");
  mkdirSync(src, { recursive: true });
  writeFileSync(join(root, "packages", "core", "package.json"), JSON.stringify({ name: "fixture-core", type: "module", private: true }));
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"), "dir");
  for (const [name, body] of Object.entries(files)) writeFileSync(join(src, name), body);
  return root;
}

const TIMEOUT = 180_000;

describe("suite-health gate (real nested suite runs)", () => {
  const greenRoot = fixtureTree({ "ok.test.ts": PASSING });
  const coreRedRoot = fixtureTree({ "ok.test.ts": PASSING, "shared.test.ts": FAILING("a defect both trees have") });
  const productRedRoot = fixtureTree({
    "ok.test.ts": PASSING,
    "shared.test.ts": FAILING("a defect both trees have"),
    "drifted.test.ts": FAILING("a fixture only the product still has")
  });

  let green!: SuiteRunResult;
  let coreRed!: SuiteRunResult;
  let productRed!: SuiteRunResult;

  it("RUNS a real failing suite and reads its own report — the failure case, first", () => {
    productRed = suiteRun.runPackageSuite({ root: productRedRoot, label: "product" }) as SuiteRunResult;
    expect(productRed.ran, `product fixture did not run: ${productRed.reason}`).toBe(true);
    expect(productRed.exitCode).not.toBe(0);
    expect(productRed.ok).toBe(false);
    // Counts are READ BACK from the run, and the denominator is the runner's own total, never a sum
    // this file computed.
    expect(productRed.summary?.tests).toMatchObject({ failed: 2, passed: 1, total: 3 });
    expect(productRed.failures.map((entry) => entry.name).sort()).toEqual([
      "a defect both trees have",
      "a fixture only the product still has"
    ]);
    expect(productRed.failures.every((entry) => entry.file.endsWith(".test.ts"))).toBe(true);
  }, TIMEOUT);

  it("RUNS a real passing suite and does not invent failures", () => {
    green = suiteRun.runPackageSuite({ root: greenRoot, label: "core" }) as SuiteRunResult;
    expect(green.ran, `green fixture did not run: ${green.reason}`).toBe(true);
    expect(green.exitCode).toBe(0);
    expect(green.ok).toBe(true);
    expect(green.summary?.tests).toMatchObject({ failed: 0, passed: 1, total: 1 });
    expect(green.failures).toEqual([]);
  }, TIMEOUT);

  it("separates a failure the product ALONE has from one BOTH trees have", () => {
    coreRed = suiteRun.runPackageSuite({ root: coreRedRoot, label: "core" }) as SuiteRunResult;
    expect(coreRed.ran).toBe(true);
    const result = gate.compareSuiteHealth({ core: coreRed, product: productRed });
    expect(result.status).toBe("red");
    expect(result.ok).toBe(false);
    const byKind = (kind: string) => result.findings.filter((f: { kind: string }) => f.kind === kind).map((f: { name: string }) => f.name);
    expect(byKind("product-only")).toEqual(["a fixture only the product still has"]);
    expect(byKind("both-trees")).toEqual(["a defect both trees have"]);
    expect(byKind("core-only")).toEqual([]);
    // Ranked so the class the other two halves of the gate cannot see is read first.
    expect(result.findings[0].kind).toBe("product-only");
  }, TIMEOUT);

  it("passes only when BOTH suites are green", () => {
    const result = gate.compareSuiteHealth({ core: green, product: green });
    expect(result.status).toBe("green");
    expect(result.ok).toBe(true);
    expect(result.findings).toEqual([]);
    expect(gate.exitCodeFor(result.status)).toBe(0);
  });

  it("reports a core-only failure as core-only rather than blaming the product", () => {
    const result = gate.compareSuiteHealth({ core: coreRed, product: green });
    expect(result.status).toBe("red");
    expect(result.findings.map((f: { kind: string }) => f.kind)).toEqual(["core-only"]);
  });

  /**
   * The trap this gate is most likely to fall into. `127` — "command not found" — is a non-zero exit
   * like any other, and a runner that was never installed produces one. Read as a verdict it invents a
   * defect; read as success it hides one. It has to be neither.
   */
  it("calls an ABSENT runner inconclusive — never green, never a finding", () => {
    const absent = suiteRun.runPackageSuite({
      root: greenRoot,
      label: "product",
      runner: join(greenRoot, "node_modules", ".bin", "no-such-runner")
    }) as SuiteRunResult;
    expect(absent.ran).toBe(false);
    expect(absent.reason).toBe("runner-absent");
    expect(absent.failures).toEqual([]);

    const result = gate.compareSuiteHealth({ core: green, product: absent });
    expect(result.status).toBe("inconclusive");
    expect(result.ok).toBe(false);
    expect(result.findings).toEqual([]);
    expect(gate.exitCodeFor(result.status)).toBe(2);
    expect(gate.formatSuiteHealthReport(result)).toContain("INCONCLUSIVE");
  });

  /**
   * A runner that EXISTS, exits non-zero and prints no report at all — the smallest honest stand-in
   * for the `127` shell and for a crash before the summary line. The verdict must be "I could not
   * tell", not "red": a red here would send someone hunting a test failure that was never observed.
   *
   * The stand-in is BUILT rather than borrowed from the system: `/bin/false` exists on Linux and not
   * on macOS, and a test whose meaning depends on which machine ran it proves nothing on either.
   */
  it("calls a runner that produced no report inconclusive, not red", () => {
    const silentRunner = join(greenRoot, "silent-runner.sh");
    writeFileSync(silentRunner, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const silent = suiteRun.runPackageSuite({ root: greenRoot, label: "product", runner: silentRunner }) as SuiteRunResult;
    expect(silent.ran).toBe(false);
    expect(silent.reason).toBe("no-report");
    expect(silent.exitCode).not.toBe(0);
    const result = gate.compareSuiteHealth({ core: green, product: silent });
    expect(result.status).toBe("inconclusive");
    expect(gate.exitCodeFor(result.status)).toBe(2);
  });

  /** A private sibling that is not checked out is not a failing product. */
  it("calls an ABSENT product tree inconclusive", () => {
    const missing = suiteRun.runPackageSuite({ root: join(greenRoot, "nowhere"), label: "product" }) as SuiteRunResult;
    expect(missing.ran).toBe(false);
    expect(missing.reason).toBe("package-absent");
    expect(gate.compareSuiteHealth({ core: green, product: missing }).status).toBe("inconclusive");
  });

  /**
   * The lookup the clone depends on: the runner lives in an ANCESTOR's store, never in the tree's own
   * (empty) `node_modules`. Asked from `packages/core`, it still has to be found.
   */
  it("finds the runner the way Node resolves it — by walking up", () => {
    expect(suiteRun.findRunner(join(greenRoot, "packages", "core"), "vitest")).toBe(
      join(greenRoot, "node_modules", ".bin", "vitest")
    );
    expect(suiteRun.findRunner(greenRoot, "definitely-not-a-real-binary-name")).toBeUndefined();
  });

  /**
   * "The suite said nothing" and "the suite said zero failures" are different facts. Conflating them is
   * how the last gate on this programme learned to report success by deadlocking.
   */
  it("distinguishes a missing report from a report of zero failures", () => {
    expect(suiteRun.parseSuiteReport("").summary).toBeUndefined();
    expect(green.summary).toBeDefined();
    expect(green.summary?.tests?.failed).toBe(0);
  });
});
