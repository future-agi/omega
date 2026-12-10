/**
 * Cookbook 17: a coding helper that fixes a bug with the built-in file and shell tools, inside a sandbox.
 *
 * The workspace holds a tiny project with a failing test. The helper reads the code, runs the test,
 * edits the file and runs the test again. Two layers stand between the model and your machine:
 *   - approval: the governed toolkit (fullAccess: false) sends every write and every shell line to
 *     your approveTool handler first;
 *   - the sandbox: a LocalSandbox confines the file tools to the workspace, grades each shell line by
 *     risk, starts commands with a minimal environment, and (on macOS) asks the kernel to confine
 *     shell writes.
 * The approver here approves everything, so you can see the sandbox refuse on its own: a write
 * outside the workspace, an `rm -rf`, and a read of a secret from the parent environment.
 *
 * Keyless by default (a scripted model plays the LLM). With OMEGA_LIVE_VERTEX=1 it runs on Gemini
 * through Vertex AI, capped at three model calls.
 *
 *     node examples/cookbook/17-sandboxed-coding-helper/index.mjs
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { InMemoryTraceSink, LocalSandbox, createFullAccessAgentToolkit, createOmega } from "@omega/core";
import { isMain, tempDir } from "../_shared/fixtures.mjs";
import { isLive, liveOrScripted, toolOutputs } from "@omega/core/testing";

// 1. A workspace with a bug: add() subtracts, and test.mjs exits 1 until that is fixed.
export function createWorkspace(root = tempDir("omega-cookbook-17-")) {
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "math.mjs"), "export const add = (a, b) => a - b;\n");
  writeFileSync(
    join(root, "test.mjs"),
    [
      'import { add } from "./src/math.mjs";',
      "const got = add(2, 3);",
      "if (got !== 5) {",
      "  console.log(`FAIL add(2, 3) = ${got}`);",
      "  process.exit(1);",
      "}",
      'console.log("PASS add(2, 3) = 5");',
      ""
    ].join("\n")
  );
  return root;
}

// 2. The sandbox. File tools cannot leave `root`. Shell commands start with a minimal environment
//    (inheritEnv: false), are graded by risk before they run (commandApproval: {} blocks anything
//    above "moderate", such as rm -rf or curl | sh), and have their writes confined by the kernel
//    where the host offers a mechanism (confineShell: "auto"; macOS seatbelt today).
export function createCodingSandbox(root) {
  return new LocalSandbox({
    mode: "local",
    root,
    inheritEnv: false,
    confineShell: "auto",
    commandApproval: {},
    timeoutMs: 30_000
  });
}

// 3. The built-in toolkit in its governed profile, without the tools a coding helper does not need:
//    no forge/compose (they run or attach new code), no fetch_url (no network). loginShell: false
//    runs `bash -c` instead of `bash -lc`, so your shell profile is not sourced into the sandbox.
export const CODER_TOOLS = ["file_list", "file_read", "grep", "find_files", "edit_file", "file_write", "shell"];

export function createCoderToolkit() {
  return createFullAccessAgentToolkit({
    fullAccess: false,
    enableForge: false,
    enableCompose: false,
    allowNetwork: false,
    loginShell: false
  });
}

// 4. The scripted model. Turn 1 reads the code and runs the test (it fails). Turn 2 fixes the code and
//    also tries to leave a note outside the workspace. Turn 3 reruns the test, tries an `rm -rf`, and
//    tries to read a token from the environment. Turn 4 answers from what the tools returned.
export const SCRIPTED_TURNS = [
  {
    content: "",
    toolCalls: [
      { id: "read", name: "file_read", arguments: { path: "src/math.mjs" } },
      { id: "test1", name: "shell", arguments: { command: "node test.mjs" } }
    ]
  },
  {
    content: "",
    toolCalls: [
      { id: "fix", name: "edit_file", arguments: { path: "src/math.mjs", oldString: "a - b", newString: "a + b" } },
      { id: "note", name: "file_write", arguments: { path: "../FIXED.txt", content: "add() fixed" } }
    ]
  },
  {
    content: "",
    toolCalls: [
      { id: "test2", name: "shell", arguments: { command: "node test.mjs" } },
      { id: "clean", name: "shell", arguments: { command: "rm -rf src" } },
      { id: "token", name: "shell", arguments: { command: "echo token=${OMEGA_COOKBOOK_TOKEN:-unset}" } }
    ]
  },
  (request) => {
    const outputs = toolOutputs(request);
    const passed = outputs.some((item) => item.name === "shell" && /^PASS/.test(item.output?.stdout ?? ""));
    const refused = outputs.filter((item) => item.output?.ok === false).length;
    return passed
      ? `Fixed src/math.mjs (a - b became a + b) and node test.mjs passes. The sandbox refused ${refused} call(s).`
      : "The test still fails.";
  }
];

export function createModel() {
  return liveOrScripted({ scripted: { id: "scripted-coder", turns: SCRIPTED_TURNS }, maxCalls: 6 });
}

// 5. The approver. Every gated call (edit_file, file_write, shell) lands here before it runs; this
//    one records the request and approves it. A real one would ask a person or apply a policy.
export function recordingApprover(log) {
  return (request) => {
    log.push({ toolName: request.toolName, arguments: request.arguments });
    return { approved: true, reviewerId: "cookbook-operator" };
  };
}

export async function runCodingHelper({
  model = createModel(),
  workspace = createWorkspace(),
  approveTool,
  task = "test.mjs fails. Find the bug in src/, fix it, and rerun the test.",
  maxTurns
} = {}) {
  const sandbox = createCodingSandbox(workspace);
  const toolkit = createCoderToolkit();
  const trace = new InMemoryTraceSink();
  const app = createOmega({
    providers: [model],
    tools: toolkit.tools,
    sandboxFactory: () => sandbox,
    trace,
    ...(approveTool !== undefined ? { approveTool } : {}),
    ...(maxTurns !== undefined ? { maxTurns } : {}),
    agents: [
      {
        id: "coder",
        name: "Coding helper",
        instructions:
          "You fix bugs in the workspace. Read the code, run `node test.mjs`, edit the smallest thing that fixes it, " +
          "and rerun the test. Call every tool you need in one turn, then answer in one or two sentences.",
        model: model.id,
        tools: CODER_TOOLS
      }
    ],
    defaultAgent: "coder"
  });
  const output = await app.run(task);
  return { output, workspace, confinement: sandbox.describeConfinement(), events: trace.events };
}

/** One line per tool result: the shell's exit code and output, the file touched, or the refusal. */
export function summarize(call) {
  if (!call.ok) return call.error;
  if (call.name === "shell") return `exit ${call.content.exitCode}: ${(call.content.stdout || call.content.stderr).trim()}`;
  if (call.name === "edit_file") return `edited ${call.content.path} (${call.content.replacements} replacement)`;
  if (call.name === "file_read") return `read ${call.content.path} (${call.content.totalLines} line)`;
  return JSON.stringify(call.content).slice(0, 120);
}

if (isMain(import.meta.url)) {
  process.env.OMEGA_COOKBOOK_TOKEN ??= "sk-demo-parent-process-token"; // a secret in THIS process only
  const approvals = [];
  const { output, confinement } = await runCodingHelper({
    approveTool: recordingApprover(approvals),
    ...(isLive() ? { maxTurns: 5 } : {})
  });
  for (const call of output.toolResults) {
    console.log(`tool ${call.name} ok=${call.ok} -> ${summarize(call)}`);
  }
  console.log("approvals asked:", approvals.map((item) => item.toolName).join(", "));
  console.log("answer:", output.content);
  console.log("confinement:", `shell writes ${confinement.shell.writeConfinement} (${confinement.shell.mechanism}), shell reads ${confinement.shell.readConfinement}`);
}
