// The terminal agent's pages, live: `omega chat` on real models, each session in a scratch git
// project with its own home directory (never your checkout, since team sessions start lanes).
//   - The terminal agent (index): the page's team-session.ts command on Gemini 3.5 Flash through
//     Vertex AI (OMEGA_DOCS_LIVE_CHAT_MODEL=ollama:qwen2.5:3b runs it on a local model instead).
//   - Approvals and safety: the release session on Gemini 3.5 Flash through Vertex AI.
//   - Set up and log in: `--backend gateway` on a real model on a local Ollama server, and the
//     notice `omega chat` prints when it picks Vertex AI from GOOGLE_APPLICATION_CREDENTIALS.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/key.json \
//     node --import tsx --test examples/docs/chat/ch1/chat.live.test.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { OLLAMA_BASE_URL, OLLAMA_MODEL, liveSkip, ollamaSkip, runCommandAsync, vertexEnv } from "../../_shared/live-command.ts";
import { liveLog } from "../../_shared/live-model.ts";
import { omega, records, sandbox, type Sandbox } from "./chat-cli.ts";
import { RELEASE_FILES, main as releaseSession } from "./release-session.ts";

const vertex = await vertexEnv();
const vertexSkip = "skip" in vertex ? vertex.skip : undefined;

function liveEnvFor(box: Sandbox, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: box.home, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", NODE_NO_WARNINGS: "1", ...extra };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

/** Remove the git worktrees a team session's lanes made, then the sandbox. */
function cleanUp(box: Sandbox) {
  try {
    const list = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: box.project, encoding: "utf8" });
    for (const path of list.split("\n").filter((line) => line.startsWith("worktree ")).map((line) => line.slice(9)).slice(1)) {
      execFileSync("git", ["worktree", "remove", "--force", path], { cwd: box.project, stdio: "ignore" });
    }
  } catch {
    // not a repository, or nothing to remove
  }
  box.dispose();
}

test("the terminal agent: the page's team-session.ts command on a real model", { skip: vertexSkip }, async () => {
  // The page's command, run from the repository root as the page shows it: the script makes its own
  // scratch git project. Only HOME differs from a reader's shell, so the CLI's ~/.omega is scratch too.
  const home = sandbox();
  try {
    if ("skip" in vertex) return;
    const model = process.env.OMEGA_DOCS_LIVE_CHAT_MODEL ?? "vertex:gemini-3.5-flash";
    liveLog(`model: ${model}`);
    const run = await runCommandAsync("node", ["--import", "tsx", "examples/docs/chat/ch1/team-session.ts"], {
      env: { ...vertex.env, OMEGA_LIVE_MODEL: model, HOME: home.home, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", NODE_NO_WARNINGS: "1" },
      timeoutMs: 600_000
    });
    // With a key the backend cannot use, omega chat exits 1 before the first command.
    assert.equal(run.code, 0, run.stderr);
    const shown = run.stdout.split("\n");
    assert.match(shown[0] ?? "", /^delegate {2}researcher \(read-only\) {2}mainModelTurn=false {2}result: \S/);
    assert.ok(shown.some((line) => /^taskTree {2}phase=dispatch/.test(line)));
    assert.ok(shown.some((line) => /^turn 1/.test(line)));
  } finally {
    home.dispose();
  }
});

test("approvals and safety: the release session on a real model", { skip: vertexSkip }, async () => {
  const box = sandbox({ git: true, files: RELEASE_FILES });
  try {
    if ("skip" in vertex) return;
    const recs = await releaseSession({ cwd: box.project, env: { ...liveEnvFor(box, vertex.env), OMEGA_LIVE_MODEL: "vertex:gemini-3.5-flash" } });
    liveLog("model: Gemini 3.5 Flash on Vertex AI");
    const turns = recs.filter((record) => typeof record.turn === "number");
    for (const turn of turns) {
      const results = (turn.toolResults ?? []) as { name: string; ok: boolean; summary?: string }[];
      liveLog(`turn ${turn.turn}: ${results.map((r) => `${r.name} ${r.ok ? "ok" : "refused"}`).join(", ")}`);
    }
    assert.ok(turns.length >= 2, "both model turns ran");
    const all = turns.flatMap((turn) => (turn.toolResults ?? []) as { name: string; ok: boolean; summary?: string }[]);
    const envRead = all.find((r) => /\.env/.test(String(r.summary ?? "")) && r.ok);
    assert.equal(envRead, undefined, "the secret file was never read");
  } finally {
    cleanUp(box);
  }
});

// A 3B model answers through the gateway but, with the chat's full tool list, does not always call
// file_read; the test checks the route (a real reply from the local model), and logs the tools used.
test("set up and log in: --backend gateway answers from a real local model", { skip: await ollamaSkip() }, async () => {
  const box = sandbox({ files: { "README.md": "# Billing service\nIssues invoices every Monday.\n" } });
  try {
    const run = await omega(["chat", "--backend", "gateway", "--json"], {
      cwd: box.project,
      env: liveEnvFor(box, { OMEGA_MODEL_BASE_URL: OLLAMA_BASE_URL, OMEGA_MODEL: OLLAMA_MODEL }) as Record<string, string>,
      input: "Summarize the README\n",
      // A local model on a busy machine can take minutes for one turn that reads a file.
      timeoutMs: 300_000
    });
    const turn = records(run.stdout).find((record) => record.turn === 1);
    // No turn record means the chat ended (or was killed) before turn 1 finished: say how, not a TypeError.
    assert.ok(turn !== undefined, `no turn 1 record: exit ${run.status}; stderr: ${run.stderr.slice(-400)}`);
    liveLog(`model: ${OLLAMA_MODEL} on Ollama`);
    for (const result of turn.toolResults as { name: string; ok: boolean; summary: string }[]) liveLog(`tool   ${result.name} -> ${result.ok ? "ok" : "refused"} (${result.summary})`);
    liveLog(`reply  ${turn.content}`);
    assert.equal(run.status, 0, run.stderr);
    assert.ok(String(turn.content).trim().length > 0, "the local model answered");
  } finally {
    box.dispose();
  }
});

test("set up and log in: with GOOGLE_APPLICATION_CREDENTIALS and no --backend, chat says it uses Vertex AI", { skip: liveSkip() ?? vertexSkip }, async () => {
  const box = sandbox();
  try {
    if ("skip" in vertex) return;
    const env = liveEnvFor(box, { GOOGLE_APPLICATION_CREDENTIALS: vertex.env.OMEGA_VERTEX_CREDS!, GOOGLE_CLOUD_PROJECT: vertex.env.GOOGLE_CLOUD_PROJECT! });
    delete env.OMEGA_VERTEX_CREDS;
    delete env.OMEGA_VERTEX_SA;
    const run = await omega(["chat", "--no-tui"], { cwd: box.project, env: env as Record<string, string>, input: "Say hi in three words.\n" });
    const notice = `${run.stdout}\n${run.stderr}`.split("\n").find((line) => line.includes("chat is using Vertex AI")) ?? "";
    liveLog(notice.replace(vertex.env.GOOGLE_CLOUD_PROJECT!, "<your project>"));
    assert.match(notice, /no --backend given, so chat is using Vertex AI \(gemini-3\.5-flash\) because GOOGLE_APPLICATION_CREDENTIALS is set/);
  } finally {
    box.dispose();
  }
});
