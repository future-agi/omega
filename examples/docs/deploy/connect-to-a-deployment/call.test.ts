// The connect page: its deploy command saves the deployment's URL and token file, and its code connects with that
// token, runs the deployed agent, and calls it as another agent's tool, against the stand-in control plane and a
// local `omega serve` of the same project (check.ts).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { MODELS } from "../../_shared/models.ts";
import { DEPLOYMENT_IDS, servedUrl } from "../omega-deploy/stub-control-plane.ts";
import { SHOWN_HOME } from "../omega-deploy/session.ts";
import { ANSWER, DEPLOY_COMMAND, fixture, main, QUESTION, TRIAGE_REPLY } from "./check.ts";
import { triage } from "./call.ts";

const ID = DEPLOYMENT_IDS[0] ?? "";

test("step 3: the calling agent carries the deployment as a tool, on the model the page shows", () => {
  const stub = { runs: { create() {}, joinStream() {}, get() {}, cancel() {} }, assistants: { get() {} } };
  const caller = triage(stub as never);
  assert.deepEqual(caller.tools.map((item) => item.name), ["support_agent"]);
  assert.equal(caller.spec.model, MODELS.openai);
  assert.equal(fixture.exchanges.length, 2);
});

test("the page's code connects with the token omega deploy saved, runs the agent and calls it as a tool", { timeout: 110_000 }, async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const ran = await main();
  assert.equal(ran.deploy.exit, 0, ran.deploy.stderr);
  // What `omega deploy --json` saved: the deployment's URL, and the token file it wrote 0600.
  assert.equal(ran.saved.url, servedUrl("support-bot", ID));
  assert.match(ran.saved.tokenFile, new RegExp(`^${SHOWN_HOME}/support-bot/\\.omega/deploy/control-plane/origin-v1-[0-9a-f]{64}/support-bot/${ID}/token$`));
  assert.deepEqual(ran.token, { value: "test-access-token-1", mode: 0o600 });
  // The deployed agent's own run, and the calling agent's answer from the tool's result.
  assert.equal(ran.result.run.status, "succeeded", ran.serveLog);
  assert.equal(ran.result.run.output, ANSWER);
  assert.equal(ran.result.result.content, TRIAGE_REPLY);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["succeeded", JSON.stringify(ran.result.run.output)],
    [TRIAGE_REPLY]
  ]);
  // The calling model was asked the question and offered the tool, then shown what the deployed agent answered.
  const views = JSON.stringify(ran.requests.map((request) => request.view));
  assert.ok(views.includes(QUESTION), views);
  assert.ok(views.includes("support_agent"), views);
  // Nothing the page's code or the server printed carries the token.
  assert.ok(!ran.serveLog.includes(ran.token.value));
});

/** The bodies of the connect page's ```bash fences. */
function bashFences(): string[] {
  let text: string;
  try { text = readFileSync(new URL("../../../../docs/public-docs/deploy/connect-to-a-deployment.md", import.meta.url), "utf8"); } catch { return []; }
  return [...text.matchAll(/^```bash\n([\s\S]*?)^```$/gm)].map((match) => match[1] ?? "");
}

test("the page shows the deploy command and the check command, exactly as they run", () => {
  const fences = bashFences();
  const commands = [
    DEPLOY_COMMAND,
    "node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/deploy/connect-to-a-deployment/check.ts"
  ];
  assert.deepEqual(commands.filter((command) => !fences.some((fence) => fence.includes(command))), []);
});
