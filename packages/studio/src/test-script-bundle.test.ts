// Two Studio fixtures (project-core-conditions and project-core-links) start the CLI's bundled worker. The repository
// does not keep that bundle, and only packages/cli/scripts/bundle.mjs builds it. Studio's test script builds it before
// vitest runs, so a fresh checkout, `pnpm verify` and `pnpm --filter @omega/studio test` all start the worker built from
// the same source. Without a workspace build, bundle.mjs stops first with a message that names the missing build.
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

const read = (relative: string) => readFile(new URL(relative, import.meta.url), "utf8");

describe("Studio's test script builds the CLI bundle its fixtures start", () => {
  it("runs bundle.mjs before vitest", async () => {
    const pkg = JSON.parse(await read("../package.json")) as { scripts: Record<string, string> };
    expect(pkg.scripts["test"]).toBe("node ../cli/scripts/bundle.mjs && vitest run");
  });

  it("the worker the fixtures start is the file bundle.mjs writes", async () => {
    const fixture = await read("./project-core-conditions.fixture.mjs");
    expect(fixture).toContain('new URL("../../cli/dist-bundle/studio-worker.mjs", import.meta.url)');
    const bundle = await read("../../cli/scripts/bundle.mjs");
    expect(bundle).toContain("const outDir = path.join(cliDir, 'dist-bundle');");
    expect(bundle).toContain("const studioWorkerFile = path.join(outDir, 'studio-worker.mjs');");
  });
});
