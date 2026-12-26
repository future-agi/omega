// The Python bridge hides secrets in an error of a project by core's rules, written again in Python (omega_bridge/_secret_text.py).
// Both get the lines of the Python test here, so a change on one side alone is seen.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { redactSecretsInText } from "@omega/core";

const SDK = fileURLToPath(new URL("../../../sdks/python", import.meta.url));
const READ = `import json, sys
sys.path.insert(0, sys.argv[1])
from omega_bridge import test_secret_text as t
lines = [form.replace("§", t.made(length)) for form, shortest in t.WITH_A_SECRET for length in (shortest, 12, 24, 40) if length >= shortest]
print(json.dumps([[line, t.hide_secrets(line)] for line in [*lines, *t.ORDINARY]]))`;
/** Every mark alike: core has several, by the rule that found the secret. */
const plain = (text: string) => text.replaceAll(/\[redacted[^\]]*\]/giu, "[#]");

it("leaves of a line what core leaves of it", () => {
  const read = spawnSync("python3", ["-I", "-B", "-c", READ, SDK], { encoding: "utf8" });
  expect(read.status, read.stderr).toBe(0);
  const lines = JSON.parse(read.stdout) as readonly (readonly [string, string])[];
  expect(lines.length).toBeGreaterThan(100);
  for (const [line, hidden] of lines)
    expect(plain(hidden), line).toBe(plain(redactSecretsInText(line)));
});
