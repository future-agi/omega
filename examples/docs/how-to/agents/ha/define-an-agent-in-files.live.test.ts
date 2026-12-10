// Define an agent in files, live: the page's `omega run --backend vertex` command on cookbook 03's
// spec, with the key named by GOOGLE_APPLICATION_CREDENTIALS as the page does. Bills your Google
// Cloud project (under a cent).
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/how-to/agents/ha/define-an-agent-in-files.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { runCommand, vertexEnv } from "../../../_shared/live-command.ts";

const vertex = await vertexEnv();

test("omega run --backend vertex runs the spec on Gemini and keeps every change", { skip: "skip" in vertex ? vertex.skip : undefined }, () => {
  if ("skip" in vertex) return;
  const run = runCommand(
    "node",
    ["packages/cli/dist/index.js", "run", "--spec", "examples/cookbook/03-cli-spec-agent/agent/omega.agent.json", "--backend", "vertex", "--input", "Merged: add CSV export; fix login timeout"],
    { env: { GOOGLE_APPLICATION_CREDENTIALS: vertex.env.OMEGA_VERTEX_CREDS!, OMEGA_VERTEX_CREDS: "" } }
  );
  assert.equal(run.code, 0, run.stderr);
  assert.match(run.stdout, /CSV/i);
  assert.match(run.stdout, /log ?in/i);
});
