import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// Lead ruling 184 (the ruling-72 class, after audit L06-M3): whenever the code worker's skeptic delivers a refuted
// answer (`exhaustion: "deliver_refuted"`), the turn prints the `Verification: refuted.` caveat, whatever the session
// flags. The skeptic gate reads only --save-interactive-session and --resume-interactive-session, so
// `omega code-worker repl --no-save-interactive-session` or `--no-save-worker-session`, or a first
// `--save-worker-session` turn, runs the skeptic, and the repl printed only the turn's content: the refuted answer
// reached the user with no caveat. Real `omega` processes against the built binary and a scripted model on 127.0.0.1;
// no model is called.

const CLI = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const TASK = "What is 6*7, with units?";
const ANSWER = "The answer is 42.";
const FLAW = "the answer omits the units";
/** The line `omega code-worker chat` prints for a delivered refuted answer (code-worker-chat-run-receipt.ts). */
const CAVEAT = `Verification: refuted. An independent check could not confirm this: ${FLAW}`;
// One initial check, one regular repair from the CLI flag, and two core continuations.
const CHECKS_PER_REFUTED_TURN = 1 + 1 + 2;
const cleanup: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const undo of cleanup.splice(0).reverse()) await undo();
});

/** An OpenAI-compatible endpoint that answers every task with ANSWER and, asked as the skeptic, refutes it. */
async function scriptedModel(): Promise<{ readonly baseUrl: string; readonly skepticCalls: () => number }> {
  let skepticCalls = 0;
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      if (request.method !== "POST" || request.url?.endsWith("/chat/completions") !== true) {
        response.writeHead(404).end();
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { messages?: unknown; stream?: boolean };
      const skeptic = JSON.stringify(body.messages ?? []).includes("You are an ADVERSARIAL VERIFIER.");
      if (skeptic) skepticCalls += 1;
      const content = skeptic ? `VERDICT: WRONG\nFLAW: ${FLAW}` : ANSWER;
      const usage = { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 };
      if (body.stream === true) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.end([
          `data: ${JSON.stringify({ id: "scripted", model: "scripted", choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: "stop" }] })}`,
          `data: ${JSON.stringify({ id: "scripted", model: "scripted", choices: [], usage })}`,
          "data: [DONE]",
          ""
        ].join("\n\n"));
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({
        id: "scripted",
        model: "scripted",
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage
      }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, skepticCalls: () => skepticCalls };
}

/** Runs `omega code-worker <args>` in a fresh workspace with a fresh HOME, OMEGA_HOME and OMEGA_BRAIN_DIR. */
async function omegaCodeWorker(
  args: readonly string[],
  stdin: string
): Promise<{ readonly code: number | null; readonly out: string; readonly err: string; readonly skepticCalls: number }> {
  const scratch = mkdtempSync(path.join(tmpdir(), "omega-cw-refuted-caveat-"));
  cleanup.push(() => rmSync(scratch, { recursive: true, force: true }));
  const workspace = path.join(scratch, "workspace");
  mkdirSync(workspace);
  const model = await scriptedModel();
  const child = spawn(process.execPath, [CLI, "code-worker", ...args, "--sandbox-root", workspace, "--base-url", model.baseUrl, "--model", "scripted", "--adversarial-verify-retries", "1"], {
    cwd: workspace,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: path.join(scratch, "home"),
      OMEGA_HOME: path.join(scratch, "omega-home"),
      OMEGA_BRAIN_DIR: path.join(scratch, "brain"),
      NO_COLOR: "1",
      NODE_NO_WARNINGS: "1",
      OMEGA_OFFLINE: "1"
    },
    stdio: ["pipe", "pipe", "pipe"]
  });
  let out = "";
  let err = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { out += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { err += chunk; });
  child.stdin.end(stdin);
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  return { code, out, err, skepticCalls: model.skepticCalls() };
}

const count = (text: string, needle: string): number => text.split(needle).length - 1;
/** The repl's text output for a delivered refuted answer: the caveat, a blank line, then the answer. */
const CAVEAT_ABOVE_ANSWER = `${CAVEAT}\n\n${ANSWER}`;

describe.skipIf(!existsSync(CLI))("omega code-worker prints the refuted caveat with every delivered refuted answer (built CLI, ruling 184)", () => {
  it("repl --no-save-interactive-session prints the caveat on a task turn and a /fresh turn", async () => {
    const run = await omegaCodeWorker(["repl", "--no-save-interactive-session"], `${TASK}\n/fresh ${TASK}\n/exit\n`);
    expect(run.code, run.err).toBe(0);
    expect(run.skepticCalls).toBe(2 * CHECKS_PER_REFUTED_TURN);
    expect(count(run.out, ANSWER)).toBe(2);
    expect(count(run.out, CAVEAT)).toBe(2);
    expect(count(run.out, CAVEAT_ABOVE_ANSWER)).toBe(2);
  }, 120_000);

  it("repl --no-save-worker-session prints the caveat above the answer", async () => {
    const run = await omegaCodeWorker(["repl", "--no-save-worker-session"], `${TASK}\n/exit\n`);
    expect(run.code, run.err).toBe(0);
    expect(run.skepticCalls).toBe(CHECKS_PER_REFUTED_TURN);
    expect(count(run.out, CAVEAT)).toBe(1);
    expect(run.out).toContain(CAVEAT_ABOVE_ANSWER);
  }, 120_000);

  it("repl --save-worker-session prints the caveat on its first turn", async () => {
    const run = await omegaCodeWorker(["repl", "--save-worker-session"], `${TASK}\n/exit\n`);
    expect(run.code, run.err).toBe(0);
    expect(run.skepticCalls).toBe(CHECKS_PER_REFUTED_TURN);
    expect(run.out).toContain(ANSWER);
    expect(run.out).toContain(CAVEAT_ABOVE_ANSWER);
  }, 120_000);

  it("continue --save-worker-session prints the caveat on its first turn", async () => {
    const run = await omegaCodeWorker(["continue", "--save-worker-session", "--task", TASK], "");
    expect(run.code, run.err).toBe(0);
    expect(run.skepticCalls).toBe(CHECKS_PER_REFUTED_TURN);
    expect(run.out).toContain(ANSWER);
    expect(run.out).toContain(CAVEAT);
  }, 120_000);

  it("a saved interactive session, as each repl turn is by default, runs no skeptic and prints no caveat (control)", async () => {
    const run = await omegaCodeWorker(["repl"], `${TASK}\n/exit\n`);
    expect(run.code, run.err).toBe(0);
    expect(run.skepticCalls).toBe(0);
    expect(run.out).toContain(ANSWER);
    expect(run.out).not.toContain("Verification:");
  }, 120_000);

  it("--json carries the verdict in `verification`, as before, and no caveat line (control)", async () => {
    const chat = await omegaCodeWorker(["continue", "--no-save-interactive-session", "--task", TASK, "--json"], "");
    expect(chat.code, chat.err).toBe(0);
    const response = JSON.parse(chat.out) as { content?: unknown; verification?: unknown };
    expect(response.content).toBe(ANSWER);
    expect(response.verification).toMatchObject({ status: "refuted", claim: `An independent check could not confirm this: ${FLAW}` });
    const repl = await omegaCodeWorker(["repl", "--no-save-interactive-session", "--json"], `${TASK}\n/exit\n`);
    expect(repl.code, repl.err).toBe(0);
    const session = JSON.parse(repl.out) as { turns: { content?: unknown }[] };
    expect(session.turns.map((turn) => turn.content)).toEqual([ANSWER]);
    expect(repl.out).not.toContain("Verification: refuted.");
  }, 120_000);
});
