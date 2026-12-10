// "Answer questions over your documents": every step file is also a program, which
// `node --import tsx <file>` runs on a real model. These tests run each one as a program, under the
// docs preload, whose network guard stops the first request that would leave the machine. A file that
// reaches that request loaded all of its modules. A file caught in an import cycle with a top-level
// await never gets there: Node exits 13 with "unsettled top-level await" and prints nothing.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { describe, test } from "node:test";

const HERE = import.meta.dirname;
const REPO = join(HERE, "../../../..");
const PRELOAD = new URL("../../_shared/preload.ts", import.meta.url).href;
const SECRETS = /(_API_KEY|_API_TOKEN|_ACCESS_TOKEN)$|^(OMEGA_LIVE_MODEL|OMEGA_LIVE_VERTEX|OMEGA_VERTEX_CREDS|GOOGLE_APPLICATION_CREDENTIALS)$/;
// model.ts refuses to build a provider whose key is unset, so the program gets a placeholder key. The guard
// stops the request it would go out on, so the placeholder never leaves the machine.
const PLACEHOLDER_KEY = { OPENAI_API_KEY: "sk-placeholder-the-network-guard-stops-this" };

interface Exit {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Run `file` (relative to this directory) the way a reader does, with the preload added. */
function runAsProgram(file: string, ...args: string[]): Promise<Exit> {
  // No real key and no Vertex key file reaches the program, even when this test runs outside the runner.
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !SECRETS.test(name))), ...PLACEHOLDER_KEY };
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--import", PRELOAD, join(HERE, file), ...args], {
      cwd: REPO,
      env,
      timeout: 90_000,
      killSignal: "SIGKILL"
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const BLOCKED_MODEL_CALL = /NetworkBlockedError: .*POST https:\/\/api\.openai\.com\/v1\/responses was blocked/;

/** The program loaded every module and ran until its model call, which the guard stopped. */
function assertReachedTheModel(run: Exit) {
  assert.doesNotMatch(run.stderr, /unsettled top-level await/i, "an import cycle stopped the program before it ran");
  assert.equal(run.code, 1, `exit ${run.code}; stderr:\n${run.stderr}`);
  assert.match(run.stderr, BLOCKED_MODEL_CALL);
}

describe("each step file runs as a program until its first model call", { concurrency: true }, () => {
  for (const file of ["02-ask.ts", "03-explain.ts", "04-search-tool.ts", "05-take-down.ts"]) {
    test(file, async () => assertReachedTheModel(await runAsProgram(file)));
  }

  // --embedder=openai, not the Ollama default: the guard lets a request to localhost:11434 through, so
  // the default would embed with whatever Ollama server this machine runs.
  test("06-by-meaning.ts --embedder=openai", async () => {
    const run = await runAsProgram("06-by-meaning.ts", "--embedder=openai");
    assertReachedTheModel(run);
    assert.ok(run.stdout.startsWith("Q: Where do I get online in Norway?\nby words: 0 chunk(s)\n"), run.stdout);
    assert.match(run.stderr, /No embeddings, so recall matched words only: .*api\.openai\.com\/v1\/embeddings/);
  });

  for (const file of ["challenges/01-update-a-document.ts", "challenges/02-a-second-company.ts"]) {
    test(file, async () => assertReachedTheModel(await runAsProgram(file)));
  }

  test("challenges/03-a-second-paraphrase.ts --embedder=openai", async () => {
    const run = await runAsProgram("challenges/03-a-second-paraphrase.ts", "--embedder=openai");
    assertReachedTheModel(run);
    assert.ok(run.stdout.startsWith("by words, first: handbook.md, Remote work\n"), run.stdout);
  });

  // The files that call no model run to the end.
  test("01-ingest.ts", async () => {
    const run = await runAsProgram("01-ingest.ts");
    assert.equal(run.code, 0, run.stderr);
    assert.equal(
      run.stdout,
      [
        "handbook: 3 chunk(s), markdown",
        "offices: 2 chunk(s), csv via the tabular connector",
        "it-help: 1 chunk(s), html via the html connector, 2 part(s) dropped",
        ""
      ].join("\n")
    );
  });

  test("checkpoint.ts 6", async () => {
    const run = await runAsProgram("checkpoint.ts", "6");
    assert.equal(run.code, 0, run.stderr);
    assert.match(run.stdout, /^#1 121\.20 = embedding 1 x 120 \+ readmissionDecay 1\.2 x 1$/m);
  });
});
