// The refused-key entry's key test, live: each curl line of the page's block, run with the vendor's key from the
// environment, answers 200 for a working key. A vendor whose key is not set is skipped; nothing runs without
// OMEGA_DOCS_LIVE=1. The key is passed through the environment only, as the page shows, and is not printed.
//
//   OMEGA_DOCS_LIVE=1 OPENAI_API_KEY=... ANTHROPIC_API_KEY=... GEMINI_API_KEY=... \
//     node --import tsx --test examples/docs/help/troubleshooting/hl1/models-and-keys/key-test.live.test.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const PAGE = fileURLToPath(new URL("../../../../../../docs/public-docs/help/troubleshooting/models-and-keys.md", import.meta.url));
const MARKER = "<!-- verified-by: examples/docs/help/troubleshooting/hl1/models-and-keys/key-test.live.test.ts -->";

/** The block's curl lines, read from the page so the test runs what the page shows. */
function curlLines(): string[] {
  const page = readFileSync(PAGE, "utf8");
  const at = page.indexOf(MARKER);
  assert.ok(at >= 0, "the page marks the key-test block");
  const open = page.indexOf("```bash\n", at);
  const close = page.indexOf("\n```", open + 1);
  return page.slice(open + "```bash\n".length, close).split("\n").filter((line) => line.startsWith("curl "));
}

for (const variable of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY"]) {
  const skip = process.env.OMEGA_DOCS_LIVE !== "1" ? "set OMEGA_DOCS_LIVE=1" : (process.env[variable] ?? "") === "" ? `${variable} is not set` : false;
  test(`the ${variable} key test answers 200 for a working key`, { skip }, () => {
    const line = curlLines().find((entry) => entry.includes(`$${variable}`));
    assert.ok(line !== undefined, `a curl line reads ${variable}`);
    const result = spawnSync("bash", ["-c", line], { encoding: "utf8", env: { PATH: process.env.PATH ?? "/usr/bin:/bin", [variable]: process.env[variable]! } });
    assert.equal(result.status, 0);
    assert.equal(result.stdout.trim(), "200");
  });
}

test("each key-test line reads its key from the environment and holds none inline", () => {
  const lines = curlLines();
  assert.equal(lines.length, 3);
  for (const line of lines) {
    assert.match(line, /\$(?:OPENAI|ANTHROPIC|GEMINI)_API_KEY/);
    assert.doesNotMatch(line, /sk-[A-Za-z0-9]|AIza[0-9A-Za-z]/);
  }
});
