// Turn the generated conformance fixtures into release evidence: generate a TypeScript client,
// build it, run its conformance runner and its quickstart, and let
// `omega schema sdk-conformance-report` judge what ran, three ways.
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createOmegaSdkCodegenPlan, renderOmegaSdkCodegenFiles } from "@omega/core";
import { OPENAPI } from "./codegen.ts";
import { node, omega, tsc } from "./run-tools.ts";

const EMIT = "import('./dist/omega-sdk-client-conformance.js')"
  + ".then((runner) => runner.emitOmegaSdkConformanceResults())";

export async function main() {
  const work = await mkdtemp(join(tmpdir(), "omega-sdk-evidence-"));
  const sdk = join(work, "sdks", "generated");
  const ts = join(sdk, "typescript");
  try {
    const plan = createOmegaSdkCodegenPlan({ languages: ["typescript"], openApiDocument: OPENAPI });
    for (const file of renderOmegaSdkCodegenFiles(plan)) {
      await mkdir(dirname(join(sdk, file.path)), { recursive: true });
      await writeFile(join(sdk, file.path), file.content);
    }
    const build = tsc(ts); // (1)
    const built = build.status === 0 ? "clean" : "tsc reported type errors";
    console.log(`build: ${built}, dist/ written`);

    const runner = node(ts, ["-e", EMIT], { // (2)
      OMEGA_SDK_CONFORMANCE_MANIFEST: join(sdk, "omega-sdk-client-conformance.json"),
      OMEGA_SDK_CONFORMANCE_RESULTS: join(work, "typescript.results.json")
    });
    const results = JSON.parse(await readFile(join(work, "typescript.results.json"), "utf8"));
    const ran = results.fixtures.map((fixture: { id: string }) => fixture.id).join(", ");
    console.log(`runner: ${results.status} (${ran})`);

    const quickstart = node(ts, ["examples/quickstart.mjs"]); // (3)
    await writeFile(join(work, "typescript.quickstart.json"), JSON.stringify({
      protocol: "omega-sdk-conformance-results/v0",
      kind: "quickstart",
      language: "typescript",
      status: quickstart.status === 0 ? "passed" : "failed",
      runner: "node examples/quickstart.mjs"
    }));
    console.log(`quickstart: ${quickstart.stdout.trim()}`);

    const report = (...evidence: string[]) => {
      const args = ["--generated-dir", "sdks/generated", ...evidence, "--check"];
      const run = omega(work, "schema", "sdk-conformance-report", ...args); // (4)
      const flags = evidence.filter((arg) => arg.startsWith("--")).join(" ");
      console.log(`${flags}: exit ${run.status}`);
      for (const line of run.stdout.trim().split("\n")) console.log(`  ${line}`);
      return run;
    };
    const runnerOnly = report("--results", "typescript.results.json");
    const both = report(
      "--results", "typescript.results.json",
      "--quickstart-results", "typescript.quickstart.json"
    );
    const typed = report( // (5)
      "--result", "typescript:passed:2:ci-log",
      "--quickstart-results", "typescript.quickstart.json"
    );
    return { plan, build, runner, results, quickstart, runnerOnly, both, typed };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
