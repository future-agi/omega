import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterAll, describe, expect, it, vi } from "vitest";

/**
 * The CI half of `docs/programs/memory-eval/parity/check-vendor-parity.mjs`.
 *
 * The private product builds its memory layer from a hand-synced clone of this repository, not from
 * `@omega/core` as a dependency. That clone has silently disagreed with this tree three times in one
 * programme, and each time a person noticed. This file is the mechanism that replaces the person.
 *
 * The synthetic blocks come first and matter most. A comparison tool fails SILENTLY: if the scope
 * rule stops matching, or the exception matcher starts matching everything, the summary still reads
 * "0 undeclared" and the gate is decorative. So the machinery is driven against fabricated trees
 * where the right answer is known, and only then run against the real ones.
 *
 * The real-tree block is conditional on the product checkout being present, because it is a PRIVATE
 * sibling and `CLAUDE.md` forbids requiring one. Absent, the declaration file is still fully
 * validated — malformed or unowned entries fail here on any machine.
 */
const parity = await import("../../../docs/programs/memory-eval/parity/check-vendor-parity.mjs");
const surface = await import("../../../docs/programs/memory-eval/parity/check-surface-parity.mjs");
const publicSurface = await import("../../../docs/programs/memory-eval/parity/public-surface.mjs");

const SRC = join("packages", "core", "src");
const DIST = join("packages", "core", "dist");
const temporaries: string[] = [];

function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "omega-parity-"));
  temporaries.push(root);
  for (const [relative, contents] of Object.entries(files)) {
    const absolute = join(root, SRC, relative);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, contents);
  }
  return root;
}

function writeAt(root: string, relative: string, contents: string): void {
  const absolute = join(root, relative);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, contents);
}

/**
 * A synthetic tree with a BUILT `packages/core/dist`, for the public-surface half.
 *
 * The dist is hand-written rather than compiled on purpose: the point of a synthetic tree is that the
 * right answer is known before the tool runs, and a `tsc` invocation in the middle would make the
 * fixture depend on the thing being tested. `packages/core/package.json` carries `type: module`
 * because Node resolves module format from the nearest manifest, and without it a hand-written
 * `dist/index.js` would be parsed as CommonJS and every `export *` would be a syntax error — a
 * failure that looks like a broken checker rather than a broken fixture.
 */
function builtTree(modules: Record<string, { js: string; dts: string }>, barrelSpecifiers: string[]): string {
  const root = mkdtempSync(join(tmpdir(), "omega-surface-"));
  temporaries.push(root);
  writeAt(root, join("packages", "core", "package.json"), JSON.stringify({ name: "@omega/core", type: "module" }));
  writeAt(root, join(SRC, "index.ts"), barrel(...barrelSpecifiers));
  const lines = barrelSpecifiers.map((specifier) => `export * from "${specifier}";`).join("\n");
  writeAt(root, join(DIST, "index.js"), `${lines}\n`);
  writeAt(root, join(DIST, "index.d.ts"), `${lines}\n`);
  for (const [name, { js, dts }] of Object.entries(modules)) {
    writeAt(root, join(SRC, `${name}.ts`), js);
    writeAt(root, join(DIST, `${name}.js`), js);
    writeAt(root, join(DIST, `${name}.d.ts`), dts);
  }
  return root;
}

/**
 * These blocks use the DEFAULT surface read, which runs `node` in a child process per tree.
 *
 * That is not only for isolation. An in-process `import()` of a fixture's `dist/index.js` is
 * intercepted by Vite's module pipeline and fails to resolve a path outside the project root — so the
 * in-process read cannot see a synthetic tree at all, and a fixture that "passed" by silently reading
 * nothing would be worse than no fixture. The child process is a plain Node loader, which is also
 * exactly what a customer's runtime is.
 */

const barrel = (...specifiers: string[]) =>
  specifiers.map((specifier) => `export * from "${specifier}";`).join("\n");

/** A reason long enough and specific enough to satisfy the declaration contract. */
const GOOD_REASON =
  "The product's clone predates this module and the owning lane has recorded the gap with its measurement.";

afterAll(() => {
  for (const root of temporaries) rmSync(root, { recursive: true, force: true });
});

describe("memory parity scope", () => {
  it("selects the memory layer by rule, so a new memory file is covered the day it lands", () => {
    expect(parity.isMemorySource(join("memory.ts"))).toBe(true);
    expect(parity.isMemorySource(join("harness-os-memory-rank.ts"))).toBe(true);
    expect(parity.isMemorySource(join("harness-os", "memory-lexical", "bm25.ts"))).toBe(true);
    expect(parity.isMemorySource(join("harness-os", "memory-eval", "report.ts"))).toBe(true);
  });

  it("does not drag in the rest of the package", () => {
    expect(parity.isMemorySource(join("index.ts"))).toBe(false);
    expect(parity.isMemorySource(join("types.ts"))).toBe(false);
    expect(parity.isMemorySource(join("harness-os", "society", "mesh.ts"))).toBe(false);
    expect(parity.isMemorySource(join("memory.js"))).toBe(false);
  });

  it("reads only the memory specifiers out of the barrel, not every export in the package", () => {
    const root = tree({
      "index.ts": barrel("./society.js", "./memory-explain.js", "./harness-os-memory-rank.js"),
    });
    expect(parity.memoryBarrelExports(root)).toEqual(["./harness-os-memory-rank.js", "./memory-explain.js"]);
  });
});

/**
 * A gate that compares nothing must not exit 0.
 *
 * This one did, and it did so from the invocation this programme uses most: run from an ISOLATED
 * WORKTREE, `DEFAULT_PRODUCT_ROOT` is derived from the gate's own location, the worktree has no
 * private sibling, and the answer was "0 findings" over 0 files. The same command answered 33 from a
 * clean tree with `--product` and 24 from the dirty checkout. Three numbers for one question, and the
 * cheapest one to obtain was the one that said everything was fine.
 */
describe("memory parity refuses to compare nothing", () => {
  const core = tree({ "memory.ts": "export const law = 1;\n", "index.ts": barrel("./memory.js") });

  it("fails when the product tree is absent, rather than passing quietly", () => {
    const result = parity.checkParity({ coreRoot: core, productRoot: join(core, "no-such-product"), exceptions: [] });
    expect(result.productPresent).toBe(false);
    expect(result.ok).toBe(false);
    expect(result.findings.map((finding: { kind: string }) => finding.kind)).toEqual(["product-absent"]);
    expect(result.findings[0].detail).toContain("This run gated NOTHING");
  });

  it("fails when the product tree exists but holds no memory source at all", () => {
    // A half-copied clone, or a scope rule that has stopped matching. Both used to read as a clean
    // comparison; the emptiness is now the finding.
    const product = tree({ "society.ts": "export const society = 1;\n", "index.ts": barrel("./society.js") });
    const result = parity.checkParity({ coreRoot: core, productRoot: product, exceptions: [] });
    expect(result.stats.compared).toBe(0);
    expect(result.findings.some((finding: { kind: string }) => finding.kind === "nothing-compared")).toBe(true);
    expect(result.ok).toBe(false);
  });

  it("cannot be declared away — an emptiness is not a divergence", () => {
    const declaration = {
      kind: "product-absent",
      path: join(core, "no-such-product"),
      status: "open-drift",
      owner: "someone",
      reason: GOOD_REASON,
    };
    // The structural validator rejects the kind outright, so there is no ledger entry that makes a
    // vacuous run green.
    expect(parity.validateExceptions([declaration])).not.toEqual([]);
    const result = parity.checkParity({ coreRoot: core, productRoot: join(core, "no-such-product"), exceptions: [declaration] });
    expect(result.ok).toBe(false);
  });

  /**
   * The exit code is the thing that gets quoted, and it is produced by the CLI rather than by
   * `checkParity`. Asserting the return value alone would leave the flattering caller unproven, which
   * is the exact shape of the defect.
   */
  it("exits 1 from the CLI with no product, and 0 only when the run says out loud that it gated nothing", () => {
    const gate = join(parity.CORE_ROOT, "docs", "programs", "memory-eval", "parity", "check-vendor-parity.mjs");
    const absent = join(core, "no-such-product");
    const run = (extra: string[]) =>
      spawnSync(process.execPath, [gate, `--product=${absent}`, ...extra], { encoding: "utf8" });
    const refused = run([]);
    expect(refused.status).toBe(1);
    expect(refused.stdout).toContain("product-absent");
    const allowed = run(["--allow-absent-product"]);
    expect(allowed.status).toBe(0);
    expect(allowed.stdout).toContain("is not evidence of parity");
  });
});

describe("memory parity detection", () => {
  const core = tree({
    "memory.ts": "export const law = 1;\n",
    "memory-explain.ts": "export const explain = 1;\n",
    "index.ts": barrel("./memory.js", "./memory-explain.js"),
  });

  it("passes when the two trees agree", () => {
    const product = tree({
      "memory.ts": "export const law = 1;\n",
      "memory-explain.ts": "export const explain = 1;\n",
      "index.ts": barrel("./memory.js", "./memory-explain.js"),
    });
    const result = parity.checkParity({ coreRoot: core, productRoot: product, exceptions: [] });
    expect(result.findings).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.stats.identical).toBe(2);
  });

  it("fails on an undeclared content drift", () => {
    const product = tree({
      "memory.ts": "export const law = 2;\n",
      "memory-explain.ts": "export const explain = 1;\n",
      "index.ts": barrel("./memory.js", "./memory-explain.js"),
    });
    const result = parity.checkParity({ coreRoot: core, productRoot: product, exceptions: [] });
    expect(result.findings.map((f: { kind: string; path: string }) => [f.kind, f.path])).toEqual([
      ["content-drift", join(SRC, "memory.ts")],
    ]);
    expect(result.ok).toBe(false);
  });

  it("fails on an undeclared file the product is missing, and on one only it has", () => {
    const product = tree({
      "memory.ts": "export const law = 1;\n",
      "memory-extra.ts": "export const extra = 1;\n",
      "index.ts": barrel("./memory.js", "./memory-explain.js"),
    });
    const result = parity.checkParity({ coreRoot: core, productRoot: product, exceptions: [] });
    expect(result.findings.map((f: { kind: string }) => f.kind).sort()).toEqual(["product-missing", "product-only"]);
  });

  /**
   * The finding the file-content comparison cannot make, and the reason this half exists: the
   * product's real tree carries `memory-lexical-recall.ts` byte-identical to this one and does not
   * re-export it, so the code ships and no consumer can import it.
   */
  it("fails when a module is byte-identical but unreachable from the product's barrel", () => {
    const product = tree({
      "memory.ts": "export const law = 1;\n",
      "memory-explain.ts": "export const explain = 1;\n",
      "index.ts": barrel("./memory.js"),
    });
    const result = parity.checkParity({ coreRoot: core, productRoot: product, exceptions: [] });
    expect(result.stats.identical).toBe(2);
    expect(result.findings.map((f: { kind: string; path: string }) => [f.kind, f.path])).toEqual([
      ["export-missing", "./memory-explain.js"],
    ]);
  });
});

describe("memory parity declarations", () => {
  const core = tree({ "memory.ts": "export const law = 1;\n", "index.ts": barrel("./memory.js") });
  const product = tree({ "memory.ts": "export const law = 2;\n", "index.ts": barrel("./memory.js") });
  const productSha256 = parity.hashFile(product, join(SRC, "memory.ts"));

  const declaration = {
    kind: "content-drift",
    path: join(SRC, "memory.ts"),
    status: "open-drift",
    owner: "memory re-sync lane",
    reason: GOOD_REASON,
    productSha256,
  };

  it("accepts a divergence declared with a reason and a pinned product hash", () => {
    const result = parity.checkParity({ coreRoot: core, productRoot: product, exceptions: [declaration] });
    expect(result.findings).toEqual([]);
    expect(result.ok).toBe(true);
  });

  /**
   * The whole point. A declared divergence licenses ONE known difference. Editing the product's
   * copy again produces a different difference wearing the same declaration, and that is exactly
   * how this drifted three times.
   */
  it("fails when the product's copy changes AFTER the divergence was declared", () => {
    const edited = tree({ "memory.ts": "export const law = 3;\n", "index.ts": barrel("./memory.js") });
    const result = parity.checkParity({ coreRoot: core, productRoot: edited, exceptions: [declaration] });
    expect(result.findings.map((f: { kind: string }) => f.kind)).toEqual(["declaration-violated"]);
    expect(result.findings[0].detail).toContain("NOT the one this exception licenses");
    expect(result.ok).toBe(false);
  });

  it("fails when a substring assertion stops describing the product's copy", () => {
    const result = parity.checkParity({
      coreRoot: core,
      productRoot: product,
      exceptions: [{ ...declaration, productAbsent: ["law"] }],
    });
    expect(result.findings[0].detail).toContain("declared absent from the product but present");
  });

  it("fails on a declaration whose divergence has healed, so the list cannot outlive its cause", () => {
    const healed = tree({ "memory.ts": "export const law = 1;\n", "index.ts": barrel("./memory.js") });
    const result = parity.checkParity({ coreRoot: core, productRoot: healed, exceptions: [declaration] });
    expect(result.findings).toEqual([]);
    expect(result.stale.map((entry: { path: string }) => entry.path)).toEqual([join(SRC, "memory.ts")]);
    expect(result.ok).toBe(false);
  });

  it("rejects a reason that restates the drift instead of licensing it", () => {
    const problems = parity.validateExceptions([{ ...declaration, reason: "out of sync, will fix" }]);
    expect(problems.map((p: { problem: string }) => p.problem).join(" ")).toMatch(/reason/i);
    expect(problems.length).toBeGreaterThan(0);
  });

  it("rejects a divergence nobody owns, and a content drift with no pinned hash", () => {
    expect(parity.validateExceptions([{ ...declaration, owner: "" }])).toHaveLength(1);
    expect(parity.validateExceptions([{ ...declaration, productSha256: undefined }])).toHaveLength(1);
  });
});

/**
 * THE PUBLIC-SURFACE HALF.
 *
 * The content half and the specifier half both passed on a tree where `explainMemoryRecall` could not
 * be imported from `@omega/core`, because a specifier is an atom: the line is either there or not, and
 * which NAMES the module behind it publishes is invisible. Every advantage this programme claims is
 * claimed as a name a caller imports, so these tests drive the comparison at the level of names.
 *
 * Each block below is here because it was RUN INVERTED FIRST — the fixture built so the assertion
 * should fail — and it did. A check that cannot fail is not evidence.
 */
/**
 * TIMEOUT, and why it is 120s rather than vitest's 5s default.
 *
 * These two blocks walk BOTH real trees. Since the scope rule stopped matching filenames and started
 * resolving the import graph -- the change that made `sqlite.ts` visible and, one day earlier, would
 * have made the leaked tenancy module visible -- coverage went from 294 files to 566 per tree, and a
 * full run measures 82.5s. The default budget turned every assertion in here into a timeout, which
 * reads exactly like a broken gate and is instead a gate doing more work.
 *
 * The number is a ceiling, not a target: it must fail if the walk regresses into minutes, so do not
 * raise it to make a slow run pass. The synthetic-fixture blocks above keep the default budget
 * deliberately -- they are milliseconds, and a slow fixture there IS a defect.
 */
const REAL_TREE_TIMEOUT_MS = 120_000;

describe("public surface parity", () => {
  vi.setConfig({ testTimeout: REAL_TREE_TIMEOUT_MS });
  const memoryModule = {
    js: "export function explainMemoryRecall() { return 1; }\n",
    dts: "export declare function explainMemoryRecall(): number;\n",
  };
  const otherModule = { js: "export function globMatch() { return 1; }\n", dts: "export declare function globMatch(): number;\n" };

  it("passes when both built barrels publish the same names", async () => {
    const core = builtTree({ "memory-explain": memoryModule }, ["./memory-explain.js"]);
    const product = builtTree({ "memory-explain": memoryModule }, ["./memory-explain.js"]);
    const result = await surface.checkSurfaceParity({ coreRoot: core, productRoot: product });
    expect(result.findings).toEqual([]);
    expect(result.stats.inScopeMissing).toBe(0);
    expect(result.ok).toBe(true);
  });

  /**
   * The finding neither existing half can make. The module is byte-identical and PRESENT in the
   * product's tree; only the barrel line is missing, so `import { explainMemoryRecall }` yields
   * `undefined` and the caller is correct only by the accident that `undefined` is falsy.
   */
  it("fails when a memory name is reachable from core's barrel and not from the product's", async () => {
    const core = builtTree({ "memory-explain": memoryModule }, ["./memory-explain.js"]);
    const product = builtTree({ "memory-explain": memoryModule }, []);
    const result = await surface.checkSurfaceParity({ coreRoot: core, productRoot: product });
    expect(result.findings.map((f: { kind: string; name: string }) => [f.kind, f.name])).toEqual([
      ["surface-missing", "explainMemoryRecall"],
    ]);
    expect(result.stats.inScopeMissing).toBe(1);
    expect(result.ok).toBe(false);
  });

  /**
   * Scope is a union, and this is the clause that is easy to get wrong. `createBitemporalEnvelope`
   * does not match `/memor|rank|fus|interleav/i` — it is in scope because the MODULE that declares it
   * is a memory source. Without this clause the temporal barrel's 41 unreachable names would have
   * been counted as 8, and the gate would have called the other 33 somebody else's problem.
   */
  it("is in scope by the owning module, not only by how the name is spelled", async () => {
    const temporal = {
      js: "export function createBitemporalEnvelope() { return 1; }\n",
      dts: "export declare function createBitemporalEnvelope(): number;\n",
    };
    const core = builtTree({ "harness-os-memory-temporal": temporal }, ["./harness-os-memory-temporal.js"]);
    const product = builtTree({ "harness-os-memory-temporal": temporal }, []);
    const result = await surface.checkSurfaceParity({ coreRoot: core, productRoot: product });
    expect(result.findings.map((f: { name: string }) => f.name)).toEqual(["createBitemporalEnvelope"]);
    expect(result.ok).toBe(false);
  });

  /**
   * A TYPE-only name has no runtime existence, so the runtime half is blind to it by construction.
   * An integrator writing typed code against the product cannot work around a type it cannot name.
   */
  it("fails on a type-only memory name that the runtime comparison cannot see", async () => {
    const typeOnly = { js: "export {};\n", dts: "export interface MemoryRecallLaw { id: string }\n" };
    const core = builtTree({ "memory-law": typeOnly }, ["./memory-law.js"]);
    const product = builtTree({ "memory-law": { js: "export {};\n", dts: "export {};\n" } }, ["./memory-law.js"]);
    const result = await surface.checkSurfaceParity({ coreRoot: core, productRoot: product });
    expect(result.stats.runtimeMissing).toBe(0);
    expect(result.findings.map((f: { surface: string; name: string }) => [f.surface, f.name])).toEqual([
      ["type", "MemoryRecallLaw"],
    ]);
    expect(result.ok).toBe(false);
  });

  it("records a non-memory name as informational rather than failing a memory gate on it", async () => {
    const core = builtTree({ "glob-match": otherModule }, ["./glob-match.js"]);
    const product = builtTree({ "glob-match": otherModule }, []);
    const result = await surface.checkSurfaceParity({ coreRoot: core, productRoot: product });
    expect(result.findings).toEqual([]);
    expect(result.informational.map((f: { name: string }) => f.name)).toContain("globMatch");
    expect(result.ok).toBe(true);
  });

  /**
   * NOT BUILT IS NOT A PASS. This is the failure mode that makes a comparison tool worthless: read a
   * surface off a tree with no `dist/`, get an empty set, diff two empty sets, report parity.
   */
  it("refuses to report parity when either side is not built", async () => {
    const core = builtTree({ "memory-explain": memoryModule }, ["./memory-explain.js"]);
    const unbuilt = tree({ "memory-explain.ts": memoryModule.js, "index.ts": barrel("./memory-explain.js") });
    const result = await surface.checkSurfaceParity({ coreRoot: core, productRoot: unbuilt });
    expect(result.built).toBe(false);
    expect(result.findings.map((f: { kind: string }) => f.kind)).toEqual(["not-built"]);
    expect(result.ok).toBe(false);
  });

  /**
   * A declaration that says "the module is absent" stops being true the moment the source is ported,
   * and at that point the remaining fix is a one-line barrel edit. The licence must expire by itself:
   * this is the asymmetric-pin idea from the content half applied to the surface.
   */
  it("fails a productModuleAbsent declaration once the module has actually been ported", async () => {
    const core = builtTree({ "glob-match": otherModule }, ["./glob-match.js"]);
    const product = builtTree({ "glob-match": otherModule }, []);
    const declaration = {
      kind: "surface-missing",
      path: "./glob-match.js",
      status: "open-drift",
      owner: "files lane",
      reason: GOOD_REASON,
      productModuleAbsent: true,
    };
    const result = await surface.checkSurfaceParity({
      coreRoot: core,
      productRoot: product,
      exceptions: [declaration],
    });
    expect(result.findings.map((f: { kind: string }) => f.kind)).toEqual(["declaration-violated"]);
    expect(result.findings[0].detail).toContain("EXISTS in the product's tree");
    expect(result.ok).toBe(false);
  });

  it("attributes a name to the module that DECLARES it, for types as well as values", async () => {
    const core = builtTree(
      { "memory-explain": memoryModule, "memory-law": { js: "export {};\n", dts: "export interface MemoryRecallLaw { id: string }\n" } },
      ["./memory-explain.js", "./memory-law.js"],
    );
    const owners = await publicSurface.declarationOwners(core);
    expect(owners?.get("explainMemoryRecall")).toBe("./memory-explain.js");
    expect(owners?.get("MemoryRecallLaw")).toBe("./memory-law.js");
  });

  it("rejects a surface declaration with no owner or no usable reason, like every other kind", () => {
    const base = { kind: "surface-missing", path: "./glob-match.js", status: "open-drift", owner: "files lane", reason: GOOD_REASON };
    expect(parity.validateExceptions([base])).toEqual([]);
    expect(parity.validateExceptions([{ ...base, owner: "" }])).toHaveLength(1);
    expect(parity.validateExceptions([{ ...base, reason: "todo" }])).toHaveLength(1);
  });
});

describe("memory parity against the real trees", () => {
  vi.setConfig({ testTimeout: REAL_TREE_TIMEOUT_MS });
  const exceptions = parity.loadExceptions();
  /**
   * `OMEGA_PRODUCT_ROOT` is honoured here for the same reason the CLI honours it, and the reason is
   * not convenience. Run from an ISOLATED WORKTREE — the only place this programme accepts a
   * measurement from — the default sibling path resolves relative to THAT tree and finds nothing, so
   * these assertions silently skip and a green run means "we did not look". The env var is what lets
   * the comparison run at a committed sha against the real product, which is also the wiring
   * PRODUCT-PARITY.md §8 asks for on the side where the vendor always exists.
   */
  const productRoot = process.env.OMEGA_PRODUCT_ROOT ?? parity.DEFAULT_PRODUCT_ROOT;
  const result = parity.checkParity({ exceptions, productRoot });

  it("declares every exception with an owner, a status and a usable reason", () => {
    expect(parity.validateExceptions(exceptions)).toEqual([]);
  });

  it("licenses only what is structurally permanent — everything else is recorded, not blessed", () => {
    const permanent = exceptions.filter((entry: { status: string }) => entry.status === "permanent");
    // The complete release vendor healed the historic boundaries: the measured 2026-09-10
    // source comparison has360/360 identical files and no licensed divergence. Any new permanent
    // exception now requires an explicit policy change; retain the stale-entry detector below.
    expect(permanent).toHaveLength(0);
  });

  /**
   * The ratchet. `open-drift` entries are accidents that have been written down so they cannot get
   * worse in silence; they are not permission to add more. Raising this number is a deliberate edit
   * to a test, which is the smallest amount of friction that still counts as a decision.
   */
  it("does not let the recorded drift grow", () => {
    const open = exceptions.filter((entry: { status: string }) => entry.status === "open-drift");
    expect(open).toHaveLength(0);
  });

  it("covers a non-trivial memory layer — a scope rule that matches nothing reports success", () => {
    expect(parity.listMemorySources(parity.CORE_ROOT).length).toBeGreaterThan(200);
    expect((parity.memoryBarrelExports(parity.CORE_ROOT) ?? []).length).toBeGreaterThan(30);
  });

  it.runIf(result.productPresent)(
    "has no undeclared divergence between core and the product's vendored clone",
    () => {
      expect(
        { findings: result.findings, stale: result.stale },
        `\n${parity.formatReport(result)}\n\nReproduce with:\n` +
          `  node docs/programs/memory-eval/parity/check-vendor-parity.mjs\n` +
          `Read docs/programs/memory-eval/PRODUCT-PARITY.md before declaring anything new.\n`,
      ).toEqual({ findings: [], stale: [] });
    },
  );

  /**
   * THE CLAIM, AS A TEST. Every advantage this programme states over cognee — the explanation surface,
   * the portable bundle, the promotion queue, the bi-temporal split — is stated as a name a caller
   * imports. If any memory name is reachable from this repository's built barrel and not from the
   * product's, then the advantage exists here and not where it ships, and the honest thing is a red
   * build rather than a page that describes a tree nobody installs.
   *
   * Gated at ZERO with no exception list, unlike every other kind in this file. That is deliberate: an
   * exception list for this would be a list of advantages we do not actually ship.
   */
  it.runIf(result.productPresent)("reaches every memory name from the product's built barrel too", async () => {
    const surfaceResult = await surface.checkSurfaceParity({
      coreRoot: parity.CORE_ROOT,
      productRoot: result.productRoot,
      exceptions,
    });
    if (!surfaceResult.built) {
      // An unbuilt tree is reported, never silently passed — but it is also not this test's failure to
      // own, so it is named explicitly instead of asserted around.
      expect(surfaceResult.findings.map((f: { kind: string }) => f.kind)).toEqual(["not-built"]);
      return;
    }
    expect(
      surfaceResult.findings,
      `\n${surface.formatSurfaceReport(surfaceResult)}\n${surface.summarizeSurface(surfaceResult)}\n\nReproduce with:\n` +
        `  node docs/programs/memory-eval/parity/check-vendor-parity.mjs --verbose\n` +
        `A memory name core's barrel publishes and the product's does not is an advantage an integrator\n` +
        `cannot reach. Add the export to the product's packages/core/src/index.ts; do not declare it.\n`,
    ).toEqual([]);
  });

  /**
   * The out-of-scope ratchet. 65 names from the file, plugin, surface-attestation and managed-agent
   * families are unreachable from the product's barrel because those modules were never ported at all.
   * They are not this gate's to fail on, and they are not nothing either — so the number is pinned.
   * It may shrink freely; growing it is an edit to this line.
   */
  it.runIf(result.productPresent)("does not let the other families' unreachable surface grow", async () => {
    const surfaceResult = await surface.checkSurfaceParity({
      coreRoot: parity.CORE_ROOT,
      productRoot: result.productRoot,
      exceptions,
    });
    if (!surfaceResult.built) return;
    expect(surfaceResult.stats.runtimeMissing).toBeLessThanOrEqual(65);
    expect(surfaceResult.stats.typeMissing).toBeLessThanOrEqual(123);
  });
});
