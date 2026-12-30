// "Operate a desktop app with an agent": one test per step. The first test always runs; the others
// start the real desktop container, with a scripted model in place of a vision model, and read the
// result back from the desktop. They run with Docker and the image built:
//
//   docker build -t omega-computer-use:local docker/computer-use
//   OMEGA_COMPUTER_USE_DOCKER_LIVE=1 node --import tsx --import ./examples/docs/_shared/preload.ts \
//     --test examples/docs/tutorials/computer-use/checkpoints.test.ts
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { scriptedModel } from "@future-agi/omega-core/testing";
import { computerUseImageExists } from "@future-agi/omega-computer-use-provider";
import { main as step1 } from "./01-start-the-desktop.ts";
import { main as step2 } from "./02-operate-an-app.ts";
import { main as step3, questionFor } from "./03-approve-each-action.ts";
import { main as checkpoint, STEP2_TURNS } from "./checkpoint.ts";
import { providerFromCommandLine } from "./model.ts";

const live = process.env.OMEGA_COMPUTER_USE_DOCKER_LIVE === "1" && (await computerUseImageExists());
if (!live && process.env.OMEGA_COMPUTER_USE_DOCKER_LIVE === "1" && process.env.OMEGA_REQUIRE_LIVE_CONTAINER_TESTS === "1") {
  throw new Error("omega-computer-use:local is not built; run: docker build -t omega-computer-use:local docker/computer-use");
}
const skip = !live && "set OMEGA_COMPUTER_USE_DOCKER_LIVE=1 and build omega-computer-use:local";
const lines = (log: { mock: { calls: { arguments: unknown[] }[] } }) => log.mock.calls.map((c) => String(c.arguments[0]));

test("with no container runtime, step 1 says why and starts nothing", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await step1({ dockerPath: "/nonexistent/docker" });
  assert.equal(result, undefined);
  assert.deepEqual(lines(log), ["no desktop: could not start the desktop container: spawn /nonexistent/docker ENOENT."]);
});

test("steps 2 and 3 refuse a model that cannot see the screenshots, before a desktop starts", async () => {
  const blind = scriptedModel({ id: "text-only", turns: ["I cannot see the screen."] });
  const refusal = /the model provider 'text-only' drops images a tool returns, so the agent would act blind/;
  await assert.rejects(step2(blind), refusal);
  await assert.rejects(step3(blind, () => true), refusal);
  assert.equal(blind.requests.length, 0);
});

test("running a step yourself needs a vision model's id or Gemini on Vertex AI", () => {
  assert.throws(() => providerFromCommandLine(["node", "02-operate-an-app.ts"], {}), /Pass a vision model's vendor:model id/);
  assert.equal(STEP2_TURNS.length, 7);
});

test("the terminal approver shows the whole text a type action sends, newlines escaped", () => {
  const text = "echo 'Hello from Omega' > /home/omega/note.txt\nrm -rf ~/work\n";
  const request = { action: { type: "type", text }, risk: "medium", tool: "computer_type", reason: "medium-risk 'type' needs approval" } as const;
  assert.equal(questionFor(request), `type ${JSON.stringify(text)} (medium)? [y/N] `);
});

test("a vendor:model argument wins over OMEGA_LIVE_VERTEX=1", () => {
  const env = { OMEGA_LIVE_VERTEX: "1", OMEGA_VERTEX_CREDS: "/nonexistent/key.json" };
  assert.equal(providerFromCommandLine(["node", "02-operate-an-app.ts", "anthropic:claude-sonnet-4-6"], env).id, "anthropic:claude-sonnet-4-6");
});

test("with OMEGA_LIVE_VERTEX=1, OMEGA_VERTEX_PROJECT names the project, ahead of the key file's", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-computer-use-vertex-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const key = { project_id: "key-project", client_email: "docs@key-project.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }) };
  writeFileSync(join(dir, "key.json"), JSON.stringify(key));
  const projects: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.href === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "vertex-access-token", expires_in: 3600 });
    projects.push(url.pathname.split("/")[3]!);
    throw new Error("no Vertex AI call in this test");
  });
  const env = { OMEGA_LIVE_VERTEX: "1", OMEGA_VERTEX_CREDS: join(dir, "key.json") };
  const request = {
    agent: { id: "operator", name: "Operator", instructions: "", model: "vertex:gemini-3.5-flash" },
    messages: [{ role: "user" as const, content: "hi" }],
    tools: [],
    modalities: ["text" as const]
  };
  const ask = (provider: ReturnType<typeof providerFromCommandLine>) => assert.rejects(provider.generate(request));
  await ask(providerFromCommandLine(["node", "02-operate-an-app.ts"], { ...env, OMEGA_VERTEX_PROJECT: "billing-project" }));
  await ask(providerFromCommandLine(["node", "02-operate-an-app.ts"], env));
  assert.deepEqual(projects, ["billing-project", "key-project"]);
});

test("checkpoint 1: the desktop starts with no network, as a non-root user", { skip }, async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await checkpoint("1");
  assert.deepEqual(lines(log), [
    "screen: 1280x800",
    "screenshot: 1280x800 png",
    "apps: terminal, editor, calculator, clock",
    "network interfaces: lo",
    "runs as uid: 1000"
  ]);
});

test("checkpoint 2: the agent opens the editor, types and saves; the note is on the desktop", { skip }, async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = (await checkpoint("2")) as { saved?: string };
  assert.equal(result.saved, "Hello from Omega");
  assert.deepEqual(lines(log), [
    "#1 session.started (1280x800)",
    "#3 action computer_open_app open_app editor -> xedit",
    "#5 action computer_wait wait 1500ms -> xedit",
    "#7 action computer_click click 300,300 -> xedit",
    '#9 action computer_type type "Hello from Omega" -> xedit',
    "#11 action computer_click click 57,32 -> xedit",
    "screenshots the model saw: 6",
    "answer: I opened the editor, typed 'Hello from Omega' and clicked Save.",
    'note.txt: "Hello from Omega"'
  ]);
});

test("checkpoint 3: the terminal is refused by the allow-list and the Save click by a person", { skip }, async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = (await checkpoint("3")) as { saved?: string };
  assert.equal(result.saved, undefined);
  assert.deepEqual(lines(log), [
    "asked a person: open_app editor (medium): yes",
    "asked a person: click 300,300 (medium): yes",
    'asked a person: type "Hello from Omega" (medium): yes',
    "asked a person: click 57,32 (medium): no",
    "#1 session.started (1280x800)",
    "#2 action.refused computer_open_app open_app terminal ('terminal' is not an allowed app; allowed: editor)",
    "#3 action computer_open_app open_app editor -> xedit",
    "#5 action computer_wait wait 1500ms -> xedit",
    "#7 action computer_click click 300,300 -> xedit",
    '#9 action computer_type type "Hello from Omega" -> xedit',
    "#11 action.refused computer_click click 57,32 (refused by the approver)",
    "answer: I typed the note, but a person refused the click on Save, and the terminal is not allowed.",
    "note.txt: not saved"
  ]);
});
