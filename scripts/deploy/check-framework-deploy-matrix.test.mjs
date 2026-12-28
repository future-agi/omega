import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { matrixProblems, runUpdateDeployMatrix } from "../docs/update-deploy-matrix.mjs";
import {
  buildDeploySecretArgs,
  DEFAULT_MATRIX_PATH,
  loadMatrixSpec,
  providerOf,
  REPO_ROOT,
  runLiveFrameworkCheck,
  runMatrixCli,
} from "./check-framework-deploy-matrix.mjs";

const KEYS = {
  OPENAI_API_KEY: "omega-matrix-unit-key",
  ANTHROPIC_API_KEY: "omega-matrix-unit-key",
};
const COMMIT = "c".repeat(40);
const quiet = { stdout: () => {}, stderr: () => {} };

/** A CLI and an agent server that answer every deploy, but for the project directories in `broken`. */
function fakeDeploys(dir, { broken = {}, env = {} } = {}) {
  const tokenFile = path.join(dir, "token.txt");
  writeFileSync(tokenFile, "test-bearer-token\n", "utf8");
  const deployed = [];
  return {
    deployed,
    env: { ...KEYS, GITHUB_SHA: COMMIT, ...env },
    cliRunner: async (args) => {
      if (args[1] !== "--local-docker") return { code: 0, stdout: "{}", stderr: "" };
      const project = path.basename(args[args.indexOf("--project") + 1]);
      deployed.push(project);
      if (broken[project]) return broken[project]();
      const stdout = JSON.stringify({ url: "http://127.0.0.1:18123", tokenFile });
      return { code: 0, stdout, stderr: "" };
    },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ status: "succeeded", output: { text: "OK", modelCalls: 1 } }),
    }),
  };
}

function withTempDir(prefix, run) {
  return async () => {
    const dir = mkdtempSync(path.join(tmpdir(), prefix));
    try {
      await run(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test(
  "a full run in which every starter answers passes, deploys all twelve starters and records both tables",
  withTempDir("deploy-matrix-full-", async (dir) => {
    const out = path.join(dir, "deploy-matrix-results.json");
    const deps = fakeDeploys(dir);
    assert.equal(await runMatrixCli(["--out", out], quiet, deps), 0);
    const spec = loadMatrixSpec();
    assert.deepEqual(
      deps.deployed.sort(),
      spec.starters.map((starter) => path.basename(starter.starterDir)).sort(),
    );

    const matrixPath = path.join(dir, "matrix-results.json");
    const indexPath = path.join(dir, "index.md");
    writeFileSync(matrixPath, readFileSync(DEFAULT_MATRIX_PATH, "utf8"));
    writeFileSync(
      indexPath,
      readFileSync(path.join(path.dirname(DEFAULT_MATRIX_PATH), "index.md"), "utf8"),
    );
    const recorded = runUpdateDeployMatrix(["--from", out], { matrixPath, indexPath });
    assert.equal(recorded.ok, true, recorded.message);
    const index = readFileSync(indexPath, "utf8");
    for (const starter of spec.starters) {
      const row = index.split("\n").find((line) => line.startsWith(`| \`${starter.id}\` |`));
      assert.match(row, /\| Verified \(live\) \|$/u);
    }
    assert.match(index, /^\| CrewAI \|.*\| Verified \(live\) \|/mu);
    assert.match(
      index,
      /^\| LlamaIndex \|.*\| Not yet \|/mu,
      "nothing was deployed for LlamaIndex",
    );

    const matrix = loadMatrixSpec(matrixPath);
    assert.deepEqual(Object.keys(matrix), Object.keys(spec), "the run's own keys stay out");
    const crewai = matrix.frameworks.find((fw) => fw.id === "crewai");
    assert.equal(crewai.liveRun.commit, COMMIT);
    assert.equal(crewai.liveRun.providerHost, "api.openai.com");
    assert.deepEqual(crewai.requiredSecrets, ["OPENAI_API_KEY"]);
  }),
);

test(
  "a failed and a stopped starter fail the run, and the results still hold every row",
  withTempDir("deploy-matrix-part-", async (dir) => {
    const out = path.join(dir, "results.json");
    const deps = fakeDeploys(dir, {
      broken: {
        "crewai-python": () => ({ code: 1, stdout: "", stderr: "build failed" }),
        strands: () => ({ code: 0, stdout: "not json", stderr: "" }),
      },
    });
    assert.equal(await runMatrixCli(["--out", out], quiet, deps), 1);
    const written = loadMatrixSpec(out);
    assert.deepEqual(matrixProblems(written), []);
    const statusOf = (table, id) => written[table].find((row) => row.id === id).liveStatus;
    assert.equal(statusOf("frameworks", "crewai"), "Failed");
    assert.equal(statusOf("starters", "crewai-python"), "Failed");
    assert.equal(statusOf("frameworks", "strands-agents"), "Failed");
    assert.equal(statusOf("frameworks", "vercel-ai-sdk"), "Verified (live)", "the run went on");
    assert.equal(statusOf("frameworks", "llamaindex"), "Not yet");
  }),
);

test(
  "a run of one framework changes only its rows; a run that proved nothing changes none",
  withTempDir("deploy-matrix-one-", async (dir) => {
    const out = path.join(dir, "results.json");
    const again = path.join(dir, "again.json");
    const run = (args, env) => runMatrixCli(args, quiet, fakeDeploys(dir, { env }));
    assert.equal(await run(["--framework", "mastra", "--out", out]), 0);
    const spec = loadMatrixSpec();
    const written = loadMatrixSpec(out);
    const others = (matrix) => matrix.frameworks.filter((fw) => fw.id !== "mastra");
    assert.deepEqual(others(written), others(spec));
    assert.equal(written.starters.find((s) => s.id === "mastra-ts").liveStatus, "Verified (live)");

    const noKey = ["--framework", "mastra", "--matrix", out, "--out", again];
    assert.equal(await run(noKey, { OPENAI_API_KEY: "" }), 1);
    assert.deepEqual(loadMatrixSpec(again).frameworks, written.frameworks);
    assert.match(loadMatrixSpec(again).runResults[0].reason, /OPENAI_API_KEY is not set/u);

    // An older artifact, recorded after the matrix moved on, changes nothing that its run did not deploy.
    const matrixPath = path.join(dir, "matrix-results.json");
    const indexPath = path.join(dir, "index.md");
    const newer = loadMatrixSpec();
    newer.frameworks.find((fw) => fw.id === "crewai").requiredSecrets = ["ANTHROPIC_API_KEY"];
    writeFileSync(matrixPath, JSON.stringify(newer));
    const index = path.join(path.dirname(DEFAULT_MATRIX_PATH), "index.md");
    writeFileSync(indexPath, readFileSync(index, "utf8"));
    assert.equal(runUpdateDeployMatrix(["--from", out], { matrixPath, indexPath }).ok, true);
    assert.deepEqual(others(loadMatrixSpec(matrixPath)), others(newer));
    assert.deepEqual(
      loadMatrixSpec(matrixPath).frameworks.find((fw) => fw.id === "mastra"),
      written.frameworks.find((fw) => fw.id === "mastra"),
    );
  }),
);

test(
  "only a framework marked customBridgeOnly may lack a starter, and alone it proves nothing",
  withTempDir("deploy-matrix-bridge-", async (dir) => {
    const matrix = path.join(dir, "matrix.json");
    const spec = loadMatrixSpec();
    assert.deepEqual(
      spec.frameworks.filter((fw) => fw.customBridgeOnly).map((fw) => fw.id),
      ["llamaindex"],
    );
    assert.equal(await runMatrixCli(["--framework", "llamaindex"], quiet, fakeDeploys(dir)), 1);
    delete spec.frameworks.find((fw) => fw.id === "llamaindex").customBridgeOnly;
    writeFileSync(matrix, JSON.stringify(spec));
    assert.equal(await runMatrixCli(["--matrix", matrix], quiet, fakeDeploys(dir)), 1);
    assert.equal(await runMatrixCli(["--framework", "mastra,crewia"], quiet, fakeDeploys(dir)), 2);
  }),
);

test(
  "a stand-in provider never counts as live",
  withTempDir("deploy-matrix-standin-", async (dir) => {
    for (const url of [
      "http://127.0.0.1:9999/v1",
      "http://host.docker.internal:9999/v1",
      "https://10.0.0.7/v1",
      "https://[::1]/v1",
      "https://mock/v1",
      "http://api.openai.com/v1",
      "not a url",
    ]) {
      assert.equal(providerOf({}, { OPENAI_BASE_URL: url }).standIn, true, url);
    }
    assert.deepEqual(providerOf({}, {}), { host: "api.openai.com", standIn: false });
    assert.deepEqual(providerOf({}, { OPENAI_BASE_URL: "https://openrouter.ai/api/v1" }), {
      host: "openrouter.ai",
      standIn: false,
    });
    const claude = { requiredSecrets: ["ANTHROPIC_API_KEY"] };
    assert.equal(providerOf(claude, { OPENAI_BASE_URL: "http://127.0.0.1" }).standIn, false);

    const deps = fakeDeploys(dir, { env: { OPENAI_BASE_URL: "http://127.0.0.1:9999/v1" } });
    const [mastra] = loadMatrixSpec().frameworks.filter((fw) => fw.id === "mastra");
    const row = await runLiveFrameworkCheck(mastra, deps);
    assert.equal(row.liveVerified, false);
    assert.equal(row.liveStatus, "Not yet");
    assert.match(row.reason, /stand-in provider at 127\.0\.0\.1:9999/u);
    assert.equal(await runMatrixCli(["--framework", "mastra"], quiet, deps), 1);
  }),
);

test("deploy-matrix spec lists every documented framework and refuses unverified live runs", async () => {
  const spec = loadMatrixSpec(DEFAULT_MATRIX_PATH);
  assert.ok(Array.isArray(spec.frameworks) && spec.frameworks.length === 13);
  assert.ok(Array.isArray(spec.starters) && spec.starters.length === 12);
  assert.deepEqual(matrixProblems(spec), [], "a live row carries the run that proved it");
  const expectedStarterFrameworks = [
    "omega-ts",
    "google-adk",
    "claude-agent-sdk",
    "openai-agents",
    "crewai",
    "pydantic-ai",
    "autogen-agentchat",
    "langgraph-js",
    "langgraph",
    "strands-agents",
    "vercel-ai-sdk",
    "mastra",
  ];
  for (const id of expectedStarterFrameworks) {
    const fw = spec.frameworks.find((row) => row.id === id);
    assert.ok(fw, `missing framework ${id}`);
    assert.ok(fw.starterDir, `${id} must register starterDir`);
    assert.ok(
      Array.isArray(fw.requiredSecrets) && fw.requiredSecrets.length >= 1,
      `${id} must register requiredSecrets`,
    );
  }

  const outDir = mkdtempSync(path.join(tmpdir(), "deploy-matrix-out-"));
  const resultsPath = path.join(outDir, "results.json");
  try {
    let stdout = "";
    let stderr = "";
    const code = await runMatrixCli(["--dry-run", "--json", "--out", resultsPath], {
      stdout: (s) => {
        stdout += s;
      },
      stderr: (s) => {
        stderr += s;
      },
    });
    assert.equal(code, 0, stderr);
    const written = JSON.parse(readFileSync(resultsPath, "utf8"));
    assert.equal(written.dryRun, true);
    assert.equal(written.frameworks.length, spec.frameworks.length);
    const parsed = JSON.parse(stdout);
    const lg = parsed.frameworks.find((fw) => fw.id === "langgraph");
    assert.ok(lg);
    assert.ok(lg.steps.some((step) => step.includes("--secret OPENAI_API_KEY")));
    const claude = parsed.frameworks.find((fw) => fw.id === "claude-agent-sdk");
    assert.ok(claude);
    assert.ok(claude.steps.some((step) => step.includes("--secret ANTHROPIC_API_KEY")));
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test("live mode fails closed (exit 1) when a framework has no established live deployment proof", async () => {
  const code = await runMatrixCli(["--framework", "crewai", "--json"], quiet, { env: {} });
  assert.equal(code, 1);
});

test("runLiveFrameworkCheck forwards --secret flags and reads output.modelCalls from /studio/v1/runs", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "deploy-matrix-secret-"));
  const tokenFile = path.join(dir, "token.txt");
  writeFileSync(tokenFile, "test-bearer-token\n", "utf8");
  const recordedCliCalls = [];
  try {
    const secretArgs = buildDeploySecretArgs(
      { requiredSecrets: ["OPENAI_API_KEY"] },
      { OPENAI_BASE_URL: "http://127.0.0.1:9999/v1", OPENAI_MODEL: "gpt-4o-mini" },
    );
    assert.deepEqual(secretArgs, [
      "--secret",
      "OPENAI_API_KEY",
      "--env",
      "OPENAI_BASE_URL=http://127.0.0.1:9999/v1",
      "--env",
      "OPENAI_MODEL=gpt-4o-mini",
    ]);

    const anthropicSecretArgs = buildDeploySecretArgs(
      { requiredSecrets: ["ANTHROPIC_API_KEY"] },
      {
        ANTHROPIC_BASE_URL: "http://127.0.0.1:9998",
        ANTHROPIC_MODEL: "claude-haiku-4-5",
        OPENAI_BASE_URL: "http://should-not-forward",
      },
    );
    assert.deepEqual(anthropicSecretArgs, [
      "--secret",
      "ANTHROPIC_API_KEY",
      "--env",
      "ANTHROPIC_BASE_URL=http://127.0.0.1:9998",
      "--env",
      "ANTHROPIC_MODEL=claude-haiku-4-5",
    ]);

    const result = await runLiveFrameworkCheck(
      {
        id: "mastra",
        name: "Mastra",
        starterDir: "examples/deploy-matrix/mastra-ts",
        requiredSecrets: ["OPENAI_API_KEY"],
      },
      {
        env: {
          OPENAI_API_KEY: "omega-matrix-unit-test-key",
          GITHUB_SHA: COMMIT,
        },
        cliRunner: async (args) => {
          recordedCliCalls.push(args);
          if (args[0] === "deploy" && args[1] === "--local-docker") {
            return {
              code: 0,
              stdout: JSON.stringify({ url: "http://127.0.0.1:18123", tokenFile }),
              stderr: "",
            };
          }
          return { code: 0, stdout: "{}", stderr: "" };
        },
        fetchImpl: async (url, init) => {
          assert.equal(url, "http://127.0.0.1:18123/studio/v1/runs");
          assert.equal(init.headers.authorization, "Bearer test-bearer-token");
          const body = JSON.parse(init.body);
          assert.equal(body.entry, "agent");
          return {
            ok: true,
            status: 200,
            json: async () => ({
              id: "run-1",
              status: "succeeded",
              output: { text: "OK", modelCalls: 1 },
            }),
          };
        },
      },
    );

    assert.equal(result.liveVerified, true);
    assert.equal(result.liveStatus, "Verified (live)");
    assert.equal(result.modelCalls, 1);
    const deployCall = recordedCliCalls.find(
      (args) => args[0] === "deploy" && args[1] === "--local-docker",
    );
    assert.ok(deployCall);
    const secretIdx = deployCall.indexOf("--secret");
    assert.notEqual(secretIdx, -1);
    assert.equal(deployCall[secretIdx + 1], "OPENAI_API_KEY");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deploy-matrix workflow forwards provider secrets to the live matrix step", () => {
  const workflow = readFileSync(
    path.join(REPO_ROOT, ".github", "workflows", "deploy-matrix.yml"),
    "utf8",
  );
  assert.match(workflow, /OPENAI_API_KEY:\s*\$\{\{\s*secrets\.OPENAI_API_KEY\s*\}\}/u);
  assert.match(workflow, /ANTHROPIC_API_KEY:\s*\$\{\{\s*secrets\.ANTHROPIC_API_KEY\s*\}\}/u);
});
