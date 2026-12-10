// The Kuzu Local page's minimal example against the REAL `kuzu` package: an embedded database on
// disk, no stand-in. CI does not install `kuzu`, so this runs only when OMEGA_TEST_KUZU_MODULES names
// a directory where `npm install kuzu@0.11.3` was run; the first test always runs and checks that
// the page shows an output block at all.
//
//   mkdir -p /tmp/kuzu-pkgs && npm install --prefix /tmp/kuzu-pkgs kuzu@0.11.3
//   OMEGA_TEST_KUZU_MODULES=/tmp/kuzu-pkgs node --import tsx --import ./examples/docs/_shared/preload.ts \
//     --test examples/docs/integrations/memory/m08/kuzu-local.optdep.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { pageOutputAfter, printedBy } from "../live-output.ts";
import { main } from "./kuzu-local.ts";

const PAGE = "docs/public-docs/integrations/memory/kuzu-local.md";
const EXAMPLE = "examples/docs/integrations/memory/m08/kuzu-local.ts";
const MODULES = process.env.OMEGA_TEST_KUZU_MODULES;

function resolveKuzu(): string | undefined {
  if (MODULES === undefined) return undefined;
  try {
    return createRequire(join(MODULES, "resolver.cjs")).resolve("kuzu");
  } catch {
    return undefined;
  }
}

const kuzu = resolveKuzu();

test("the page shows what the example prints", () => {
  assert.equal(pageOutputAfter(PAGE, EXAMPLE).length, 2);
});

test("the example prints the page's output on the real kuzu package", { skip: kuzu === undefined && "set OMEGA_TEST_KUZU_MODULES to a directory with kuzu installed" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-kuzu-"));
  try {
    const loadModule = () => import(pathToFileURL(kuzu!).href);
    // Kuzu reserves a large mmap address space by default; 1 GiB is plenty for three records.
    const options = { loadModule, maxDatabaseSize: 1024 ** 3 };
    const { result: hits, printed } = await printedBy(() => main(join(dir, "omega-kuzu"), options));
    assert.deepEqual(printed, pageOutputAfter(PAGE, EXAMPLE));
    assert.match(hits[1]!.reason ?? "", /1 hop away via "project atlas"/);
    console.log(`kuzu (embedded): ${printed.join(" | ")}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
