// The gitleaks self-test check on the kit's own baseline: the committed baseline.json, at its path in
// the tree, must give gitleaks nothing to report under its built-in default rules, under the repo-root
// .gitleaks.toml and under the kit's gitleaks.toml. Each entry's fingerprint is a bare sha256 digest and
// the rule and file sit in their own fields, so no value puts a word such as "key", "token" or "secret"
// before a digest; a value in the old `<rule>:<path>:<sha256>` form made gitleaks' generic rule report
// the file under the first two. A control with values generated at run time proves each of those two
// configs still reports an old-form value at that path (so a check that reads nothing cannot pass) and
// reports nothing once the values are digested. Only rule ids and line numbers are reported, never a
// matched value.
import { randomBytes } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gitleaks } from "./adapters.mjs";
import { fingerprintOf } from "./fingerprint.mjs";
import { REPO_ROOT } from "./seeds.mjs";

export const BASELINE_PATH = "scripts/ci/security/baseline.json";

/** gitleaks' built-in rules and allowlists and nothing else: what it runs with when given no config. */
const DEFAULT_CONFIG = "# gitleaks' built-in default config, unextended.\n[extend]\nuseDefault = true\n";

/** A baseline in the kit's form whose entries' fingerprints are `values`; the line of each value. */
function generated(values) {
  const text = `${JSON.stringify({ schemaVersion: 1, entries: values.map((fingerprint) => ({ tool: "gitleaks", fingerprint, rule: "generic-api-key" })) }, null, 2)}\n`;
  const lines = text.split("\n");
  return { text, lines: values.map((value) => lines.findIndex((line) => line.includes(value)) + 1) };
}

export function baselineChecks(tools, { root = REPO_ROOT } = {}) {
  const work = mkdtempSync(join(tmpdir(), "omega-baseline-gitleaks-"));
  try {
    const tree = (name, text) => {
      const dir = join(work, name);
      mkdirSync(dirname(join(dir, BASELINE_PATH)), { recursive: true });
      if (text === undefined) copyFileSync(join(root, BASELINE_PATH), join(dir, BASELINE_PATH));
      else writeFileSync(join(dir, BASELINE_PATH), text);
      return dir;
    };
    const committed = tree("committed");
    // Old-form values on paths gitleaks' generic rule reads as a credential, generated now.
    const old = ["packages/api_key.ts", "packages/token.ts"].map((file) => `generic-api-key:${file}:${randomBytes(32).toString("hex")}`);
    const control = generated(old);
    const oldTree = tree("old-form", control.text);
    const digestTree = tree("digested", generated(old.map(fingerprintOf)).text);
    const defaults = join(work, "default.toml");
    writeFileSync(defaults, DEFAULT_CONFIG);
    const configs = [
      ["gitleaks' built-in default config", defaults, true],
      ["the repo-root .gitleaks.toml", join(root, ".gitleaks.toml"), true],
      ["the kit's gitleaks.toml", join(root, "scripts/ci/security/gitleaks.toml"), false],
    ];
    const scan = (target, config) => gitleaks(tools, { mode: "dir", target, config }).map((item) => `${item.rule}@${item.line}`).sort();
    return configs.flatMap(([name, config, controlled]) => {
      const reported = scan(committed, config);
      const checks = [{ tool: "gitleaks", seed: `${BASELINE_PATH} under ${name} reports nothing`, expected: [], reported, ok: reported.length === 0 }];
      if (controlled) {
        const expected = control.lines.map((line) => `generic-api-key@${line}`).sort();
        const before = scan(oldTree, config);
        checks.push({ tool: "gitleaks", seed: `(generated) old-form fingerprints at ${BASELINE_PATH} under ${name} are reported`, expected, reported: before, ok: JSON.stringify(before) === JSON.stringify(expected) });
        const after = scan(digestTree, config);
        checks.push({ tool: "gitleaks", seed: `(generated) the same fingerprints digested under ${name} report nothing`, expected: [], reported: after, ok: after.length === 0 });
      }
      return checks;
    });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
