// walk.sh reads the Studio URL from omega serve's stdout. Serve prints a "  Studio  " line in its Ready block, and in its
// start lines when no Ready block follows. A transcript of an earlier omega holds both, so the walk takes exactly one URL: the first. This runs walk.sh's own studio_url line on such
// a transcript, and checks the walk names the one URL in a check of its own.
//
//   node --test examples/journeys/agents/walk-studio-url.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const walk = readFileSync(fileURLToPath(new URL("./walk.sh", import.meta.url)), "utf8");

const SERVE_STDOUT = [
  "Omega agent server: support-bot, 1 entry (support-bot)",
  "  URL     http://127.0.0.1:40123  (health: /health, API: /studio/v1)",
  "  Store   /tmp/x/.omega/serve.sqlite",
  "  Studio  http://127.0.0.1:40123/  (paste it when the page asks for the server token)",
  "Ready: omega serve answers on http://127.0.0.1:40123",
  "  Studio  http://127.0.0.1:40123/",
  "  Token   /tmp/x/.omega/serve/token  (the file's path; the token itself is not printed)",
  "  Agents  support-bot",
  "  Try     curl -fsS http://127.0.0.1:40123/health",
  ""
].join("\n");

test("walk.sh takes one Studio URL when serve prints the Studio line twice", () => {
  const line = walk.split("\n").find((text) => text.startsWith('studio_url="$('));
  assert.ok(line, "walk.sh sets studio_url");
  const work = mkdtempSync(path.join(tmpdir(), "walk-studio-url-"));
  try {
    mkdirSync(path.join(work, "logs"));
    writeFileSync(path.join(work, "logs", "serve.txt"), SERVE_STDOUT);
    const run = spawnSync("bash", ["-c", `set -u; work="$1"; ${line}; printf '%s' "$studio_url"`, "walk", work], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stdout, "http://127.0.0.1:40123/");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test("walk.sh checks that the Studio URL it read is one URL", () => {
  const at = walk.split("\n").findIndex((text) => text.startsWith('studio_url="$('));
  const next = walk.split("\n")[at + 1] ?? "";
  assert.match(next, /^check "omega serve printed one Studio URL: \$studio_url" /);
});
