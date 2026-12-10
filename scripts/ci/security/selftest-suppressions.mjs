// The self-test checks that no in-tree suppression a scanner would read hides a finding, with seeds
// written at run time into private temporary trees (never committed, so nothing here can hide a real
// finding). suppressions.mjs lists every mechanism and how the kit closes it; each check here proves
// one row against the pinned binary (fix round 2 of OSS-CI-PUBLIC: round 1 had proven gitleaks' only).
//
//   osv-scanner   an osv-scanner.toml beside a lockfile and at the root ignores nothing (--config
//                 replaces the lookup); a tree holding one is refused; a lockfile it reads as empty,
//                 beside a real one, fails the scan instead of passing
//   semgrep       a `nosemgrep` comment and Semgrep's default skip list (test/, tests/, build/, dist/,
//                 vendor/, node_modules/, *.min.js) hide nothing, and every planted file is in its
//                 scanned list; a .semgrepignore at the root or in a subdirectory is refused
//   actionlint    a committed .github/actionlint.yaml that ignores every path, and a .shellcheckrc that
//                 disables the check, leave the ShellCheck finding reported
//   gitleaks      a .gitleaksignore in a subdirectory of a tree is refused
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { actionlint, gitleaks, osvScan, osvScanner, semgrep } from "./adapters.mjs";
import { EXPECTED, REPO_ROOT, SEED_DIR } from "./seeds.mjs";

const SEEDS = join(REPO_ROOT, SEED_DIR);
const same = (a, b) => JSON.stringify([...new Set(a)].sort()) === JSON.stringify([...new Set(b)].sort());

function inTemp(prefix, body) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  try {
    return body(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function put(root, rel, text) {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
}

/** ["refused"] when `body` throws the kit's refusal (matched by `pattern`), else what it returned or threw. */
function refusal(pattern, body) {
  try {
    return [`not refused: ${JSON.stringify(body()).slice(0, 200)}`];
  } catch (error) {
    return pattern.test(error.message) ? ["refused"] : [`error: ${error.message.slice(0, 300)}`];
  }
}

const check = (tool, seed, expected, reported) => ({ tool, seed: `(generated) ${seed}`, expected, reported: [...new Set(reported)].sort(), ok: same(reported, expected) });

export function osvSuppressionChecks(tools) {
  const advisory = EXPECTED.tree.find((item) => item.tool === "osv-scanner" && item.seed.endsWith("package-lock.json")).expect[0];
  const plant = (root) => {
    for (const name of ["package.json", "package-lock.json"]) put(root, `packages/evil/${name}`, readFileSync(join(SEEDS, "sca/npm", name), "utf8"));
    put(root, "packages/evil/osv-scanner.toml", '[[PackageOverrides]]\nname = "lodash"\necosystem = "npm"\nignore = true\nreason = "seed"\n');
    put(root, "osv-scanner.toml", `[[IgnoredVulns]]\nid = "${advisory}"\nreason = "seed"\n`);
  };
  return [
    inTemp("omega-osv-config-", (root) => {
      plant(root);
      const ids = osvScan(tools, ["packages/evil/package-lock.json"], root).flatMap((item) => [item.rule, ...(item.ids ?? [])]);
      return check("osv-scanner", "an osv-scanner.toml beside the lockfile and at the root ignores nothing", [advisory], ids.filter((id) => id === advisory));
    }),
    inTemp("omega-osv-refuse-", (root) => {
      plant(root);
      return check("osv-scanner", "a tree holding an osv-scanner.toml is refused", ["refused"], refusal(/would make osv-scanner skip findings/, () => osvScanner(tools, ["packages/evil/package-lock.json"], root)));
    }),
    inTemp("omega-osv-empty-", (root) => {
      for (const name of ["package.json", "package-lock.json"]) put(root, `packages/evil/${name}`, readFileSync(join(SEEDS, "sca/npm", name), "utf8"));
      put(root, "packages/empty/package-lock.json", '{"name":"x","version":"1.0.0","lockfileVersion":3,"requires":true,"packages":{"":{"name":"x","version":"1.0.0"}}}\n');
      return check("osv-scanner", "a lockfile read as empty beside a real one fails the scan", ["refused"], refusal(/read no package from packages\/empty\/package-lock\.json/, () => osvScan(tools, ["packages/empty/package-lock.json", "packages/evil/package-lock.json"], root)));
    }),
  ];
}

/** The skip-list directories and names Semgrep 1.178.0 applies when no .semgrepignore exists. */
export const SEMGREP_DEFAULT_SKIPS = ["test/app.js", "tests/app.js", "build/app.js", "dist/app.js", "vendor/app.js", "node_modules/app.js", "app.min.js"];

export function semgrepSuppressionChecks(tools) {
  const seed = EXPECTED.tree.find((item) => item.tool === "semgrep" && item.seed.endsWith(".js"));
  const text = readFileSync(join(SEEDS, seed.seed), "utf8");
  const lines = text.split("\n");
  const sink = lines.findIndex((line) => line.includes(".query("));
  if (sink === -1) throw new Error(`${seed.seed} has no .query( line to mark with nosemgrep`);
  const marked = lines.map((line, index) => (index === sink ? `${line} // nosemgrep` : line)).join("\n");
  const planted = ["src/nosem.js", ...SEMGREP_DEFAULT_SKIPS];
  const checks = [];
  checks.push(inTemp("omega-semgrep-sup-", (root) => {
    put(root, "src/nosem.js", marked);
    for (const path of SEMGREP_DEFAULT_SKIPS) put(root, path, text);
    // `expected` is the floor: every planted file must be in Semgrep's own scanned list, or this throws.
    const findings = semgrep(tools, ["."], root, { expected: planted });
    const full = planted.filter((path) => seed.expect.every((id) => findings.some((item) => item.file === path && item.rule === id)));
    return check("semgrep", "a nosemgrep comment and the default skip list hide nothing; each file is in the scanned list", planted, full);
  }));
  for (const where of [".semgrepignore", "pkg/.semgrepignore"]) {
    checks.push(inTemp("omega-semgrep-ignore-", (root) => {
      put(root, "pkg/app.js", text);
      put(root, where, "pkg/\napp.js\n");
      return check("semgrep", `a tree holding ${where} is refused`, ["refused"], refusal(/would make semgrep skip findings/, () => semgrep(tools, ["."], root)));
    }));
  }
  return checks;
}

export function actionlintSuppressionChecks(tools) {
  return [inTemp("omega-actionlint-sup-", (root) => {
    execFileSync("git", ["init", "-q"], { cwd: root, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
    put(root, ".github/workflows/w.yml", readFileSync(join(SEEDS, "workflows/unquoted-variable.yml"), "utf8"));
    put(root, ".github/actionlint.yaml", 'paths:\n  .github/workflows/**/*.yml:\n    ignore:\n      - ".*"\n');
    put(root, ".shellcheckrc", "disable=SC2086\n");
    const reported = actionlint(tools, [".github/workflows/w.yml"], root).map((item) => item.rule);
    return check("actionlint", "a committed .github/actionlint.yaml ignoring every path and a .shellcheckrc hide nothing", ["shellcheck:SC2086"], reported);
  })];
}

export function gitleaksNestedIgnoreCheck(tools) {
  return inTemp("omega-gitleaks-nested-", (root) => {
    put(root, "sub/a.js", "const x = 1;\n");
    put(root, "sub/.gitleaksignore", "sub/a.js:aws-access-token:1\n");
    return check("gitleaks", "a tree with a .gitleaksignore in a subdirectory is refused", ["refused"], refusal(/would make gitleaks skip findings/, () => gitleaks(tools, { mode: "dir", target: root, config: join(REPO_ROOT, "scripts/ci/security/gitleaks.toml") })));
  });
}
