import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const checker = path.join(scriptsDir, "check-product-boundary.mjs");
const fixturesDir = path.join(scriptsDir, "fixtures", "product-boundary");
const repositoryPolicy = JSON.parse(readFileSync(path.join(scriptsDir, "..", "product-boundary.json"), "utf8"));
const productionSemanticPrivatePaths = repositoryPolicy.semanticPrivatePaths;

function runFixture(name) {
  const result = spawnSync(process.execPath, [checker, "--root", path.join(fixturesDir, name)], {
    encoding: "utf8"
  });
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`
  };
}

function writeJson(filePath, value) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function createTemporaryFixture({ privatePath, dependency, source, semanticPrivatePaths, semanticFiles = {} }) {
  const root = mkdtempSync(path.join(tmpdir(), "omega-product-boundary-"));
  writeFileSync(path.join(root, "BOUNDARY.md"), "# Fixture\n");
  writeJson(path.join(root, "package.json"), {
    name: "@fixture/root",
    version: "1.0.0"
  });
  writeJson(path.join(root, "product-boundary.json"), {
    schemaVersion: 1,
    status: "complete",
    boundaryDocument: "BOUNDARY.md",
    includeRootPackage: true,
    workspacePackageRoots: ["packages"],
    privatePaths: ["apps", "packages/server", "packages/billing", "deploy"],
    privatePackageNames: ["@omega/server", "@omega/billing"],
    semanticPrivatePaths,
    packSurface: { forbiddenPaths: ["**/private/**"] },
    packages: [
      { path: ".", name: "@fixture/root", classification: "managed" },
      { path: "packages/framework", name: "@fixture/framework", classification: "framework" }
    ]
  });
  writeJson(path.join(root, "packages/framework/package.json"), {
    name: "@fixture/framework",
    version: "1.0.0",
    dependencies: dependency ? { [dependency]: "1.0.0" } : {}
  });
  if (source) {
    const sourcePath = path.join(root, "packages/framework/src/index.ts");
    mkdirSync(path.dirname(sourcePath), { recursive: true });
    writeFileSync(sourcePath, source);
  }
  if (privatePath) {
    writeJson(path.join(root, privatePath, "package.json"), {
      name: "@fixture/private-path",
      version: "1.0.0"
    });
  }
  for (const [relativePath, contents] of Object.entries(semanticFiles)) {
    const filePath = path.join(root, relativePath);
    mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileSync(filePath, contents);
  }
  return root;
}

function runTemporaryFixture(options) {
  const root = createTemporaryFixture(options);
  try {
    return runChecker(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function runChecker(root) {
  const result = spawnSync(process.execPath, [checker, "--root", root], { encoding: "utf8" });
  return {
    status: result.status,
    output: `${result.stdout}${result.stderr}`
  };
}

test("accepts managed-to-framework dependencies and a clean framework pack", () => {
  const result = runFixture("valid");

  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /product-boundary: PASS/);
  assert.match(result.output, /2 framework, 2 managed, 0 mixed/);
});

test("fails a framework-to-managed dependency", () => {
  const result = runFixture("framework-to-managed");

  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /\[dependency-direction\]/);
  assert.match(result.output, /@fixture\/framework/);
  assert.match(result.output, /depends on managed package @fixture\/managed/);
});

test("fails a forbidden managed path in the actual npm pack surface", () => {
  const result = runFixture("forbidden-pack-path");

  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /\[pack-surface\]/);
  assert.match(result.output, /pack\/harness-os\/managed\/worker\.js/);
  assert.match(result.output, /\*\*\/harness-os\/managed\/\*\*/);
});

test("rejects parsed static, export-from, import-equals, and dynamic imports across workspace packages", () => {
  const result = runFixture("relative-source-import");

  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /\[relative-source-import\]/);
  assert.match(result.output, /apps\/console\/e2e\/cross-package\.spec\.js/);
  assert.match(result.output, /packages\/framework/);
  assert.match(result.output, /apps\/console\/e2e\/export-from\.spec\.ts/);
  assert.match(result.output, /apps\/console\/e2e\/import-equals\.spec\.ts/);
  assert.match(result.output, /packages\/require-target/);
  assert.match(result.output, /apps\/console\/e2e\/dynamic-import\.spec\.ts/);
  assert.match(result.output, /packages\/dynamic-target/);
  assert.doesNotMatch(result.output, /comments-and-strings\.spec\.ts/);
});

test("does not scan repository-root examples or scripts", () => {
  const result = runFixture("valid");

  assert.equal(result.status, 0, result.output);
});

test("fails when a private product path remains in the public repository", () => {
  const result = runTemporaryFixture({ privatePath: "apps/console" });

  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /\[private-path\]/);
  assert.match(result.output, /public repository contains private path apps/);
});

test("fails public package dependencies and imports of private implementations", () => {
  const result = runTemporaryFixture({
    dependency: "@omega/server",
    source: 'import type { BillingEngine } from "@omega/billing";\nexport type Engine = BillingEngine;\n'
  });

  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /\[private-dependency\]/);
  assert.match(result.output, /depends on private package @omega\/server/);
  assert.match(result.output, /\[private-import\]/);
  assert.match(result.output, /imports private package @omega\/billing/);
});

test("finds an import behind a quote or a backquote in a regular expression", () => {
  // A scan that is not a parse takes the quote for the start of a text and reports no import after either line.
  for (const line of ["export const a = (v: string) => `'${v.replace(/'/g, \"''\")}'`;", "export const b = /^```[^\\n]*/;"]) {
    const result = runTemporaryFixture({
      source: `${line}\nimport type { BillingEngine } from "@omega/billing";\nexport type Engine = BillingEngine;\n`
    });

    assert.equal(result.status, 1, line);
    assert.match(result.output, /\[private-import\] packages\/framework\/src\/index\.ts imports private package @omega\/billing/);
  }
});

test("finds an import whose name stands in brackets or has a type beside it", () => {
  const forms = ['import("@omega/billing" as string)', 'import(("@omega/billing"))', 'import(<string>"@omega/billing")', 'import("@omega/billing"!)',
    'require("@omega/billing" satisfies string)', 'module.require("@omega/billing")'];
  for (const form of forms) {
    const result = runTemporaryFixture({ source: `export const engine = ${form};\n` });

    assert.equal(result.status, 1, form);
    assert.match(result.output, /\[private-import\] packages\/framework\/src\/index\.ts imports private package @omega\/billing/);
  }
});

test("every check reads the modules of a file through scripts/lib/module-specifiers.mjs", () => {
  // `preProcessFile` only scans a file, so a check built on it can overlook an import (see the test above).
  const root = path.join(scriptsDir, "..");
  const listed = spawnSync("git", ["-C", root, "grep", "-lE", "\\.preProcessFile\\(", "--", "*.mjs", "*.cjs", "*.js", "*.ts", "*.tsx"], { encoding: "utf8" });

  assert.equal(listed.stderr, "");
  assert.deepEqual(listed.stdout.split("\n").filter(Boolean), []);
});

test("fails semantic paths for extracted product implementations", () => {
  const privateImplementationPaths = [
    "packages/framework/src/harness-os/managed/service.ts",
    "packages/framework/src/harness-os/managed/drive.ts",
    "packages/framework/src/harness-os/managed/registry.ts",
    "packages/framework/src/harness-os/managed/event-log.ts",
    "packages/framework/src/harness-os/managed/task-queue.ts",
    "packages/framework/src/harness-os/managed/lifecycle.ts",
    "packages/framework/src/harness-os/managed/worker.ts",
    "packages/framework/src/harness-os/managed/triggers.ts",
    "packages/framework/src/harness-os/managed/sandbox-policy.ts",
    "packages/framework/src/harness-os/managed/deployment-scope.ts",
    "packages/framework/src/harness-os/managed/tenant-quota.ts",
    "packages/framework/src/harness-os/managed/release-routing.ts",
    "packages/framework/src/harness-os/managed/code-worktree.ts",
    "packages/framework/src/harness-os/managed/repo-materialize.ts",
    "packages/framework/src/harness-os/managed/connector-runtime.ts",
    "packages/framework/src/harness-os/managed/mcp-builder.ts",
    "packages/framework/src/harness-os/managed/mcp-sandbox-runner.ts",
    "packages/framework/src/harness-os/managed/mcp-template-server.ts",
    "packages/framework/src/canary-control-preflight.ts",
    "packages/framework/src/harness-os/accounts/service.ts",
    "packages/framework/src/harness-os/deliverables/app/deployed-store.ts",
    "packages/framework/src/harness-os/deliverables/app/hosted.ts",
    "packages/framework/src/harness-os/remote-control/registry.ts",
    "packages/framework/src/harness-os/remote-control/state.ts",
    "packages/framework/src/harness-os/remote-control/command-queue.ts",
    "packages/framework/src/deployment-drift-worker.ts",
    "packages/framework/src/deployment-drift-incidents.ts"
  ];
  const result = runTemporaryFixture({
    semanticPrivatePaths: productionSemanticPrivatePaths,
    semanticFiles: Object.fromEntries(privateImplementationPaths.map((filePath) => [filePath, "export {};\n"]))
  });

  assert.equal(result.status, 1, result.output);
  assert.match(result.output, new RegExp(`product-boundary: FAIL \\(${privateImplementationPaths.length} violations\\)`));
  for (const filePath of privateImplementationPaths) assert.ok(result.output.includes(filePath), filePath);
});

test("fails semantic private paths that survive only in npm pack output", () => {
  const result = runTemporaryFixture({
    semanticPrivatePaths: [
      {
        name: "accounts implementation",
        forbiddenPaths: ["**/harness-os/accounts/**"]
      }
    ],
    semanticFiles: {
      "packages/framework/dist/harness-os/accounts/service.js": "export {};\n"
    }
  });

  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /\[pack-surface\]/);
  assert.match(result.output, /packs private accounts implementation path/);
  assert.match(result.output, /dist\/harness-os\/accounts\/service\.js/);
});

test("allows portable public managed modules and contracts", () => {
  const portableManagedPaths = [
    "packages/framework/src/harness-os/managed/types.ts",
    "packages/framework/src/harness-os/managed/spec.ts",
    "packages/framework/src/harness-os/managed/task-input-json.ts",
    "packages/framework/src/harness-os/managed/errors.ts",
    "packages/framework/src/harness-os/managed/executor.ts",
    "packages/framework/src/harness-os/managed/approval-action.ts",
    "packages/framework/src/harness-os/managed/live-output.ts",
    "packages/framework/src/harness-os/managed/model-routing.ts",
    "packages/framework/src/harness-os/managed/terminal-evidence.ts",
    "packages/framework/src/harness-os/managed/agent-loop/activity.ts",
    "packages/framework/src/harness-os/managed/agent-loop/approval-bridge.ts",
    "packages/framework/src/harness-os/managed/agent-loop/checkpoint.ts",
    "packages/framework/src/harness-os/managed/agent-loop/errors.ts",
    "packages/framework/src/harness-os/managed/agent-loop/evidence.ts",
    "packages/framework/src/harness-os/managed/agent-loop/executor.ts",
    "packages/framework/src/harness-os/managed/agent-loop/index.ts",
    "packages/framework/src/harness-os/managed/agent-loop/live-narration.ts",
    "packages/framework/src/harness-os/managed/agent-loop/nested-runtime.ts",
    "packages/framework/src/harness-os/managed/agent-loop/sandbox-adapter-container.ts",
    "packages/framework/src/harness-os/managed/agent-loop/sandbox-adapter.ts",
    "packages/framework/src/harness-os/managed/action-lesson.ts",
    "packages/framework/src/harness-os/managed/agent-lessons-recall.ts",
    "packages/framework/src/harness-os/managed/forge-candidates.ts",
    "packages/framework/src/harness-os/managed/per-agent-rsi.ts",
    "packages/framework/src/harness-os/managed/index.ts",
    "packages/framework/src/harness-os-managed-agents.ts",
    "packages/framework/src/harness-os/managed-sandbox/registry.ts",
    "packages/framework/src/harness-os/managed-sandbox/lifecycle.ts",
    "packages/framework/src/harness-os/remote-control/index.ts",
    "packages/framework/src/harness-os/remote-control/session-state-dto.ts",
    "packages/framework/src/harness-os/remote-control/signing.ts",
    "packages/framework/src/harness-os/remote-control/driver-contract.ts",
    "packages/framework/src/modules/deploy/contract.ts",
    "packages/framework/src/modules/deploy/adapter.ts"
  ];
  const result = runTemporaryFixture({
    semanticPrivatePaths: productionSemanticPrivatePaths,
    semanticFiles: Object.fromEntries(portableManagedPaths.map((filePath) => [filePath, "export {};\n"]))
  });

  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /semantic private paths:/);
});
