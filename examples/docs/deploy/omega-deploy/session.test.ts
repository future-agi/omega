// The deploy quickstart and the `omega deploy` reference: every command they show, run by the built CLI against
// the stand-in control plane, with what it sent, what it printed and what it kept on disk.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { CI_STEPS, CONTROL_PLANE, hostKey, main, runSession, SHOWN_HOME, shownLines, STEPS, type Session, type StepRun } from "./session.ts";
import { ACCESS_TOKENS, DEPLOYMENT_IDS, servedUrl, WORKSPACE_TOKEN, type StubExchange } from "./stub-control-plane.ts";

const ID = DEPLOYMENT_IDS[0] ?? "";
const URL_TEXT = `${servedUrl("support-bot", ID)} (reported as reachable from the network)`;
const TOKEN_FILE = `${SHOWN_HOME}/support-bot/.omega/deploy/control-plane/${hostKey(CONTROL_PLANE)}/support-bot/${ID}/token`;
const STATUS_COMMAND = `omega deploy status --control-plane '${CONTROL_PLANE}' --token-file '${SHOWN_HOME}/deploy-token' --name 'support-bot'`;

let quickstart: Promise<Session> | undefined;
const session = () => (quickstart ??= runSession(STEPS));

function step(ran: Session, id: string): StepRun {
  const found = ran.runs.find((item) => item.id === id);
  assert.ok(found, `the session ran no step ${id}`);
  return found;
}

function only(ran: Session, id: string, method: string, path: string): StubExchange {
  const found = step(ran, id).exchanges.filter((item) => item.method === method && item.path === path);
  assert.equal(found.length, 1, `${id}: ${method} ${path} was sent ${found.length} times`);
  return found[0]!;
}

test("every command ends with the exit code the pages give", { timeout: 180_000 }, async () => {
  const ran = await session();
  const failures = ran.runs.filter((item, index) => item.exit !== STEPS[index]?.exit).map((item) => `${item.id}: ${ran.show(item.stderr)}`);
  assert.deepEqual(ran.runs.map((item) => [item.id, item.exit]), STEPS.map((item) => [item.id, item.exit]), failures.join("\n"));
});

test("what the commands print", async () => {
  const ran = await session();
  const lines = (id: string) => shownLines(ran, id);
  // The CLI names each entry the manifest declares before it deploys (the any-agent deploy output).
  assert.equal(lines("deploy")[0], '  Declared native entry "support" "agent" "./agent.ts"');
  assert.match(lines("deploy")[1] ?? "", /^Deploying support-bot to https:\/\/deploy\.example\.com \(3 files, sha256 [0-9a-f]{12}\)$/);
  assert.deepEqual(lines("deploy").slice(2, 7), ["  Left out        .omega/ (local state)", "  revision 1: building", "  revision 1: live", "Deployed support-bot revision 1: live", `  URL             ${URL_TEXT}`]);
  assert.ok(lines("deploy").includes(`  Token file      ${TOKEN_FILE} (send its contents as Authorization: Bearer)`), lines("deploy").join("\n"));
  assert.deepEqual(lines("status"), ["support-bot: revision 1 live, health ok", "  Live revision  1", `  URL             ${URL_TEXT}`]);
  assert.equal(lines("logs")[0], "Omega agent server: support-bot, 1 entry (support)");
  assert.equal(lines("logs-build").at(-1), "Revision 1 went live");
  assert.deepEqual(lines("list"), ["1 deployment:", `  support-bot  revision 1 live, live revision 1  ${URL_TEXT}`]);
  const listed = JSON.parse(step(ran, "list-json").stdout) as { deployments: { id: string; name: string; revision: number; status: string; liveRevision: number }[] };
  assert.deepEqual(listed.deployments.map((item) => [item.id, item.name, item.revision, item.status, item.liveRevision]), [[ID, "support-bot", 1, "live", 1]]);
  assert.ok(lines("redeploy").includes("Deployed support-bot revision 2: live"), lines("redeploy").join("\n"));
  assert.ok(lines("redeploy").includes(`  Token file      ${TOKEN_FILE} (existing; not changed; send its contents as Authorization: Bearer)`), lines("redeploy").join("\n"));
  assert.equal(lines("revisions")[0], "support-bot: 2 revisions, newest first; revision 2 is live (*).");
  assert.match(lines("revisions")[1] ?? "", /^  \* r2  live {8}\S+  sha256 [0-9a-f]{12}$/);
  assert.match(lines("revisions")[2] ?? "", /^ {4}r1  superseded  \S+  sha256 [0-9a-f]{12}$/);
  assert.deepEqual(lines("rollback-refused"), [
    "The control plane refused to roll back (HTTP 409, revision_conflict): revision 3 is live now; read the deployment again and decide again."
  ]);
  assert.deepEqual(lines("rollback"), [
    `Rollback of support-bot to revision 1 accepted (revision 2 was live); the control plane is switching. Check it with: ${STATUS_COMMAND}`
  ]);
  assert.equal(lines("status-after-rollback")[0], "support-bot: revision 1 live, health ok");
  assert.deepEqual(lines("rotate-token"), [
    "Issued a new access token for support-bot.",
    `  Token file      ${TOKEN_FILE} (send its contents as Authorization: Bearer)`,
    "  Crons           none on this deployment",
    "  If the old token may have been seen by someone else, delete every cron made before this rotation and create again the ones you want."
  ]);
  assert.deepEqual(lines("teardown"), [
    "Teardown accepted for support-bot; deletion is in progress. 'No deployment named support-bot.' means the control plane no longer lists that name in this workspace.",
    STATUS_COMMAND
  ]);
  assert.deepEqual(lines("list-after-teardown"), ["No deployments in this workspace."]);
  assert.deepEqual(lines("status-after-teardown"), ["No deployment named support-bot."]);
  assert.deepEqual(lines("token-refused"), [
    "The control plane refused to list deployments (HTTP 401, unauthorized): the token was not accepted. " +
      "Check --token-file or OMEGA_CONTROL_PLANE_TOKEN and workspace permissions."
  ]);
});

test("deploy uploads an omega-deploy/1 bundle with the workspace token and a key derived from what it deploys, then polls", async () => {
  const ran = await session();
  const first = only(ran, "deploy", "POST", "/workspace/deployments");
  const second = only(ran, "redeploy", "POST", "/workspace/deployments");
  for (const create of [first, second]) {
    assert.equal(create.authorization, `Bearer ${WORKSPACE_TOKEN}`);
    assert.match(create.idempotencyKey ?? "", /^omega-deploy-[0-9a-f]{40}$/);
  }
  assert.notEqual(first.idempotencyKey, second.idempotencyKey);
  const body = (item: StubExchange) => {
    const sent = item.body as { protocol: string; kind: string; name: string; env: unknown; secretRefs: unknown; serve: unknown; bundle: { format: string } };
    return { protocol: sent.protocol, kind: sent.kind, name: sent.name, env: sent.env, secretRefs: sent.secretRefs, serve: sent.serve, format: sent.bundle.format };
  };
  assert.deepEqual(body(first), { protocol: "omega-deploy/1", kind: "project", name: "support-bot", env: {}, secretRefs: [], serve: { studio: true }, format: "tar+gzip" });
  assert.deepEqual(body(second).env, { SUPPORT_TONE: "friendly" });
  // After the upload, the deployment is read until it is live: one read here, as the stand-in goes live on the first.
  assert.deepEqual(step(ran, "deploy").exchanges.map((item) => `${item.method} ${item.path} ${item.status}`), [
    "POST /workspace/deployments 202",
    `GET /workspace/deployments/${ID} 200`
  ]);
});

test("reads send no Idempotency-Key; rollback, rotate-token and teardown each send a fresh one", async () => {
  const ran = await session();
  const all = ran.runs.flatMap((item) => item.exchanges);
  for (const item of all.filter((exchange) => exchange.method === "GET")) assert.equal(item.idempotencyKey, null, item.path);
  const refused = only(ran, "rollback-refused", "POST", `/workspace/deployments/${ID}/revisions/1/rollback`);
  const accepted = only(ran, "rollback", "POST", `/workspace/deployments/${ID}/revisions/1/rollback`);
  for (const item of [refused, accepted]) {
    assert.deepEqual(item.body, { expectedRevision: 2 });
    assert.match(item.idempotencyKey ?? "", /^omega-rollback-[0-9a-f-]{36}$/);
  }
  assert.notEqual(refused.idempotencyKey, accepted.idempotencyKey);
  assert.deepEqual([refused.status, accepted.status], [409, 202]);
  assert.match(only(ran, "rotate-token", "POST", `/workspace/deployments/${ID}/access-token`).idempotencyKey ?? "", /^omega-rotate-token-[0-9a-f-]{36}$/);
  assert.match(only(ran, "teardown", "DELETE", `/workspace/deployments/${ID}`).idempotencyKey ?? "", /^omega-teardown-[0-9a-f-]{36}$/);
  // Every request carries the workspace token, except the one made with the old token, which is refused.
  assert.deepEqual([...new Set(all.map((item) => item.authorization))], ["Bearer test-token-revoked", `Bearer ${WORKSPACE_TOKEN}`]);
});

test("rotate-token reads the crons with the deployment's saved token, and sends that token only to the deployment's URL", async () => {
  const ran = await session();
  // One read, before the rotation, with the token deploy saved (the rotation then replaces it), answered with no crons.
  const read = step(ran, "rotate-token").served;
  assert.deepEqual(read.map((item) => [item.method, item.path, item.authorization, item.idempotencyKey, item.status, item.answer]), [
    ["GET", `/support-bot--${ID.slice(4)}/studio/v1/crons`, `Bearer ${ACCESS_TOKENS[0]}`, null, 200, { crons: [], limit: 50 }]
  ]);
  // No other command sent anything to the deployment, and no request to the control plane carried a deployment token.
  assert.deepEqual(ran.served, read);
  for (const item of ran.exchanges) {
    assert.ok(!ACCESS_TOKENS.some((token) => (item.authorization ?? "").includes(token)), `${item.method} ${item.path} carried an access token`);
  }
});

test("logs read the runtime output by default, and --build pins the revision the last change acted on", async () => {
  const ran = await session();
  const path = `/workspace/deployments/${ID}/logs`;
  assert.deepEqual(only(ran, "logs", "GET", path).query, { source: "runtime", follow: "false" });
  assert.deepEqual(only(ran, "logs-build", "GET", path).query, { source: "build", revision: "1" });
});

test("no command prints a token; the access token is kept 0600 where deploy saved it, and rotate-token replaced it", async () => {
  const ran = await session();
  for (const item of ran.runs) {
    for (const secret of [WORKSPACE_TOKEN, "test-token-revoked", ...ACCESS_TOKENS]) {
      assert.ok(!`${item.stdout}${item.stderr}`.includes(secret), `${item.id} printed a token`);
    }
  }
  assert.deepEqual(ran.tokenFiles, [{ path: TOKEN_FILE, mode: 0o600, content: `${ACCESS_TOKENS[1]}\n` }]);
});

test("main prints one step's output, as the pages' output blocks run it", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const lines = await main("list");
  assert.deepEqual(lines, ["1 deployment:", `  support-bot  revision 1 live, live revision 1  ${URL_TEXT}`]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), lines);
});

test("in CI: the workspace token comes from OMEGA_CONTROL_PLANE_TOKEN, and --json prints one object", { timeout: 60_000 }, async () => {
  const ci = await runSession(CI_STEPS);
  assert.deepEqual(ci.runs.map((item) => [item.id, item.exit]), CI_STEPS.map((item) => [item.id, item.exit]), ci.runs.map((item) => item.stderr).join("\n"));
  const deployed = JSON.parse(ci.show(ci.runs[0]?.stdout ?? "")) as { name: string; revision: number; status: string; displayStatus: string; tokenFile: string };
  assert.deepEqual([deployed.name, deployed.revision, deployed.status, deployed.displayStatus, deployed.tokenFile], ["support-bot", 1, "live", "live", TOKEN_FILE]);
  const status = JSON.parse(ci.show(ci.runs[1]?.stdout ?? "")) as { deployment: { name: string; liveRevision: number }; health: { status: string }; liveRevision: number };
  assert.deepEqual([status.deployment.name, status.deployment.liveRevision, status.health.status, status.liveRevision], ["support-bot", 1, "ok", 1]);
  assert.ok(ci.runs.flatMap((item) => item.exchanges).every((item) => item.authorization === `Bearer ${WORKSPACE_TOKEN}`));
});

const PAGES = [
  new URL("../../../../docs/public-docs/deploy/quickstart.md", import.meta.url),
  new URL("../../../../docs/public-docs/reference/cli/deploy.md", import.meta.url),
  new URL("../../../../docs/public-docs/deploy/deployments-api.md", import.meta.url)
];

/** The bodies of a page's ```bash fences. */
function bashFences(page: URL): string[] {
  let text: string;
  try { text = readFileSync(page, "utf8"); } catch { return []; }
  return [...text.matchAll(/^```bash\n([\s\S]*?)^```$/gm)].map((match) => match[1] ?? "");
}

test("the pages show every command this test runs, exactly as it runs it", () => {
  const fences = PAGES.flatMap(bashFences);
  const missing = [...STEPS, ...CI_STEPS].filter((item) => !fences.some((fence) => fence.includes(item.command))).map((item) => item.command);
  assert.deepEqual(missing, []);
});

/** A recorded body as the API page shows it: the bundle's bytes and a fresh key are not repeatable, so they are named. */
function named(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value, (key, item: unknown) => {
    if (key === "data" && typeof item === "string") return "<the tar.gz, base64>";
    if (key === "idempotencyKey" && typeof item === "string") return item.replace(/[0-9a-f-]{36}$/, "<uuid>");
    // gzip output bytes (bundle.sha256 and bundle.size) vary slightly across zlib builds while contentSha256 is byte-exact.
    if (key === "bundle" && item !== null && typeof item === "object") {
      const b = item as Record<string, unknown>;
      assert.match(String(b.sha256 ?? ""), /^[0-9a-f]{64}$/);
      const out: Record<string, unknown> = { ...b, sha256: "<gzip-sha256>" };
      if ("size" in b) {
        assert.ok(typeof b.size === "number" && b.size > 0);
        out.size = "<gzip-bytes>";
      }
      return out;
    }
    return item;
  })) as unknown;
}

function fixture(url: URL): unknown {
  return JSON.parse(readFileSync(url, "utf8")) as unknown;
}

/** An answer as the API page shows it: with the deployment's URL the page shows, not the stand-in's own for it. */
function answer(ran: Session, item: StubExchange): unknown {
  return JSON.parse(ran.show(JSON.stringify(item.answer))) as unknown;
}

test("the API page's request and answer bodies are what the CLI sent and accepted", async () => {
  const ran = await session();
  const create = only(ran, "deploy", "POST", "/workspace/deployments");
  assert.deepEqual(named(create.body), named(fixture(new URL("./api/create-request.json", import.meta.url))));
  assert.deepEqual(answer(ran, create), fixture(new URL("./api/create-response.json", import.meta.url)));
  assert.deepEqual(answer(ran, only(ran, "list", "GET", "/workspace/deployments")), fixture(new URL("./api/list-response.json", import.meta.url)));
  assert.deepEqual(named(answer(ran, only(ran, "revisions", "GET", `/workspace/deployments/${ID}`))), named(fixture(new URL("./api/deployment.json", import.meta.url))));
  assert.deepEqual(answer(ran, only(ran, "status", "GET", `/workspace/deployments/${ID}/health`)), fixture(new URL("./api/health.json", import.meta.url)));
  const rollback = only(ran, "rollback", "POST", `/workspace/deployments/${ID}/revisions/1/rollback`);
  assert.deepEqual(rollback.body, fixture(new URL("./api/rollback-request.json", import.meta.url)));
  assert.deepEqual(named(answer(ran, rollback)), named(fixture(new URL("./api/rollback-response.json", import.meta.url))));
  assert.deepEqual(answer(ran, only(ran, "rollback-refused", "POST", `/workspace/deployments/${ID}/revisions/1/rollback`)), fixture(new URL("./api/conflict.json", import.meta.url)));
  assert.deepEqual(named(answer(ran, only(ran, "teardown", "DELETE", `/workspace/deployments/${ID}`))), fixture(new URL("./api/delete-response.json", import.meta.url)));
  const buildLog = String(only(ran, "logs-build", "GET", `/workspace/deployments/${ID}/logs`).answer).trimEnd();
  const normSha12 = (text: string) => text.replace(/sha256 [0-9a-f]{12}/g, "sha256 <gzip-sha256-12>");
  assert.match(buildLog, /sha256 [0-9a-f]{12}/);
  assert.equal(normSha12(buildLog), normSha12(readFileSync(new URL("./api/build-log.txt", import.meta.url), "utf8").trimEnd()));
});
