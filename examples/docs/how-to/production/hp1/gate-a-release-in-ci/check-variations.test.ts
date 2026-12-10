// Tests "Gate a release in CI", Variations and Limits: the eval on your own model, the documented provider
// replacements end to end, and the judge-only limit of a suite file. Split from check.test.ts so each file
// stays well inside the docs snippet runner's per-file time limit. Every command is the built CLI; the
// deployment and the model are stand-ins on 127.0.0.1.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { startChatModel, startHealthEndpoint } from "../support/local-servers.ts";
import { scratchProject } from "../support/omega-cli.ts";
import { PROJECT, SCRIPT } from "./check.ts";

type Gate = { id: string; required: boolean; status: string };
type Release = { id: string; status: string; environment: string; gates: Gate[]; metadata?: Record<string, unknown> };
const readJson = <T>(dir: string, path: string): T => JSON.parse(readFileSync(join(dir, path), "utf8")) as T;

test("variation: the eval runs on your own model through an OpenAI-compatible endpoint", async () => {
  const model = await startChatModel(({ system, user }) =>
    system.includes("exact error") ? `Summary: ${user}` : "A customer reported a problem.");
  const project = scratchProject(PROJECT, "omega-release-gate-");
  try {
    const spec = readJson<Record<string, unknown>>(project.dir, "omega.agent.json");
    project.write("omega.agent.json", JSON.stringify({ ...spec, model: "openai:gpt-4o-mini" }));
    const env = { OMEGA_MODEL_BASE_URL: model.baseUrl, OMEGA_MODEL: "gpt-4o-mini", OMEGA_MODEL_API_KEY: "from-the-ci-secret-store" };
    // The command the variation shows.
    const args = ["eval", "--spec", "omega.agent.json", "--suite", "omega.eval.json", "--json",
      "--provider", "chat-completions", "--provider-id", "openai:gpt-4o-mini"];
    project.write("model-id.sh", "node -p 'require(\"./omega.agent.json\").model'\n");
    const modelId = await project.bash(join(project.dir, "model-id.sh"));
    assert.equal(modelId.stdout.trim(), "openai:gpt-4o-mini", "the shown $(node -p ...) reads the spec's model");
    const passing = await project.omega(args, env);
    assert.equal(passing.exit, 0, passing.stderr);
    assert.equal(model.requests.length, 2, "one request per case, to the endpoint");
    assert.ok(model.requests.every((r) => r.model === "gpt-4o-mini" && r.authorization === "Bearer from-the-ci-secret-store"));
    assert.ok(model.requests.every((r) => r.system.includes("Keep the product area and the exact error.")));
    // A change to the instructions that drops the rule makes the stand-in model vague: the eval fails.
    project.write("omega.agent.json", JSON.stringify({ ...spec, model: "openai:gpt-4o-mini", instructions: "Summarize the ticket." }));
    const regressed = await project.omega(args, env);
    assert.equal(regressed.exit, 1);
    const result = JSON.parse(regressed.stdout) as { passed: boolean; failedCases: number };
    assert.deepEqual([result.passed, result.failedCases], [false, 2]);
    // The release record resolves the spec's vendor model too (built, never called), so the release steps follow.
    const record = await project.omega(["release", "create", "--spec", "omega.agent.json", "--json"]);
    assert.equal(record.exit, 0, record.stderr);
    const release = (JSON.parse(record.stdout) as { release: Release }).release;
    assert.notEqual(release.status, "blocked");
    assert.notEqual(release.gates.find((gate) => gate.id === "contract")?.status, "failed");
    // ...and omega contract, given the same provider flags, resolves it.
    const contract = await project.omega(["contract", "--spec", "omega.agent.json", "--provider", "chat-completions",
      "--provider-id", "openai:gpt-4o-mini"], env);
    assert.equal(contract.exit, 0, contract.stdout);
  } finally {
    project.remove();
    await model.close();
  }
});

test("variation: the documented provider replacements promote a non-echo release end to end", async () => {
  const model = await startChatModel(({ user }) => `Summary: ${user}`);
  const health = await startHealthEndpoint();
  const project = scratchProject(PROJECT, "omega-release-gate-live-");
  try {
    const spec = readJson<Record<string, unknown>>(project.dir, "omega.agent.json");
    project.write("omega.agent.json", JSON.stringify({ ...spec, model: "openai:gpt-4o-mini" }));
    const page = readFileSync(new URL(
      "../../../../../../docs/public-docs/how-to/production/gate-a-release-in-ci.md", import.meta.url
    ), "utf8");
    const variation = page.split("<!-- tab: Your own model -->")[1]!.split("<!-- tab: After promotion -->")[0]!;
    const commands = [...variation.matchAll(/```bash\n([\s\S]*?)\n```/g)]
      .flatMap((match) => match[1]!.replace(/\\\n\s*/g, " ").split("\n"));
    let script = readFileSync(SCRIPT, "utf8");
    for (const command of commands) {
      if (command.startsWith("omega eval ")) {
        script = script.replace(/omega eval[^\n]+?(?= > \.omega\/gate\/eval\.json)/, () => command);
      } else if (command.startsWith("omega contract ")) {
        script = script.replace(/omega contract[\s\S]*? > \/dev\/null/, () => command);
      }
    }
    project.write("release-gate-live.sh", script);
    const run = await project.bash(join(project.dir, "release-gate-live.sh"), [], {
      HEALTH_URL: health.healthUrl,
      OMEGA_MODEL_BASE_URL: model.baseUrl,
      OMEGA_MODEL: "gpt-4o-mini"
    });
    assert.equal(run.exit, 0, `${run.stdout}\n${run.stderr}`);
    assert.equal(model.requests.length, 2, "the eval calls the stand-in, while contract checks do not");
    const store = readJson<{ releases: Release[] }>(project.dir, ".omega/releases.json").releases;
    assert.deepEqual(store.map(({ status, environment }) => [status, environment]),
      [["ready", "development"], ["promoted", "production"]]);
    assert.ok(existsSync(join(project.dir, ".omega/contract.json")));
  } finally {
    project.remove();
    await health.close();
    await model.close();
  }
});

test("limit: in a suite file every check is a judge; a case with no judge passes", async () => {
  const project = scratchProject(PROJECT, "omega-release-gate-");
  try {
    project.write("loose.eval.json", JSON.stringify({
      id: "loose",
      cases: [{ id: "shorthand-ignored", input: "hello", expectedOutputContains: "never in the output" }]
    }));
    const run = await project.omega(["eval", "--spec", "omega.agent.json", "--suite", "loose.eval.json", "--json"]);
    assert.equal(run.exit, 0);
    const result = JSON.parse(run.stdout) as { cases: { passed: boolean; judges: unknown[] }[] };
    assert.deepEqual([result.cases[0]?.passed, result.cases[0]?.judges.length], [true, 0]);
  } finally {
    project.remove();
  }
});
