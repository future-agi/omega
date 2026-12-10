// Runs the search command help/upgrading tells a reader to run from their project's root, read from the page
// itself, in a scratch project: it finds the upgrade-relevant names in .ts, .js, .mjs and .cjs files and skips
// node_modules and other file types.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

const REPO = resolve(import.meta.dirname, "../../../../..");
const MARKER = "<!-- verified-by: examples/docs/help/hl3/upgrading/search-your-code.test.ts -->\n```bash\n";

function pageCommand(): string {
  const page = readFileSync(join(REPO, "docs/public-docs/help/upgrading.md"), "utf8");
  const start = page.indexOf(MARKER);
  assert.ok(start >= 0, "help/upgrading shows the search command under this test's marker");
  const body = start + MARKER.length;
  return page.slice(body, page.indexOf("\n```", body));
}

test("the search command finds each upgrade-relevant use in your code, and nothing in node_modules", () => {
  const command = pageCommand();
  assert.match(command, /^grep -rnE '/);
  const dir = mkdtempSync(join(tmpdir(), "omega-hl3-search-"));
  try {
    const files: Record<string, string> = {
      "src/memory-server.ts": "const handler = createMemoryBackendHttpHandler(backend, { token });\n",
      "src/fleet-server.ts": "const ledger = createLedgerHttpHandler(createSelfImprovementLedger());\n",
      "src/own-handler.ts": "const guard = remoteBearerGuard({ token }, \"my-handler\");\n",
      "src/fleet-team.ts": "const share = (c: MultiGoalCapability) => plane.publish(c); // plane: OmegaRemoteCapabilityPlane\n",
      "src/models.mjs": "const pool = createModelPoolHttpHandler(createEvolutionaryModelPool(ids));\n",
      "src/approvals.mjs": "const controller = new PermissionController({ store });\n",
      "src/report.cjs": "const result = await app.runJson(prompt, schema);\n",
      "src/tracing.js": "const exporter = new FutureAgiTraceExporter({ endpoint });\n",
      "src/tool-input.ts": "const ok = input.hasOwnProperty(\"city\");\n",
      "src/unrelated.ts": "export const answer = 42;\n",
      "docs/notes.md": "createMemoryBackendHttpHandler is named in prose only.\n",
      "docs/fleet.md": "createCapabilityPlaneHttpHandler is named in prose only.\n",
      "node_modules/dep/index.js": "createMemoryBackendHttpHandler(backend);\n",
      "node_modules/fleet/index.js": "createCapabilityRegistryHttpHandler(registry);\n"
    };
    for (const [file, text] of Object.entries(files)) {
      mkdirSync(join(dir, file, ".."), { recursive: true });
      writeFileSync(join(dir, file), text);
    }
    const run = spawnSync("sh", ["-c", command], { cwd: dir, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    const found = run.stdout.trim().split("\n").map((line) => line.split(":")[0]).sort();
    assert.deepEqual(found, [
      "./src/approvals.mjs",
      "./src/fleet-server.ts",
      "./src/fleet-team.ts",
      "./src/memory-server.ts",
      "./src/models.mjs",
      "./src/own-handler.ts",
      "./src/report.cjs",
      "./src/tool-input.ts",
      "./src/tracing.js"
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
