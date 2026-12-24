/**
 * `omega chat --verify-tree deep "<task>"`: when the contract check still fails after its repair rounds, stderr says what
 * failed; the answer and the exit code stay. Drives the real chat command with a scripted model.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  InMemoryDurableRunStore,
  InMemoryMemoryStore,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
} from "@omega/core";
import { afterAll, describe, expect, it, vi } from "vitest";
import { commandAsksForContractCheck } from "../chat/headless-contract-verifier.js";
import { chatCommand } from "../chat-command.js";

const scratch = mkdtempSync(path.join(tmpdir(), "omega-contract-failure-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const CHECKER_ID = "omega-contract-verifier";
const FAIL =
  "CONTRACT_VERDICT: FAIL\nCOUNTEREXAMPLE: the tests must pass | EXPECTED: npm test exit 0 | OBSERVED: npm test exit code 1";

/** Writes out.txt, claims success, and on each repair prompt writes it again or only repeats the claim. */
class RepairProvider implements ModelProvider {
  readonly id = "fixture-contract";
  readonly supports = ["text"] as const;
  checks = 0;
  private writtenAfter = -1;

  constructor(
    private readonly repairs: "none" | "writes",
    private readonly passesAt = Number.POSITIVE_INFINITY,
  ) {}

  async generate(request: ModelRequest): Promise<ModelResponse> {
    if (request.agent.id === CHECKER_ID) {
      const probed = request.messages.some((message) => message.role === "tool");
      if (!probed && this.checks + 1 >= this.passesAt) {
        // A pass counts only after the checker looked at the workspace.
        return {
          content: "",
          toolCalls: [{ id: "probe-1", name: "verify_read_file", arguments: { path: "out.txt" } }],
        };
      }
      this.checks += 1;
      return {
        content:
          this.checks >= this.passesAt ? "CONTRACT_VERDICT: PASS\nVERIFIED: npm test exit 0" : FAIL,
      };
    }
    if (!request.tools.some((tool) => tool.name === "file_write"))
      return { content: "Done, all tests pass." };
    if (this.writtenAfter < 0 || (this.repairs === "writes" && this.writtenAfter < this.checks)) {
      this.writtenAfter = this.checks;
      const args = { path: "out.txt", content: `check ${this.checks}\n` };
      return {
        content: "",
        toolCalls: [{ id: `write-${this.checks}`, name: "file_write", arguments: args }],
      };
    }
    return { content: "Done, all tests pass." };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    const response = await this.generate(request);
    for (const toolCall of response.toolCalls ?? [])
      yield { kind: "model.stream.tool_call", toolCall };
    if (response.content !== "") yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  }
}

async function run(
  provider: ModelProvider,
  flags: readonly string[] = [],
  ask: { readonly args: readonly string[]; readonly env?: Record<string, string> } = {
    args: ["--verify-tree", "deep"],
  },
) {
  const workspace = mkdtempSync(path.join(scratch, "ws-"));
  const home = mkdtempSync(path.join(scratch, "home-"));
  const chunks: string[] = [];
  const said: string[] = [];
  const spy = vi
    .spyOn(process.stderr, "write")
    .mockImplementation((value) => (said.push(String(value)), true));
  const code = await chatCommand(
    [
      "--yolo",
      "--trust-directory",
      "trusted",
      ...ask.args,
      ...flags,
      "write out.txt so that the tests pass",
    ],
    {
      stdout: { write: (value: string) => (chunks.push(value), true) },
      isTty: false,
      color: false,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: home,
        OMEGA_HOME: path.join(home, ".omega"),
        OMEGA_NO_UPDATE_CHECK: "1",
        ...ask.env,
      },
      workspace,
      memory: new InMemoryMemoryStore(),
      sessionStore: new InMemoryDurableRunStore(),
      provider,
    },
  ).finally(() => spy.mockRestore());
  expect(existsSync(path.join(workspace, "out.txt")), chunks.join("")).toBe(true);
  return {
    code,
    text: chunks.join(""),
    said: said.filter((line) => line.includes("deep verification")),
    file: readFileSync(path.join(workspace, "out.txt"), "utf8"),
  };
}

const FAILED =
  "omega chat: deep verification failed, the work does not meet the request: the tests must pass";

describe("a one-shot whose deep verification fails", () => {
  it("says what failed in one line on stderr, and exits 0 with its answer", async () => {
    const provider = new RepairProvider("none");
    const result = await run(provider);
    expect(provider.checks).toBe(2);
    expect(result.said).toHaveLength(1);
    expect(result.said[0]).toMatch(/^[^\n]*\n$/u);
    expect(result.said[0]).toContain(FAILED);
    expect(result.said[0]).toContain("OBSERVED: npm test exit code 1");
    expect(result.said[0]).not.toContain("not checked again");
    expect(result.text).toContain("Done, all tests pass.");
    expect(result.text).not.toMatch(/deep verification/iu);
    expect(result.code).toBe(0);
  }, 60_000);

  it("checks the last repair too, and says nothing when it passes", async () => {
    const provider = new RepairProvider("writes", 3);
    const result = await run(provider);
    expect([provider.checks, result.file, result.said, result.code]).toEqual([
      3,
      "check 2\n",
      [],
      0,
    ]);
  }, 60_000);

  it("says so when the last repair fails its check", async () => {
    const provider = new RepairProvider("writes");
    const result = await run(provider);
    expect([provider.checks, result.code]).toEqual([3, 0]);
    expect(result.said.join("")).toContain(FAILED);
  }, 60_000);

  it.each([
    ["--max-retries 0", ["--max-retries", "0"], ["--verify-tree", "deep"], {}, 2],
    ["OMEGA_MODEL_RETRY=off", [], ["--verify-tree", "deep"], { OMEGA_MODEL_RETRY: "off" }, 2],
    ["OMEGA_DEEP_VERIFY=1", [], [], { OMEGA_DEEP_VERIFY: "1" }, 3],
    ["--contract-verifier on", [], ["--contract-verifier", "on"], {}, 2],
    ["the same with --max-retries 0", ["--max-retries", "0"], ["--contract-verifier", "on"], {}, 1],
  ])(
    "%s: the number of checks",
    async (_name, flags, args, env, checks) => {
      const provider = new RepairProvider("writes");
      const result = await run(provider, flags, { args, env });
      expect([provider.checks, result.code]).toEqual([checks, 0]);
      const unchecked = flags.length > 0 || "OMEGA_MODEL_RETRY" in env;
      expect(result.said.join("").includes("the result was not checked again")).toBe(unchecked);
    },
    60_000,
  );

  it("carries the result in the --json record, and ends the event stream as before", async () => {
    const record = await run(new RepairProvider("none"), ["--json"]);
    expect([record.code, record.said.length]).toEqual([0, 1]);
    const turn = record.text
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line))
      .find((line) => line.turn === 1);
    expect(turn.contractVerification).toMatchObject({ verdict: "failed", workedSinceCheck: false });
    expect(turn.contractVerification.counterexamples[0]).toContain("npm test exit code 1");

    const events = await run(new RepairProvider("none"), ["--json", "--events"]);
    expect(events.code).toBe(0);
    const finished = events.text
      .split("\n")
      .filter((line) => line.includes("run.finished"))
      .map((line) => JSON.parse(line));
    expect(finished).toHaveLength(1);
    expect(JSON.stringify(finished[0])).toContain('"status":"completed"');
  }, 60_000);
});

describe("commandAsksForContractCheck", () => {
  it.each([
    [["--verify-tree", "deep"], {}, true],
    [["--contract-verifier=on"], {}, true],
    [[], { OMEGA_CONTRACT_VERIFIER: "on" }, true],
    [["--verify-tree", "fast"], { OMEGA_DEEP_VERIFY: "1" }, false],
    [[], {}, false], // `/verify deep` saves its mode in the config, which is not given here
  ])("%j with %j: %s", (args, env, asked) => {
    expect(commandAsksForContractCheck(args, env)).toBe(asked);
  });
});
