// Run after the workspace build. Missing dist is a setup failure, never a skipped regression.
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../../../", import.meta.url));
const run = promisify(execFile);
const resolver = "packages/studio/dist/module-scope.js";

// Keep this fixture outside the vouched module. It must never gain an exception.
const outsideWorker = [
  '// packages/agent-harness/dist/agents/search.js',
  'import { Worker } from "node:worker_threads";',
  'new Worker("fixed program", { eval: true });'
].join("\n");

async function checker() {
  const url = new URL("../../../../scripts/release/load-sites.mjs", import.meta.url).href;
  return await import(url) as {
    RESOLVER_MODULE: string;
    checkLoadSites(files: Record<string, string>): {
      problems: string[]; resolverSites: number;
      sites: Array<{ kind: string; module: string }>;
    };
  };
}

describe("search bundle load-site regression", () => {
  it("keeps the existing loader identity and still refuses a Worker outside it", async () => {
    const { RESOLVER_MODULE, checkLoadSites } = await checker();
    expect(RESOLVER_MODULE).toBe(resolver);
    const trusted = outsideWorker.replace("packages/agent-harness/dist/agents/search.js", resolver);
    const positive = checkLoadSites({ "positive.mjs": trusted });
    expect(positive.problems).toEqual([]);
    expect(positive.resolverSites).toBeGreaterThan(0);
    const negative = checkLoadSites({ "negative.mjs": `${trusted}\n${outsideWorker}` });
    expect(negative.problems).toHaveLength(1);
    expect(negative.problems[0]).toContain("(packages/agent-harness/dist/agents/search.js)");
    expect(negative.problems[0]).toContain("new Worker (worker) starts JavaScript outside");
    expect(negative.sites.filter((site) => site.kind === "worker")).toHaveLength(2);
  });

  it("builds the actual CLI bundle with its unchanged load-site post-check", async () => {
    for (const file of ["packages/cli/dist/index.js", "packages/studio/dist/worker/worker-main.js"]) {
      expect((await readFile(new URL(`../../../../${file}`, import.meta.url), "utf8")).length).toBeGreaterThan(0);
    }
    const result = await run(process.execPath, ["packages/cli/scripts/bundle.mjs"], {
      cwd: root, timeout: 180_000, maxBuffer: 8 * 1024 * 1024
    });
    expect(result.stdout).toContain("Bundle written to:");
    expect(result.stdout).toContain("runtime deps: none");
    expect(result.stderr).not.toContain("bundle failed:");
    const pkg = JSON.parse(await readFile(new URL("../../../../packages/cli/dist-bundle/package.json", import.meta.url), "utf8"));
    expect(pkg.bin.omega).toBe("./omega-launch.cjs");
    expect(JSON.stringify(pkg)).not.toContain("workspace:");
  }, 190_000);
});
