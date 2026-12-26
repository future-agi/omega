import { mkdtemp, readdir, rm } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocalSandbox, MACOS_SEATBELT_EXECUTABLE, resolveSandboxShellConfinement, sandboxShellConfinementUnavailableError } from "@omega/core";
import { codeWorkerCommand } from "./code-worker-command.js";
import {
  DEFAULT_CODE_WORKER_COMMAND_APPROVAL_POLICY,
  codeWorkerChatSandboxPolicy,
  codeWorkerChatToolRegistry,
  codeWorkerTerminalToolOptions,
  resolveCodeWorkerChatRuntimeLimits
} from "./code-worker-chat-runtime.js";
import { codeWorkerAgentFromArgs } from "./code-worker-chat-setup.js";
import { CODE_WORKER_SPEND_FLAG_NAMES } from "./code-worker-spend-argv.js";
import { CODE_WORKER_COMMANDS } from "./family-command-lines.js";

/**
 * The `omega code-worker` reference page (docs/public-docs/reference/cli/code-worker.md) is written
 * from the code, and this test keeps it that way. It derives the flag set from the parser sources
 * themselves, so a flag added to the command and left off the page fails here. It also binds the
 * page's stated defaults to the values the code exports, checks the synopsis against the one command
 * inventory `--help` renders, ties the "What is proven" section to what the live test asserts and to
 * the fields of the Terminal-Bench stage-1 receipt (and to the bridge that ran it), binds the page's
 * sentences on the tool set, the receipt, `--max-tokens`, the REPL's input, shell confinement and the
 * flag readers to the code they describe, and runs the page's two offline examples exactly as written
 * (no model, no network).
 */

const HERE = path.dirname(fileURLToPath(import.meta.url)); // …/packages/cli/src
const REPO_ROOT = path.resolve(HERE, "..", "..", "..");
const PAGE_PATH = path.join(REPO_ROOT, "docs/public-docs/reference/cli/code-worker.md");
const LIVE_TEST = "packages/cli/src/code-worker-real-agent.live.test.ts";
const TB_RECEIPT = "experiments/terminal-bench-2/evidence/2026-07-19-private-alpha-stage1.json";
const TB_ADAPTER = "examples/terminal-bench/omega_tb_agent.py";
const TB_BRIDGE = "examples/omega-tb-bridge.mjs";
/** sha256 of zero bytes: the digest an empty `git diff` would have. */
const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

/** The fields of the Terminal-Bench stage-1 receipt the page's statements rest on. */
interface TerminalBenchReceipt {
  recordedAt: string;
  source: { baseCommit: string; sourcePatchSha256: string; sourcePatchSha256Construction: { command: string } };
  runtime: { authentication: string; agentProfile: string; standardBridge: boolean; tokenTurnCostCapsPresent: boolean };
  officialCampaign: {
    campaignId: string;
    taskIds: string[];
    grade: { officialReward: number };
    summary: { plannedTrials: number; resolvedOfficialGraderTrials: number };
  };
}

/** Every key at any depth of a parsed JSON value. */
function objectKeys(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(objectKeys);
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, child]) => [key, ...objectKeys(child)]);
}

const page = readFileSync(PAGE_PATH, "utf8");
const source = (relative: string): string => readFileSync(path.join(HERE, relative), "utf8");
const repoFile = (relative: string): string => readFileSync(path.join(REPO_ROOT, relative), "utf8");

/** Arguments `git` receives from patch capture: the code passes them to git, the user never types them. */
const GIT_ARGUMENTS = new Set([
  "--is-inside-work-tree", "--numstat", "--no-index", "--null", "--name-only", "--get-regexp", "--no-ext-diff", "--no-textconv"
]);

/** Every `"--flag"` literal in the non-test `code-worker-*.ts` sources: the flags this command reads. */
async function codeWorkerFlagLiterals(): Promise<string[]> {
  const files = (await readdir(HERE)).filter((name) => /^code-worker-.*\.ts$/.test(name) && !name.endsWith(".test.ts"));
  const flags = new Set<string>();
  for (const file of files) {
    for (const match of source(file).matchAll(/"(--[a-z0-9][a-z0-9-]*)"/g)) {
      const flag = match[1]!;
      // `--spend-` alone is the family prefix the spend parser matches on, not a flag.
      if (!GIT_ARGUMENTS.has(flag) && !flag.endsWith("-")) flags.add(flag);
    }
  }
  return [...flags].sort();
}

/** The runtime features `--minimal` turns off; each also has its own `--no-<feature>` switch. */
function runtimeFeatureSwitches(): string[] {
  return [...source("code-worker-chat-runtime.ts").matchAll(/organOn\("([a-z-]+)"\)/g)]
    .map((match) => `--no-${match[1]!}`)
    .filter((flag, index, all) => all.indexOf(flag) === index)
    .sort();
}

/** Flags chat reads through shared modules outside the `code-worker-*` files. */
function sharedModuleFlags(): string[] {
  const forgeSandbox = source("chat/forge-sandbox.ts");
  const forgeGoverned = source("chat/forge-governed-wiring.ts");
  return [
    ...forgeSandbox.matchAll(/CHAT_FORGE_IN_PROCESS_FLAG = "(--[a-z-]+)"/g),
    ...forgeGoverned.matchAll(/args\.includes\("(--[a-z-]+)"\)/g)
  ].map((match) => match[1]!);
}

/** True when `flag` appears on the page as a whole token (`--max-turns` does not count for `--max-turns-x`). */
function pageNames(flag: string): boolean {
  const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\w-])${escaped}(?![\\w-])`).test(page);
}

/** The body of the fenced block that follows the n-th `<!-- verified-by: ... -->` marker naming `testPath`. */
function fenceAfterMarker(testPath: string, occurrence: number): string {
  const marker = `<!-- verified-by: ${testPath} -->`;
  let from = 0;
  for (let index = 0; index <= occurrence; index += 1) {
    const at = page.indexOf(marker, from);
    if (at === -1) throw new Error(`marker ${index + 1} for ${testPath} not found`);
    from = at + marker.length;
  }
  const fence = /\n```[a-z]*\n([\s\S]*?)\n```/.exec(page.slice(from));
  if (fence === null) throw new Error(`no fence after the marker for ${testPath}`);
  return fence[1]!;
}

/** Split one shell command line into argv: spaces separate, double quotes group. */
function shellWords(line: string): string[] {
  return [...line.matchAll(/"([^"]*)"|(\S+)/g)].map((match) => match[1] ?? match[2]!);
}

/** The argv after `omega code-worker` in a page example, with the example's `./scratch` mapped to `dir`. */
function exampleArgv(command: string, dir: string): string[] {
  const words = shellWords(command.trim());
  expect(words.slice(0, 2)).toEqual(["omega", "code-worker"]);
  return words.slice(2).map((word) => (word === "./scratch" ? dir : word));
}

/**
 * Runs `read` with this process's OMEGA_SHELL_CONFINEMENT set to `value` (removed for `undefined`), then puts back what
 * the developer's shell had: the code worker's sandbox policy reads the process environment, not the command's `env`.
 */
function withShellConfinementEnv<T>(value: string | undefined, read: () => T): T {
  const prior = process.env.OMEGA_SHELL_CONFINEMENT;
  if (value === undefined) delete process.env.OMEGA_SHELL_CONFINEMENT;
  else process.env.OMEGA_SHELL_CONFINEMENT = value;
  try {
    return read();
  } finally {
    if (prior === undefined) delete process.env.OMEGA_SHELL_CONFINEMENT;
    else process.env.OMEGA_SHELL_CONFINEMENT = prior;
  }
}

describe("the omega code-worker reference page", () => {
  it("is a written page, not a stub", () => {
    expect(page.split("\n")[1]).toBe("<!-- page: type=reference status=ready -->");
  });

  it("names every flag the command reads", async () => {
    const flags = [...new Set([...(await codeWorkerFlagLiterals()), ...runtimeFeatureSwitches(), ...sharedModuleFlags()])];
    // A guard against an extractor that silently finds nothing: the command reads hundreds of flags.
    expect(flags.length).toBeGreaterThan(350);
    expect(runtimeFeatureSwitches()).toHaveLength(10);
    expect(sharedModuleFlags()).toEqual(["--forge-tools-in-process", "--no-forge-governed", "--forge-governed"]);
    expect(flags.filter((flag) => !pageNames(flag))).toEqual([]);
  });

  it("lists every subcommand and alias the dispatcher accepts", () => {
    const dispatch = /export async function codeWorkerCommand\([\s\S]*?\n}\n/.exec(source("code-worker-command.ts"))![0];
    const names = [...dispatch.matchAll(/command === "([a-z-]+)"/g)].map((match) => match[1]!);
    expect(names.length).toBeGreaterThan(30);
    expect(names.filter((name) => !page.includes(`\`${name}\``))).toEqual([]);
  });

  it("prints the synopsis the CLI's own help renders", () => {
    expect(fenceAfterMarker("packages/cli/src/code-worker-reference-docs.test.ts", 0).split("\n"))
      .toEqual(CODE_WORKER_COMMANDS.lines.map((line) => line.usage));
  });

  it("states the defaults the code uses", () => {
    expect(resolveCodeWorkerChatRuntimeLimits({ args: [], env: {} }).maxTurns).toBe(1_000);
    expect(page).toContain("| `--max-turns <n>` | `1000` |");
    expect(codeWorkerTerminalToolOptions([], {}).defaultTimeoutMs).toBe(60_000);
    expect(page).toContain("| `--tool-timeout-ms <n>` | `60000` |");
    expect(DEFAULT_CODE_WORKER_COMMAND_APPROVAL_POLICY.autoApproveMaxRisk).toBe("moderate");
    for (const pattern of DEFAULT_CODE_WORKER_COMMAND_APPROVAL_POLICY.requireApprovalFor) {
      expect(page).toContain(`\`${pattern}\``);
    }
    for (const flag of CODE_WORKER_SPEND_FLAG_NAMES) {
      expect(page).toMatch(new RegExp(`\\| \`${flag}( <[a-z]+>)?\` \\|`));
    }
  });

  it("claims only what the live test asserts", () => {
    const live = readFileSync(path.join(REPO_ROOT, LIVE_TEST), "utf8");
    expect(page).toContain(`\`${LIVE_TEST}\``);
    // The page's description of the task and its limits must stay what the test runs and checks.
    expect(live).toContain('"--max-turns", "6"');
    expect(live).toContain('"--no-adversarial-verify"');
    expect(live).toContain("rename the function formatPrice to formatAmount everywhere (all three places)");
    expect(live).toContain("formatAmount: 3, printed: \"$3\"");
    expect(live).toContain("default: return undefined; // Bedrock: omega code-worker has no Converse route.");
    expect(page).toContain("The worker has at most 6 turns");
    expect(page).toContain("adversarial verifier off");
    expect(page).toContain("Bedrock has no route");
    expect(page).toContain("No recorded live run of this command covers a multi-file change");
    // The live example on the page is the worker command the live test spawns, with OpenAI's route.
    const liveExample = fenceAfterMarker(LIVE_TEST, 0);
    for (const word of ["chat", "--stdin", "--no-adversarial-verify", "--max-turns", "6", "--max-tokens", "2048", "--base-url", "https://api.openai.com/v1", "--api-key-env", "OPENAI_API_KEY"]) {
      expect(shellWords(liveExample)).toContain(word);
    }
    expect(live).toContain('case "openai": return compat("https://api.openai.com/v1", "OPENAI_API_KEY");');
  });

  it("calls the multi-file CI tests' model replies scripted, not recorded, on the page and in known issues", () => {
    // The CI scenarios replay hand-written tool calls; nothing was captured from a model run.
    const knownIssues = readFileSync(path.join(REPO_ROOT, "docs/public-docs/help/known-issues.md"), "utf8");
    const scenarioSource = readFileSync(path.join(HERE, "code-worker-multifile-scenarios.ts"), "utf8");
    for (const text of [page, knownIssues]) {
      expect(text).toContain("scripted model replies");
      expect(text).not.toMatch(/recorded model replies|recorded-reply/);
    }
    expect(scenarioSource).not.toMatch(/recorded-fixture|recorded, not generated|whose model is not recorded/);
  });

  it("claims only what the Terminal-Bench receipt records, for a bridge that runs chat", () => {
    const receipt = JSON.parse(readFileSync(path.join(REPO_ROOT, TB_RECEIPT), "utf8")) as TerminalBenchReceipt;
    expect(page).toContain(`\`${TB_RECEIPT}\``);
    // Each statement on the page, next to the receipt field it rests on.
    expect(receipt.officialCampaign.taskIds).toEqual(["headless-terminal"]);
    expect(receipt.officialCampaign.grade.officialReward).toBe(1);
    expect(receipt.officialCampaign.summary.plannedTrials).toBe(1);
    expect(receipt.officialCampaign.summary.resolvedOfficialGraderTrials).toBe(1);
    expect(page).toContain("the official Harbor grader gave the one planned trial of the `headless-terminal` task a reward of 1.0");
    expect(receipt.officialCampaign.campaignId.endsWith("-20260719")).toBe(true);
    expect(receipt.recordedAt.startsWith("2026-07-20T07:00")).toBe(true);
    expect(page).toContain("dated 2026-07-19 in its campaign id and recorded at 2026-07-20 07:00 UTC");
    expect(receipt.runtime.authentication).toMatch(/^OpenAI OAuth;/);
    expect(receipt.runtime.agentProfile).toBe("alpha-parity-v1");
    expect(receipt.runtime.tokenTurnCostCapsPresent).toBe(false);
    expect(receipt.runtime.standardBridge).toBe(true);
    expect(page).toContain("The model ran through OpenAI OAuth, the agent profile was `alpha-parity-v1`, and no token, turn or cost cap was set.");
    // The digest covers uncommitted changes under packages/, and it is not the digest of an empty diff.
    expect(receipt.source.baseCommit.startsWith("344c896c4")).toBe(true);
    expect(receipt.source.sourcePatchSha256Construction.command).toBe("git diff --binary -- packages | shasum -a 256");
    expect(receipt.source.sourcePatchSha256).not.toBe(EMPTY_SHA256);
    expect(page).toContain("The run's source was commit `344c896c4` plus uncommitted changes under `packages/`, whose digest the receipt records.");
    // No field counts turns or changed files, so the page says neither is recorded.
    expect([...new Set(objectKeys(receipt).filter((key) => /turn|file/i.test(key)))].sort()).toEqual(["agentProfile", "tokenTurnCostCapsPresent"]);
    expect(page).toContain("The receipt does not record how many files or turns the task took.");
    expect(page).toContain("One task is not a benchmark score, and the repository holds no benchmark score record for this command.");

    // The standard bridge is the one the Harbor adapter spawns, and it calls this command's chat subcommand.
    const adapter = readFileSync(path.join(REPO_ROOT, TB_ADAPTER), "utf8");
    expect(adapter).toContain('_STANDARD_BRIDGE = _OMEGA_REPO / "examples" / "omega-tb-bridge.mjs"');
    expect(adapter).toContain('official_run = runner == "harbor"');
    expect(adapter).toContain("alpha_parity = _alpha_parity_enabled(bridge_env_overrides, default=official_run)");
    const bridge = readFileSync(path.join(REPO_ROOT, TB_BRIDGE), "utf8");
    expect(bridge).toContain('import { codeWorkerCommand } from "@omega/cli/code-worker-command";');
    expect(bridge).toContain("workerPromise = codeWorkerCommand(codeWorkerArgs(");
    const workerArgs = /\nfunction codeWorkerArgs\([\s\S]*?\n}\n/.exec(bridge)![0];
    expect(workerArgs).toMatch(/\n {2}return \[\n {4}"chat",\n/);
    expect(workerArgs).toContain('...(alphaParityEnabled ? ["--alpha-parity"] : [])');
    expect(workerArgs).toContain('...(officialRun ? ["--executed-verify"] : [])');
    expect(page).toContain(`The run went through the standard bridge, \`${TB_BRIDGE}\`, which calls this command's \`chat\` subcommand in-process.`);
    expect(page).toContain("the bridge passes `--alpha-parity` and `--executed-verify`");
  });

  it("states the tool set, the receipt, the routes, the REPL's input, confinement and the flag readers as the code has them", () => {
    // Tools: four terminal tools on the agent, the supervisor tool only with a mailbox, the forge controls
    // from the runtime when the forge engine is on, and the whole registry (view_image too) under --alpha-parity.
    expect(codeWorkerAgentFromArgs([], "p", undefined).tools).toEqual(["terminal.exec", "terminal.read_file", "terminal.write_file", "terminal.list_files"]);
    expect(codeWorkerAgentFromArgs(["--mailbox-store", "m.json"], "p", undefined).tools).toContain("code_worker.ask_supervisor");
    const registry = codeWorkerChatToolRegistry({ args: [], env: {} } as unknown as Parameters<typeof codeWorkerChatToolRegistry>[0]).list().map((tool) => tool.name);
    expect(registry).toEqual(expect.arrayContaining(["terminal.exec", "terminal.read_file", "terminal.view_image", "terminal.write_file", "terminal.list_files"]));
    const runtime = repoFile("packages/core/src/runtime.ts");
    expect(runtime).toContain("const forge = createForgeTool({ forge: guardForgeNames(this.toolForgeEngine, this.tools) });");
    expect(runtime).not.toContain("createForgeTool({ forge: this.toolForgeEngine })");
    // Bind the actual registration to its guard, not merely an unused import or helper.
    expect(runtime).toMatch(/if \(this\.toolForgeEngine !== undefined\) \{\s*if \(this\.tools\.get\(FORGE_TOOL_NAME\) === undefined\) \{\s*const forge = createForgeTool\(\{ forge: guardForgeNames\(this\.toolForgeEngine, this\.tools\) \}\);\s*this\.tools\.register\(forge\);/);
    const nameGuard = repoFile("packages/core/src/forge-name-guard.ts");
    expect(nameGuard).toContain("const refusal = forgeNameRefusal(engine, registry, input.capability);");
    expect(nameGuard).toContain("if (refusal === undefined) return engine.forge(input);");
    expect(nameGuard).toContain('if (property === "forge") return forge;');
    // Both documented refusals must remain executable branches, not just type literals.
    expect(nameGuard).toMatch(/if \(holder !== undefined && holder !== engine\.getRegisteredTool\(name\) && !isForgedToolHandleOf\(engine, holder\)\) \{\s*return \{ kind: "name-taken",/);
    expect(nameGuard).toMatch(/if \(engine\.getRegisteredTool\(name\) !== undefined\) \{\s*return \{ kind: "already-available",/);
    expect(runtime).toMatch(/if \(this\.tools\.get\(IMPROVE_TOOL_NAME\) === undefined && this\.toolForgeEngine\.canRepair\(\)\) \{\s*const improve = createImproveTool\(\{ forge: this\.toolForgeEngine \}\);\s*this\.tools\.register\(improve\);/);
    expect(repoFile("packages/core/src/runtime-tool-forge.ts")).toContain("return this.selfHeal && this.health !== undefined && this.store !== undefined;");
    expect(runtime).toContain("const improve = createImproveTool({ forge: this.toolForgeEngine });");
    // This command cannot meet canRepair(): bind its constructor, defaults and spread helper.
    const workerForgeOptions = /const forge = new RuntimeToolForge\(\{([\s\S]*?)\n {2}\}\);/.exec(source("code-worker-tool-forge.ts"));
    expect(workerForgeOptions).not.toBeNull();
    expect(workerForgeOptions![1]).not.toMatch(/\b(?:selfHeal|health)\b/);
    expect(source("chat/forge-sandbox.ts")).not.toMatch(/\b(?:selfHeal|health)\b/);
    expect(repoFile("packages/core/src/runtime-tool-forge.ts")).toContain("this.selfHeal = options.selfHeal ?? false;");
    expect(repoFile("packages/core/src/runtime-tool-forge.ts")).toContain("this.health = options.health;");
    expect(source("code-worker-forged-tool-approval.ts")).toContain('[IMPROVE_TOOL_NAME, "not offered by this worker');
    expect(source("code-worker-chat-runtime.ts")).toContain('const forgeOn = codeWorkerForgeOn(organOn("forge-tools"), input);'); // port 4b: FORGE-STUB's and D1's forge factory
    const alphaPath = /\nasync function runAlphaParityCodeWorkerChatRuntime\([\s\S]*?\n}\n/.exec(source("code-worker-chat-runtime.ts"))![0];
    expect(alphaPath).toContain("const alphaAgent = agentWithAlphaParityProfile(\n    input.agent,\n    toolDefinitions,");
    // The parity agent's tool list is the registry's names: the terminal tools, plus the supervisor tool only when a
    // mailbox bridge was prepared.
    expect(alphaPath).toContain("  const tools = codeWorkerChatToolRegistry(input);\n  const toolDefinitions = tools.list();\n");
    expect(source("code-worker-chat-runtime.ts")).toContain("    instructions: appendCompletionInstructions(agent.instructions, completionInstructions),\n    tools: tools.map((tool) => tool.name)\n");
    expect(source("code-worker-chat-runtime.ts")).toMatch(/export function codeWorkerChatToolRegistry\(input: RunCodeWorkerChatRuntimeInput\) \{\n {2}const tools = registerTerminalTools\([^\n]*\);\n {2}if \(input\.preparedMailboxBridge !== undefined\) \{\n {4}registerCodeWorkerSupervisorTool\(tools, \{/);
    expect(alphaPath).not.toContain("toolForgeEngine");
    const alphaProfile = /\nexport function alphaParityProfile\(\)[\s\S]*?\n}\n/.exec(repoFile("packages/agent-harness/src/agent/profiles.ts"))![0];
    expect(alphaProfile).toContain("toolForgeEngine: false,");
    expect(page).toContain("It has four terminal tools: `terminal.exec`, `terminal.read_file`, `terminal.write_file` and `terminal.list_files`.");
    expect(page).toContain("The forge feature, on by default, adds `forge_tool` and each tool it forges.");
    expect(page).toContain("This worker's forge keeps no tool-health ledger and does not self-heal, so it does not offer `improve_tool`.");
    expect(page).not.toContain("`improve_tool` is offered only when the engine can repair");
    expect(page).toContain("Before code generation, the forge name guard refuses a name held by another tool or reports that a forged tool is already available.");
    expect(page).toContain("With a forged-tool store, restored tools are offered from the first request.");
    const beginForge = runtime.indexOf("const forgedToolRun = await beginForgedToolRun(");
    const firstTurn = runtime.indexOf("const firstTurn = pendingToolTurn?.index ?? 0;");
    expect(beginForge).toBeGreaterThan(-1);
    expect(firstTurn).toBeGreaterThan(beginForge);
    expect(page).toContain("With `--alpha-parity`, the worker builds its explicit agent tool list from the terminal tools, including `terminal.view_image`, plus a supervisor tool when configured; the parity profile disables the executable tool-forge engine.");

    // The receipt is printed only with --json and written only with --out.
    const command = source("code-worker-command.ts");
    expect(command).toContain("  if (outPath !== undefined) {\n    await writeJsonFile(outPath, artifact);\n  }");
    expect(command).toContain('  if (hasFlag(args, "--json")) {\n    writeJson(io, codeWorkerChatJsonResponse(responseInput));\n  } else {\n    io.stdout?.write(codeWorkerChatTextResponse(responseInput));\n  }\n  return 0;');
    expect(page).not.toContain("Every run writes a receipt");
    expect(page).toContain("`--json` prints it and `--out` writes it to a file; without either, the command prints only a short summary");

    // --max-tokens: the Anthropic routes, Responses and Chat Completions set it; the OpenAI OAuth route does not.
    const provider = source("code-worker-provider-setup.ts");
    const oauthRoute = /\n {2}if \(openAiAuthMode === "oauth"\) \{\n {4}\/\/ ChatGPT\/Codex OAuth[\s\S]*?\n {2}}\n/.exec(provider)![0];
    expect(oauthRoute).toContain("new StructuredResponsesProvider({");
    expect(oauthRoute).not.toContain("maxOutputTokens");
    expect(provider.split("...(maxOutputTokens !== undefined ? { maxTokens: maxOutputTokens } : {}),").length - 1).toBe(1); // port 4b: D1 removed the Anthropic OAuth route; the API-key route is the one left
    expect(provider).toContain("...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),");
    expect(provider).toContain("}), maxOutputTokens);");
    expect(page).not.toContain("on every route");
    expect(page).toContain("The OpenAI OAuth route (`--auth-mode oauth` without `--provider anthropic`) does not apply it.");

    // The REPL refuses only a missing stdin (the CLI always passes process.stdin) and prompts on a terminal.
    const repl = source("code-worker-repl-command.ts");
    expect(repl).toContain("if (io.stdin === undefined) {");
    expect(repl).toContain("/exit, /quit\\n\\nomega> `");
    expect(command).toContain("io: CodeWorkerCommandIo = { stdout: process.stdout, stdin: process.stdin, env: process.env, cwd: process.cwd() }");
    expect(page).not.toContain("must be piped");
    expect(page).toContain("Type them at the `omega>` prompt or pipe them in");

    // Shell confinement is off unless the policy sets it, and since D4 (audit L05-F18) the code worker's policy always
    // does: `auto` unless --confine-shell or OMEGA_SHELL_CONFINEMENT says otherwise (every case, with the environment
    // pinned, is in "the page's shell confinement" below).
    expect(withShellConfinementEnv(undefined, () => codeWorkerChatSandboxPolicy({ args: [], sandboxRoot: "/w" }).confineShell)).toBe("auto");
    expect(repoFile("packages/core/src/sandbox.ts")).toContain('mode: ownField(this.policy, "confineShell") ?? "off",'); // port 4b: PPOLL-SANDBOX reads the policy's own field
    expect(page).not.toContain("which this command does not set");
    expect(page).toContain("Reads are not limited to the workspace. With macOS shell confinement active, the kernel denies reads of secret protected paths and the home directory's credential stores by default. No network setting is enforced");
    expect(page).toContain("Where the kernel can confine a command's writes (macOS Seatbelt, or Landlock on Linux 5.13+ with Python 3), by default (`--confine-shell auto`) it keeps them inside the root and the sandbox's own temp directory.");

    // The three readers that take the next argument whatever it is, and repl's --server-only read.
    expect(repl).toContain("  return index >= 0 ? args[index + 1] : undefined;\n}");
    expect(source("code-worker-proof-learning-feedback.ts")).toContain("    return undefined;\n  }\n  return args[index + 1];\n}");
    expect(source("code-worker-proof-inputs.ts")).toContain("    return undefined;\n  }\n  return args[index + 1];\n}");
    const mailboxControl = source("delegated-work-mailbox-control.ts");
    expect(mailboxControl).toContain("throw new Error(`Missing value for ${flag}`);");
    expect(mailboxControl).toContain("const parsed = Number.parseInt(value, 10);");
    expect(mailboxControl).toContain("throw new Error(`${flag} expects an integer.`);");
    expect(repl).toContain('const serverUrl = valueAfter(args, "--server");\n');
    expect(source("code-worker-server-access.ts")).toContain('valueAfter(args, "--server") ?? valueAfter(args, "--server-url")');
    expect(page).toContain("Three readers are the exception, and take the next argument whatever it is:");
    expect(page).toContain("reading it fails with `Missing value for <flag>`");
    expect(page).toContain("fails with `<flag> expects an integer.` when there is none");
    expect(page).toContain("`repl` saves its own record on `--server` only");
  });
});

describe("the page's shell confinement, against the code (D4, audit L05-F18)", () => {
  // Every case sets OMEGA_SHELL_CONFINEMENT itself (or removes it), so the developer's shell cannot change a verdict.
  let dir: string;
  let prior: string | undefined;

  beforeEach(async () => {
    prior = process.env.OMEGA_SHELL_CONFINEMENT;
    delete process.env.OMEGA_SHELL_CONFINEMENT;
    dir = await mkdtemp(path.join(tmpdir(), "omega-code-worker-confine-"));
  });

  afterEach(async () => {
    if (prior === undefined) delete process.env.OMEGA_SHELL_CONFINEMENT;
    else process.env.OMEGA_SHELL_CONFINEMENT = prior;
    await rm(dir, { recursive: true, force: true });
  });

  const confineShell = (args: string[], env: string | undefined): unknown =>
    withShellConfinementEnv(env, () => codeWorkerChatSandboxPolicy({ args, sandboxRoot: dir }).confineShell);

  it("defaults to auto, takes the flag over OMEGA_SHELL_CONFINEMENT, and reads the variable as the page says", () => {
    expect(page).toContain("| `--confine-shell <mode>` | `auto` |");
    // The default, and an unset, empty or other value of the variable.
    expect(confineShell([], undefined)).toBe("auto");
    expect(confineShell([], "")).toBe("auto");
    expect(confineShell([], "sandboxed")).toBe("auto");
    // The variable, ignoring case and surrounding whitespace.
    expect(confineShell([], " OFF\n")).toBe("off");
    expect(confineShell([], "Required")).toBe("required");
    // The explicit opt-out, and the flag over the variable both ways.
    expect(confineShell(["--confine-shell", "off"], undefined)).toBe("off");
    expect(confineShell(["--confine-shell", "off"], "required")).toBe("off");
    expect(confineShell(["--confine-shell", "required"], "off")).toBe("required");
    expect(confineShell(["--confine-shell", "auto"], "off")).toBe("auto");
    expect(page).toContain("Without the flag, this process's `OMEGA_SHELL_CONFINEMENT` sets the mode when it is `auto`, `required` or `off`, ignoring case and surrounding whitespace; unset, empty or any other value means `auto`.");
    expect(page).toContain("`--confine-shell off` runs them unconfined on every host");
  });

  it("refuses a missing or other flag value with exit 2 before chat or repl runs", async () => {
    // The flag is read exactly: another spelling of a mode is refused, and so is no value.
    for (const [args, got] of [[["--confine-shell", "Off"], '"Off"'], [["--confine-shell", "nope"], '"nope"'], [["--confine-shell"], "nothing"]] as const) {
      expect(() => confineShell([...args], undefined)).toThrow(expect.objectContaining({ exitCode: 2, message: `--confine-shell takes auto, required or off (got ${got}).` }));
    }
    // chat and repl refuse before anything runs: no output, no sandbox root made, and repl never reaches its stdin.
    const root = path.join(dir, "never-made");
    for (const argv of [["chat", "--provider", "echo", "--task", "List the files", "--sandbox-root", root, "--confine-shell", "nope"], ["repl", "--sandbox-root", root, "--confine-shell", "nope"]]) {
      const stdout: string[] = [];
      await expect(codeWorkerCommand(argv, { cwd: dir, env: {}, stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } } }))
        .rejects.toMatchObject({ name: "OmegaCliUsageError", exitCode: 2, message: '--confine-shell takes auto, required or off (got "nope").' });
      expect(stdout).toEqual([]);
      expect(existsSync(root)).toBe(false);
    }
    expect(page).toContain("`chat` and `repl` refuse a missing or any other flag value with exit `2` before they run.");
    expect(page).toContain("A missing `--confine-shell` value, or one other than `auto`, `required` or `off`, makes `chat` and `repl` exit `2` before they run.");
  });

  it("confines only where the host can: elsewhere auto runs unconfined and required refuses the command (incapable-host controls)", async () => {
    // What a confined command may write: the policy adds no writable path, no shared temp tree and no TMPDIR, so the
    // kernel's writable roots are the root and the sandbox's own temp directory. Home credential stores are protected by default.
    const policy = codeWorkerChatSandboxPolicy({ args: [], sandboxRoot: dir });
    expect(policy).not.toHaveProperty("extraWritablePaths");
    expect(policy).not.toHaveProperty("tempDirectory");
    expect(policy).not.toHaveProperty("antiLeak");
    expect(policy.env).not.toHaveProperty("TMPDIR");
    expect(repoFile("packages/core/src/sandbox-shell-confinement.ts")).not.toContain("readsConfined: true");
    expect(MACOS_SEATBELT_EXECUTABLE).toBe("/usr/bin/sandbox-exec");
    expect(page).toContain("(macOS Seatbelt via `/usr/bin/sandbox-exec`, or Linux 5.13+ Landlock)");
    // The resolver the sandbox uses, on hosts with no mechanism: Linux without what Landlock needs, macOS without its seatbelt driver, and Windows.
    expect(resolveSandboxShellConfinement({ root: dir, mode: "auto", platform: "linux", hasExecutable: () => false })).toMatchObject({ requested: "auto", mechanism: "none", active: false, readsConfined: false });
    expect(resolveSandboxShellConfinement({ root: dir, mode: "auto", platform: "darwin", hasExecutable: () => false })).toMatchObject({ mechanism: "none", active: false });
    for (const [platform, reason] of [["linux", "Linux kernel shell confinement (Landlock) is unavailable: "], ["win32", 'No supported OS confinement mechanism on platform "win32". ']] as const)
      expect(sandboxShellConfinementUnavailableError(resolveSandboxShellConfinement({ root: dir, mode: "required", platform, hasExecutable: () => false })).message).toContain(
        `Sandbox shell confinement is required but unavailable, so the command was refused: ${reason}`
      );
    // off never confines, even where the host could.
    expect(resolveSandboxShellConfinement({ root: dir, mode: "off", platform: "darwin", hasExecutable: () => true })).toMatchObject({ requested: "off", active: false });
    // On this host, through the code worker's own policy: with no mechanism, required refuses before the command starts.
    const host = resolveSandboxShellConfinement({ root: dir, mode: "required" });
    const sandbox = new LocalSandbox(codeWorkerChatSandboxPolicy({ args: ["--no-command-approval", "--confine-shell", "required"], sandboxRoot: dir }));
    const marker = path.join(dir, "ran.txt");
    try {
      const run = sandbox.run({ command: process.execPath, args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x")`] });
      const ended: unknown = await run.catch((error: unknown) => error);
      if (ended instanceof Error) {
        // With Landlock on, required also needs the Linux mount namespace, which some hosts (Ubuntu 24.04 as installed) do not let a user make.
        expect(ended.message).toContain(host.active ? "Landlock is active, but the Linux mount namespace it needs is unavailable" : sandboxShellConfinementUnavailableError(host).message);
        expect(existsSync(marker)).toBe(false);
      } else {
        expect(host.active).toBe(true);
        expect(ended).toMatchObject({ exitCode: 0 });
        expect(existsSync(marker)).toBe(true);
      }
    } finally {
      await sandbox.dispose();
    }
    expect(page).toContain("Where it cannot, `auto` runs commands unconfined, able to write anywhere your user can, and `--confine-shell required` refuses to run them.");
    const home = path.join(dir, "home");
    const plan = resolveSandboxShellConfinement({ root: path.join(dir, "ws"), mode: "auto", platform: "darwin", hasExecutable: () => true, homeDirectory: home, protectedPaths: ["private"] });
    expect(plan).toMatchObject({ active: true, readsConfined: false });
    expect(plan.kernelRules?.secretPaths).toEqual(expect.arrayContaining([path.join(dir, "ws", "private"), path.join(home, ".ssh")]));
    expect(page).toContain("`required` refuses a command the host cannot confine, and `off` does not confine commands. Reads are not confined to the root; on macOS an active profile denies reads of secret protected paths and home credential stores by default.");
  });
});

describe("the page's offline examples, run as written", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "omega-code-worker-reference-"));
    // Keep the run inside its scratch directory: no shared memory directory, no forged-tool store,
    // and no trace export, whatever the developer's shell has set.
    for (const name of ["OMEGA_CODE_WORKER_MIND_DIR", "OMEGA_FORGED_TOOL_STORE", "OMEGA_TRACE_FILE", "OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"]) {
      vi.stubEnv(name, "");
    }
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });

  async function run(argv: string[]): Promise<{ exitCode: number; json: Record<string, unknown> }> {
    const stdout: string[] = [];
    const exitCode = await codeWorkerCommand(argv, {
      cwd: dir,
      env: {},
      stdout: { write: (chunk: string) => { stdout.push(chunk); return true; } }
    });
    return { exitCode, json: JSON.parse(stdout.join("")) as Record<string, unknown> };
  }

  it("the echo provider runs with no model and records that nothing was verified", async () => {
    const argv = exampleArgv(fenceAfterMarker("packages/cli/src/code-worker-reference-docs.test.ts", 1), dir);
    expect(argv).toContain("echo");
    const { exitCode, json } = await run(argv);
    expect(exitCode).toBe(0);
    expect(json.protocol).toBe("omega-code-worker-chat-run/v0");
    expect(json.status).toBe("succeeded");
    expect(json.taskPreview).toBe("List the files in this directory");
    expect((json.verification as { status?: unknown } | undefined)?.status).toBe("abstained");
  });

  it("status on a fresh workspace reports not_started", async () => {
    const argv = exampleArgv(fenceAfterMarker("packages/cli/src/code-worker-reference-docs.test.ts", 2), dir);
    const { exitCode, json } = await run(argv);
    expect(exitCode).toBe(0);
    expect(json.readinessStatus).toBe("not_started");
    expect(page).toContain("A fresh workspace reports `not_started`");
  });
});
