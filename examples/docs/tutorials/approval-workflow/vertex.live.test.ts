// "Approve a release before it ships", Run it on a real model, Vertex AI tab: `tick` drafts the notes on
// Gemini 3.5 Flash, `pending` lists the run, and `approve` publishes it. The effects file, not the
// model's words, says whether the release went out.
// The `vertex:` id goes to core's createProviderFromModel like any other id: this checks the page's command.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json \
//     node --import tsx --test examples/docs/tutorials/approval-workflow/vertex.live.test.ts
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { networkGuardInstalled } from "../../_shared/no-network.ts";

const HERE = import.meta.dirname;
// The working folder is a temp directory, so tsx is named by its resolved path, not looked up from there.
const TSX = import.meta.resolve("tsx");
const KEY = process.env.OMEGA_VERTEX_CREDS || process.env.OMEGA_VERTEX_SA || process.env.GOOGLE_APPLICATION_CREDENTIALS;
const skip = process.env.OMEGA_DOCS_LIVE !== "1" || !KEY
  ? "set OMEGA_DOCS_LIVE=1 and OMEGA_VERTEX_CREDS to a Vertex AI service-account key file"
  : networkGuardInstalled() && "the snippet runner blocks the network; run this file with node --import tsx --test";

/** Run a step file the way the page does, from a fresh working folder, with `env` added. */
function run(cwd: string, file: string, args: string[], env: Record<string, string> = {}, input = "") {
  const out = spawnSync(process.execPath, ["--import", TSX, join(HERE, file), ...args], {
    cwd, env: { ...process.env, OMEGA_VERTEX_CREDS: KEY!, NODE_NO_WARNINGS: "1", ...env }, input, encoding: "utf8", timeout: 300_000
  });
  console.log(`$ ${file} ${args.join(" ")}\n${out.stdout}${out.stderr}`);
  assert.equal(out.status, 0, out.stderr);
  return out.stdout;
}

test("RELEASE_MODEL=vertex:gemini-3.5-flash: tick drafts on Vertex AI, approve publishes", { skip, timeout: 900_000 }, () => {
  const cwd = mkdtempSync(join(tmpdir(), "omega-approval-vertex-"));
  try {
    const env = { RELEASE_MODEL: "vertex:gemini-3.5-flash" };
    assert.match(run(cwd, "04-run-nightly.ts", ["tick"], env), /: started /);
    const runId = /^([^\s:]+): /m.exec(run(cwd, "04-run-nightly.ts", ["pending"], env))?.[1];
    assert.ok(runId, "pending lists the waiting run");
    run(cwd, "04-run-nightly.ts", ["approve", runId, "Notes", "match."], env);
    const effects = readFileSync(join(cwd, ".omega/releases/effects.jsonl"), "utf8");
    assert.match(effects, /"op":"publish"/, "the approved release is published");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
