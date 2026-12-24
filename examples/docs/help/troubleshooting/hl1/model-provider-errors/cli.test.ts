// `omega run` fails with the provider's own message and exits 1: the HTTP refusal line for a 401,
// and only `fetch failed` when nothing answers at the endpoint.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./cli.ts";

const COMMAND = [
  "$ OMEGA_MODEL_BASE_URL=http://127.0.0.1:<port>/v1 OMEGA_MODEL=my-model",
  "omega run --spec agent.json --input"
];

test("the CLI prints the provider's HTTP failure and exits 1", async () => {
  const { transcript, runs } = await main("401");
  assert.equal(runs[0]?.status, 1);
  assert.equal(
    transcript,
    [
      `${COMMAND[0]} OMEGA_MODEL_API_KEY=wrong-key \\`,
      `    ${COMMAND[1]} "What is the capital of Portugal?" \\`,
      "    --backend gateway",
      "Omega Gateway refused the key (401: Invalid API key). Set OMEGA_MODEL_API_KEY to a valid key and run again. See https://docs.futureagi.com/docs/omega/help/troubleshooting/models-and-keys#the-model-provider-refused-the-key-401-or-403. Run with --debug for the full error.",
      "(exit status 1)"
    ].join("\n")
  );
});

test("with nothing listening, the CLI prints the connection-refused hint and exits 1", async () => {
  const { transcript, runs } = await main("no-connection");
  assert.equal(runs[0]?.status, 1);
  assert.match(
    runs[0]?.stdout.trim() + runs[0]?.stderr.trim(),
    /^Could not reach 127\.0\.0\.1:\d+: the connection was refused \(ECONNREFUSED\), so nothing listens there or a firewall refuses it\./
  );
  assert.match(transcript, /the connection was refused \(ECONNREFUSED\)[\s\S]*\n\(exit status 1\)$/);
});
