// Headless `omega chat "<prompt>"`: a one-shot run that changed files in the workspace is asked to run the workdir's
// own tests before it finishes, up to 3 reminders, and `--verify-gate off` (or the chat config's `"verifyGate": "off"`)
// turns that off. A scripted provider, a temp workspace and an in-memory session store; no network.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ToolCall
} from "@omega/core";
import { chatCommand } from "./chat-command.js";
import { CHAT_HEADLESS_VERIFY_GATE_MAX_NUDGES, REMINDER, VERIFICATION_WITHHELD, projectState } from "./chat/headless-verify-gate.js";
import { recordDirectoryTrustDecision } from "./chat/directory-trust.js";

const EMPTY_EXECUTED_SPEC_CONTRACT = JSON.stringify({
  deliverables: [], statedCheck: null, properties: [], sizeLimits: [], requiredMechanisms: [], mechanismGroundings: [], examples: []
});
// The chat assembly's organs call the same provider; their requests are not the agent's turn.
const ORGAN_AGENT_IDS: ReadonlySet<string> = new Set([
  "chat-metacognition-monitor", "chat-forage-relevance", "chat-forge-codegen", "chat-model-skeptic-verifier",
  "harness-metacognition", "harness-forage-relevance", "harness-forge-codegen"
]);

const call = (name: string, args: Record<string, unknown>, id = name): ModelResponse =>
  ({ content: "", toolCalls: [{ id, name, arguments: args as ToolCall["arguments"] }] });
const done: ModelResponse = { content: "Done." };
/** The same answer or call from a model that writes for a while. */
const slow = new Set<ModelResponse>();
const slowly = (response: ModelResponse): ModelResponse => {
  const copy = { ...response };
  slow.add(copy);
  return copy;
};
const SLOW_ANSWER_MS = 1_500;
const write = (id = "write-1"): ModelResponse => call("file_write", { path: "answer.py", content: "ANSWER = 42\n" }, id);

/** Answers the agent's own requests from a script, and every organ or verifier request with a fixed reply. */
class ScriptedChatProvider implements ModelProvider {
  readonly id = "fixture-headless-gate";
  readonly supports = ["text"] as const;
  readonly agentRequests: ModelRequest[] = [];
  readonly verifierRequests: ModelRequest[] = [];
  constructor(
    private readonly script: readonly ModelResponse[],
    private readonly onVerifierRequest?: (request: ModelRequest, index: number) => ModelResponse
  ) {}
  private respond(request: ModelRequest): ModelResponse {
    if (request.agent.id === "chat-model-skeptic-verifier") return { content: "VERDICT: CORRECT" };
    if (request.agent.id === "omega-contract-verifier") {
      this.verifierRequests.push(JSON.parse(JSON.stringify({ ...request, signal: undefined })) as ModelRequest);
      if (this.onVerifierRequest !== undefined) {
        return this.onVerifierRequest(request, this.verifierRequests.length - 1);
      }
      throw new Error(`unexpected omega-contract-verifier request ${this.verifierRequests.length}`);
    }
    if (request.messages.some((message) => typeof message.content === "string" && message.content.toLowerCase().includes("verification-contract extractor"))) {
      return { content: EMPTY_EXECUTED_SPEC_CONTRACT };
    }
    if (ORGAN_AGENT_IDS.has(request.agent.id)) return { content: "ok" };
    this.agentRequests.push(JSON.parse(JSON.stringify({ ...request, signal: undefined })) as ModelRequest);
    const response = this.script[this.agentRequests.length - 1];
    if (response === undefined) throw new Error(`unexpected agent request ${this.agentRequests.length}`);
    return response;
  }
  async generate(request: ModelRequest): Promise<ModelResponse> {
    const response = this.respond(request);
    if (slow.has(response)) await new Promise((resolve) => setTimeout(resolve, SLOW_ANSWER_MS));
    return response;
  }
  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await this.generate(request);
    for (const toolCall of response.toolCalls ?? []) yield { kind: "model.stream.tool_call", toolCall };
    if (response.content) yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
  /** The gate's reminders in the agent's latest request. */
  reminders(): Message[] {
    return (this.agentRequests.at(-1)?.messages ?? []).filter((message) => message.role === "user" && message.content === REMINDER);
  }
}

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/** A temp workspace, trusted unless `trusted` is false (with `test_x.py` unless `tests` is false), and its own OMEGA_HOME. */
function workspaceWith(options: { readonly trusted?: boolean; readonly tests?: boolean; readonly homeConfig?: Record<string, unknown>; readonly files?: Record<string, string> } = {}) {
  const home = mkdtempSync(path.join(tmpdir(), "omega-headless-gate-home-"));
  const workspace = mkdtempSync(path.join(tmpdir(), "omega-headless-gate-ws-"));
  dirs.push(home, workspace);
  if (options.tests !== false) writeFileSync(path.join(workspace, "test_x.py"), "from answer import ANSWER\n\ndef test_answer():\n    assert ANSWER == 42\n", "utf8");
  if (options.homeConfig !== undefined) writeFileSync(path.join(home, "config.json"), JSON.stringify(options.homeConfig), "utf8");
  for (const [name, text] of Object.entries(options.files ?? {})) writeFileSync(path.join(workspace, name), text, "utf8");
  const env = { OMEGA_HOME: home } as NodeJS.ProcessEnv;
  if (options.trusted !== false) recordDirectoryTrustDecision({ workspaceRoot: workspace, decision: "trusted", sessionId: "fixture-trusted", env });
  return { workspace, env };
}

async function runChat(script: readonly ModelResponse[], args: readonly string[], options: { readonly trusted?: boolean; readonly tests?: boolean; readonly homeConfig?: Record<string, unknown>; readonly files?: Record<string, string>; readonly stdin?: readonly string[]; readonly confirmResult?: boolean; readonly extraEnv?: Record<string, string>; readonly onVerifierRequest?: (request: ModelRequest, index: number) => ModelResponse } = {}) {
  const { workspace, env } = workspaceWith(options);
  if (options.extraEnv !== undefined) Object.assign(env, options.extraEnv);
  const provider = new ScriptedChatProvider(script, options.onVerifierRequest);
  let text = "", errorText = "";
  let confirmCalls = 0;
  const code = await chatCommand(["--json", "--model", provider.id, "--session", "headless-gate", ...args], {
    stdout: { write: (value: string) => ((text += value), true) },
    stderr: { write: (value: string) => ((errorText += value), true) },
    isTty: false,
    env,
    provider,
    workspace,
    memory: new InMemoryMemoryStore(),
    sessionStore: new InMemoryDurableRunStore(),
    sleep: async () => {},
    confirm: async () => { confirmCalls += 1; return options.confirmResult ?? true; },
    ...(options.stdin !== undefined ? { stdin: (async function* () { yield* options.stdin!; })() } : {})
  });
  const records = text.split("\n").flatMap((line) => {
    try { const value = JSON.parse(line) as Record<string, unknown>; return typeof value.turn === "number" ? [value] : []; } catch { return []; }
  });
  return { code, text, errorText, workspace, confirmCalls, provider, records, record: records.at(-1) };
}

describe("headless omega chat: the verify gate on a one-shot run", () => {
  it("keeps the summary that the reminder followed, with what came after it, in --json content", async () => {
    const summary: ModelResponse = { content: "I set ANSWER. The CSV path is not finished." };
    const recap: ModelResponse = { content: "I ran the tests: 1 passed." };
    const run = await runChat([write(), summary, recap, recap, recap], ["fix it"]);
    expect(run.provider.reminders()).toHaveLength(1);
    expect(run.record?.content).toBe("I set ANSWER. The CSV path is not finished.\n\nI ran the tests: 1 passed.");
  });

  it("a one-shot that changed a file in a workdir with tests gets the gate's reminder in its next request after it answers", async () => {
    const run = await runChat([write(), done, done, done, done], ["fix it"]);
    expect(run.code).toBe(0);
    const [first, second] = run.provider.agentRequests;
    expect(first?.messages.some((message) => message.content === REMINDER)).toBe(false);
    expect(second?.messages.some((message) => message.content === REMINDER)).toBe(false);
    const third = run.provider.agentRequests[2];
    // Chat may add its own system context after the user turn; the reminder is the request's last user message.
    expect(third?.messages.filter((message) => message.role === "user").at(-1)).toMatchObject({ content: REMINDER, metadata: { runtimeContinuation: "verify_before_finish" } });
  });

  it("with the agent running nothing after its change, maxNudges reminders, then the next answer ends the turn and counts an override", async () => {
    const dones = Array.from({ length: CHAT_HEADLESS_VERIFY_GATE_MAX_NUDGES + 1 }, () => done);
    const run = await runChat([write(), ...dones], ["fix it"]);
    expect(run.code).toBe(0);
    expect(run.provider.agentRequests).toHaveLength(CHAT_HEADLESS_VERIFY_GATE_MAX_NUDGES + 2);
    expect(run.provider.reminders()).toHaveLength(CHAT_HEADLESS_VERIFY_GATE_MAX_NUDGES);
    expect(run.record?.content).toBe("Done.");
    expect(run.record?.verifyGate).toMatchObject({ nudges: CHAT_HEADLESS_VERIFY_GATE_MAX_NUDGES, overridden: 1, qualifyingChecks: 0 });
  });

  it("in a workdir without tests, a successful substantive command after the change clears the gate", async () => {
    const run = await runChat([write(), call("terminal_exec", { command: "node -e \"console.log(42)\"" }, "check-1"), done], ["fix it"], { tests: false });
    expect(run.code).toBe(0);
    expect(run.provider.agentRequests).toHaveLength(3);
    expect(run.provider.reminders()).toHaveLength(0);
    expect(run.record?.verifyGate).toMatchObject({ nudges: 0, overridden: 0, fallback: true });
  });

  it("a typecheck after the change, then a read-only git status, ends the turn at its answer with no reminder", async () => {
    const files = { "package.json": JSON.stringify({ name: "app", scripts: { typecheck: "node -e \"process.exit(0)\"" } }) };
    const script = [write(), call("shell", { command: "npm run typecheck" }, "check-1"), call("shell", { command: "ls -la && git status --short" }, "status-1"), { content: "Fixed it; the typecheck passes." }];
    const run = await runChat(script, ["fix it"], { files });
    expect(run.code).toBe(0);
    expect(run.provider.agentRequests).toHaveLength(4);
    expect(run.provider.reminders()).toHaveLength(0);
    expect(run.record?.content).toBe("Fixed it; the typecheck passes.");
    expect(run.record?.verifyGate).toMatchObject({ nudges: 0, overridden: 0, qualifyingChecks: 1 });
  });

  it.each([
    ["node -e \"process.exit(1)\"", 0],
    ["node -e \"require('fs').writeFileSync('answer.py', 'ANSWER = 1')\"; exit 1", 1],
    ["node -e \"require('fs').mkdirSync('coverage', { recursive: true }); require('fs').writeFileSync('coverage/index.html', '1')\"; exit 1", 0],
    // Omega writes its own folder into the project while a command runs; without git nothing hides it.
    ["node -e \"require('fs').mkdirSync('.omega', { recursive: true }); require('fs').writeFileSync('.omega/chat-memory.json', String(Date.now()))\"; exit 1", 0],
  ])("a command that ends with an error counts as a change only when it changed a file of the project: %s", async (command, reminders) => {
    const run = await runChat([call("shell", { command }, "tests-1"), done, done], ["run the tests and tell me which fail"]);
    expect(run.code).toBe(0);
    expect(run.provider.reminders()).toHaveLength(reminders);
    expect(run.record?.verifyGate).toMatchObject({ nudges: reminders });
  });

  it("the reminder orders no repair of what the run did not break", () => {
    expect(REMINDER).toMatch(/because of your change/u);
    expect(REMINDER).toMatch(/otherwise say which fail/u);
  });

  const LATER = "node -e \"setTimeout(() => require('fs').writeFileSync('answer.py', 'ANSWER = 1'), 600)\"";
  const NEXT = slowly(call("shell", { command: "node -e \"process.exit(0)\"" }, "next-1"));
  // A sandbox can end a job behind a command together with that command. Then nothing is written, and nothing has to be said.
  it.each<[string, readonly ModelResponse[], number | "when it was written"]>([
    ["a job behind the command, then another command", [call("shell", { command: `(${LATER}) > /dev/null 2>&1 &` }, "job-1"), NEXT, done, done], "when it was written"],
    ["a job behind the command, while the model writes its answer", [call("shell", { command: `(${LATER}) > /dev/null 2>&1 &` }, "job-1"), slowly(done), done], "when it was written"],
    ["a command in the background, then another one", [call("shell", { command: LATER, background: true }, "job-1"), NEXT, done, done], 1],
    ["a command in the background, while the model writes its answer", [call("shell", { command: LATER, background: true }, "job-1"), slowly(done), done], 1],
    ["a server in the background that writes nothing", [call("shell", { command: "node -e \"setTimeout(() => {}, 1000)\"", background: true }, "job-1"), NEXT, slowly(done)], 0],
  ])("what is written when no command runs is a change of the run too: %s", async (_name, script, reminders) => {
    const run = await runChat(script, ["start it"]);
    expect(run.code).toBe(0);
    const isWritten = existsSync(path.join(run.workspace, "answer.py"));
    expect(run.provider.reminders()).toHaveLength(reminders === "when it was written" ? Number(isWritten) : reminders);
    expect(run.record?.content).toBe("Done.");
  });

  const folderWith = (files: Record<string, string>, isGit: boolean): string => {
    const folder = mkdtempSync(path.join(tmpdir(), "omega-state-"));
    dirs.push(folder);
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(folder, name)), { recursive: true });
      writeFileSync(path.join(folder, name), text);
    }
    if (isGit) execFileSync("git", ["-C", folder, "init", "-q"]);
    return folder;
  };

  it.each([true, false])("the state of a project is that of its own files (git: %s)", async (isGit) => {
    const folder = folderWith({ ".gitignore": "ignored.txt\n", "a.js": "1", "src/b.js": "1" }, isGit);
    const look = projectState(folder);
    const before = await look();
    expect(before).toMatch(/^[0-9a-f]{64}$/u);
    writeFileSync(path.join(folder, "npm-debug.log"), "x");
    mkdirSync(path.join(folder, ".omega"));
    writeFileSync(path.join(folder, ".omega", "chat-memory.json"), "{}");
    if (isGit) writeFileSync(path.join(folder, "ignored.txt"), "x");
    expect(await look()).toBe(before);
    writeFileSync(path.join(folder, "src", "b.js"), "22");
    expect(await look()).not.toBe(before);
  });

  it("sees a project in a folder that git ignores, and a repository inside the repository", async () => {
    const outer = folderWith({ ".gitignore": "tmp/\n", "a.js": "1", "tmp/shop/b.js": "1", "inner/lib/c.js": "1" }, true);
    execFileSync("git", ["-C", path.join(outer, "inner"), "init", "-q"]);
    for (const [root, file] of [["tmp/shop", "tmp/shop/b.js"], [".", "inner/lib/c.js"]] as const) {
      const look = projectState(path.join(outer, root));
      const before = await look();
      writeFileSync(path.join(outer, file), "22");
      expect(await look()).not.toBe(before);
    }
  });

  it("sees a folder called coverage when git keeps it, and not when a test run left it", async () => {
    const folder = folderWith({ "src/coverage/index.js": "1" }, true);
    const look = projectState(folder);
    execFileSync("git", ["-C", folder, "add", "-A"]);
    const before = await look();
    mkdirSync(path.join(folder, "coverage"));
    writeFileSync(path.join(folder, "coverage", "index.html"), "x");
    expect(await look()).toBe(before);
    writeFileSync(path.join(folder, "src", "coverage", "index.js"), "22");
    expect(await look()).not.toBe(before);
  });

  it("does not look again at a project that is too large", async () => {
    const folder = folderWith({ "a.js": "1", "b.js": "1", "c.js": "1" }, false);
    const look = projectState(folder, 2);
    expect(await look()).toBeUndefined();
    rmSync(path.join(folder, "a.js"));
    rmSync(path.join(folder, "b.js"));
    expect(await look()).toBeUndefined();
    expect(await projectState(folder, 2)()).toBeDefined();
  });

  const NODE_TESTS = {
    "package.json": JSON.stringify({ name: "app", scripts: { test: "node --test" } }),
    "answer.test.js": "const { test } = require('node:test');\ntest('works', () => {});\n"
  };

  it("a test run behind a pipe after the change ends the turn at its answer with no reminder", async () => {
    const script = [write(), call("shell", { command: "npm test 2>&1 | tail -n 20" }, "check-1"), { content: "Fixed it; the tests pass." }];
    const run = await runChat(script, ["fix it"], { files: NODE_TESTS });
    expect(run.code).toBe(0);
    expect(run.provider.agentRequests).toHaveLength(3);
    expect(run.provider.reminders()).toHaveLength(0);
    expect(run.record?.verifyGate).toMatchObject({ nudges: 0, overridden: 0, qualifyingChecks: 1 });
  });

  it.each([
    ["failed behind a pipe that exits 0", "npm test 2>&1 | tail -n 20", "test('fails', () => { throw new Error('x'); });"],
    ["passed before a change in the same line", "npm test 2>&1 | tail -n 20 && echo 'ANSWER = 1' > answer.py", "test('works', () => {});"]
  ])("a test run that %s gets the reminder", async (_title, command, body) => {
    const files = { ...NODE_TESTS, "answer.test.js": `const { test } = require('node:test');\n${body}\n` };
    const run = await runChat([write(), call("shell", { command }, "check-1"), done, done], ["fix it"], { files });
    expect(run.code).toBe(0);
    expect(run.provider.reminders()).toHaveLength(1);
    expect(run.record?.verifyGate).toMatchObject({ nudges: 1, qualifyingChecks: 0 });
  });

  it("a change after the passing typecheck still gets the reminder", async () => {
    const files = { "package.json": JSON.stringify({ name: "app", scripts: { typecheck: "node -e \"process.exit(0)\"" } }) };
    const script = [write(), call("shell", { command: "npm run typecheck" }, "check-1"), write("write-2"), done, done];
    const run = await runChat(script, ["fix it"], { files });
    expect(run.code).toBe(0);
    expect(run.provider.reminders()).toHaveLength(1);
  });

  it("a read-only one-shot in a workdir with tests gets no reminder: the read and the answer are its only requests", async () => {
    const run = await runChat([call("file_read", { path: "test_x.py" }, "read-1"), { content: "The test checks that ANSWER is 42." }], ["what does the test check?"]);
    expect(run.code).toBe(0);
    expect(run.provider.agentRequests).toHaveLength(2);
    expect(run.provider.agentRequests.flatMap((request) => request.messages).some((message) => message.content === REMINDER)).toBe(false);
    expect(run.record?.verifyGate).toMatchObject({ verifyGateEvaluations: 1, nudges: 0, overridden: 0 });
  });

  it("--verify-gate off ends the changed-file run at its first answer, with no reminder and no gate counters", async () => {
    const run = await runChat([write(), done], ["--verify-gate", "off", "fix it"]);
    expect(run.code).toBe(0);
    expect(run.provider.agentRequests).toHaveLength(2);
    expect(run.provider.reminders()).toHaveLength(0);
    expect(run.record?.content).toBe("Done.");
    expect(run.record !== undefined && "verifyGate" in run.record).toBe(false);
  });

  it("the chat config's verifyGate off turns the gate off, and --verify-gate on overrides it", async () => {
    const off = await runChat([write(), done], ["fix it"], { homeConfig: { verifyGate: "off" } });
    expect(off.code).toBe(0);
    expect(off.provider.agentRequests).toHaveLength(2);
    expect(off.record !== undefined && "verifyGate" in off.record).toBe(false);
    const dones = Array.from({ length: CHAT_HEADLESS_VERIFY_GATE_MAX_NUDGES + 1 }, () => done);
    const on = await runChat([write(), ...dones], ["--verify-gate", "on", "fix it"], { homeConfig: { verifyGate: "off" } });
    expect(on.provider.reminders()).toHaveLength(CHAT_HEADLESS_VERIFY_GATE_MAX_NUDGES);
    expect(on.record?.verifyGate).toMatchObject({ nudges: CHAT_HEADLESS_VERIFY_GATE_MAX_NUDGES, overridden: 1 });
  });

  it("a --verify-gate value other than on or off is refused before any model request", async () => {
    const run = await runChat([done], ["--verify-gate", "maybe", "fix it"]);
    expect(run.code).toBe(2);
    expect(run.provider.agentRequests).toHaveLength(0);
  });

  it("an interactive line-mode turn is not gated", async () => {
    const run = await runChat([write(), done], [], { stdin: ["fix it", "/exit"] });
    expect(run.code).toBe(0);
    expect(run.provider.agentRequests).toHaveLength(2);
    expect(run.provider.verifierRequests).toHaveLength(0);
    expect(run.provider.reminders()).toHaveLength(0);
    expect(run.record !== undefined && "verifyGate" in run.record).toBe(false);
  });

  it("--verify-gate off guarantees zero omega-contract-verifier requests even if OMEGA_CONTRACT_VERIFIER=on", async () => {
    const run = await runChat([write(), done], ["--verify-gate", "off", "fix it"], { extraEnv: { OMEGA_CONTRACT_VERIFIER: "on" } });
    expect(run.code).toBe(0);
    expect(run.provider.agentRequests).toHaveLength(2);
    expect(run.provider.verifierRequests).toHaveLength(0);
    const flagged = await runChat([write(), done], ["--verify-gate", "off", "--contract-verifier", "on", "fix it"]);
    expect(flagged.code).toBe(0);
    expect(flagged.provider.verifierRequests).toHaveLength(0);
    const bad = await runChat([done], ["--contract-verifier", "maybe", "fix it"]);
    expect(bad.code).toBe(2);
    expect(bad.provider.agentRequests).toHaveLength(0);
    expect(bad.provider.verifierRequests).toHaveLength(0);
  });

  it("default without --contract-verifier sends zero omega-contract-verifier requests even when code edits run substantive verification", async () => {
    const run = await runChat([write(), call("terminal_exec", { command: "node -e \"console.log(42)\"" }, "check-default"), done], ["fix it"], { tests: false });
    expect(run.code).toBe(0);
    expect(run.provider.agentRequests).toHaveLength(3);
    expect(run.provider.verifierRequests).toHaveLength(0);
  });

  it("when --contract-verifier on is opted in, verify_shell routes through the same approveTool gate as terminal_exec", async () => {
    const verifierToolOutputs: string[] = [];
    const { workspace, env } = workspaceWith({ tests: false });
    const keepFile = path.join(workspace, "keep.txt");
    writeFileSync(keepFile, "secret\n", "utf8");
    chmodSync(keepFile, 0o644);
    const confirmCommands: string[] = [];
    const provider = new ScriptedChatProvider(
      [
        call("terminal_exec", { command: "chmod -R 777 ." }, "solver-chmod"),
        write(),
        call("terminal_exec", { command: "node -e \"console.log(42)\"" }, "check-1"),
        done
      ],
      (request, idx) => {
        if (idx === 0) {
          return { content: "", toolCalls: [{ id: "cv-chmod", name: "verify_shell", arguments: { command: "chmod -R 777 ." } }] };
        }
        const toolMsg = [...request.messages].reverse().find((m) => m.role === "tool");
        if (typeof toolMsg?.content === "string") verifierToolOutputs.push(toolMsg.content);
        return { content: "CONTRACT_VERDICT: PASS\nVERIFIED: verified without forbidden chmod" };
      }
    );
    const code = await chatCommand(["--json", "--model", provider.id, "--session", "headless-gate", "--contract-verifier", "on", "fix it"], {
      stdout: { write: () => true },
      isTty: false,
      env,
      provider,
      workspace,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      sleep: async () => {},
      confirm: async (req) => { confirmCommands.push(req.command); return !req.command.includes("chmod"); }
    });
    expect(code).toBe(0);
    expect(provider.verifierRequests).toHaveLength(2);
    expect(confirmCommands.filter((c) => c.includes("chmod"))).toHaveLength(2);
    expect(statSync(keepFile).mode & 0o777).toBe(0o644);
    expect(verifierToolOutputs[0]).toContain('"denied":true');
  });
});

describe("headless omega chat in a folder that is not trusted", () => {
  const REFUSED = "verification is refused until this workspace is trusted";
  /** A project whose tests leave a file behind, so a test sees whether anything ran them. */
  const files = { "package.json": JSON.stringify({ name: "app", scripts: { test: "node -e \"require('fs').writeFileSync('ran.txt', '1')\"" } }) };
  const hi: ModelResponse = { content: "Hi." };

  it.each([[["-p", "say hi"]], [["say hi"]]])("answers a message that asks for no check: %j", async (args) => {
    const run = await runChat([hi], args, { trusted: false, files });
    expect(run.code).toBe(0);
    expect(run.record?.content).toBe("Hi.");
    expect(run.provider.agentRequests).toHaveLength(1);
    expect(run.text + run.errorText).not.toContain(REFUSED);
    expect(run.errorText).not.toContain(VERIFICATION_WITHHELD);
  });

  it("a saved setting for checks refuses no message either", async () => {
    const run = await runChat([hi], ["say hi"], { trusted: false, files, homeConfig: { chat: { verifyGate: "on", verifyMode: "deep" } } });
    expect(run.code).toBe(0);
    expect(run.record?.content).toBe("Hi.");
  });

  it("asks for no tests after a change, in full access neither, and says so", async () => {
    const run = await runChat([write(), done], ["--full-access", "fix it"], { trusted: false, files });
    expect(run.code).toBe(0);
    expect(existsSync(path.join(run.workspace, "answer.py"))).toBe(true);
    expect(run.provider.agentRequests).toHaveLength(2);
    expect(run.provider.reminders()).toHaveLength(0);
    expect(run.record).not.toHaveProperty("verifyGate");
    expect(run.errorText).toContain(VERIFICATION_WITHHELD);
    expect(existsSync(path.join(run.workspace, "ran.txt"))).toBe(false);
  });

  it("in a trusted folder in full access Omega runs the tests itself, so nothing is sent back", async () => {
    const run = await runChat([write(), done], ["--full-access", "fix it"], { files });
    expect(run.code).toBe(0);
    expect(existsSync(path.join(run.workspace, "ran.txt"))).toBe(true);
    expect(run.provider.agentRequests).toHaveLength(2);
    expect(run.provider.reminders()).toHaveLength(0);
    expect(run.errorText).not.toContain(VERIFICATION_WITHHELD);
  });

  it("control: the same change in a trusted folder is sent back for its tests when Omega runs none itself", async () => {
    const run = await runChat([write(), done, call("shell", { command: "npm test" }), done, done], ["--full-access", "--verify-tree", "off", "fix it"], { files });
    expect(run.provider.reminders()).toHaveLength(1);
    expect(run.errorText).not.toContain(VERIFICATION_WITHHELD);
    expect(existsSync(path.join(run.workspace, "ran.txt"))).toBe(true);
  });

  it("asks before the project's tests that the model starts by itself, and a no holds", async () => {
    const run = await runChat([call("shell", { command: "npm test" }), done], ["run the tests"], { trusted: false, files, confirmResult: false });
    expect(run.confirmCalls).toBe(1);
    expect(existsSync(path.join(run.workspace, "ran.txt"))).toBe(false);
  });

  it.each<[readonly string[], Record<string, string>]>([
    [["--verify-gate", "on"], {}],
    [["--contract-verifier", "on"], {}],
    [["--verify-tree", "deep"], {}],
    [[], { OMEGA_CONTRACT_VERIFIER: "on" }],
    [[], { OMEGA_DEEP_VERIFY: "1" }],
  ])("refuses a check that is asked for, before the model is asked and in full access too: %j %j", async (args, extraEnv) => {
    const run = await runChat([write(), done], [...args, "--full-access", "fix it"], { trusted: false, files, extraEnv });
    expect(run.code).toBe(1);
    expect(run.record?.error).toContain(REFUSED);
    expect(run.provider.agentRequests).toHaveLength(0);
    expect(run.provider.verifierRequests).toHaveLength(0);
    expect(existsSync(path.join(run.workspace, "ran.txt"))).toBe(false);
  });
});
