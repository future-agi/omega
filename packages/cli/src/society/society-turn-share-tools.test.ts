/**
 * Conformance (SOC-N2 item 7, SW-TOOLS-10 "no CLI path enables it"): a fixed-society chat turn can share tools
 * between its members. A member writes a tool on the chat's own `FORGED_TOOL:` line (the format of
 * SOCIETY_FORGE_GUIDANCE, plus its tests and `"publish": true`); its tests run as a `node` subprocess in the
 * confined share-tools sandbox (SOC-N2-b), never the `--forge-tools` one; the next member gets it as a callable
 * tool, and the call asks `approveTool`. The model is scripted; no model call leaves the process.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as core from "@omega/core";
import type { ModelProvider, ModelRequest, Sandbox, SandboxRunCommand } from "@omega/core";
import * as turn from "./society-turn.js";
import { runSocietyChatTurn, societyChatCapabilityPlane, SOCIETY_FORGE_GUIDANCE } from "./society-turn.js";

// Every share-tools sandbox the turn builds, and every command it runs, recorded; the real sandbox still runs them.
const recorded = vi.hoisted(() => ({ sandboxes: 0, runs: [] as string[][] }));
vi.mock("./share-tools-sandbox.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./share-tools-sandbox.js")>();
  return {
    ...actual,
    societyShareToolsSandbox: (...args: Parameters<typeof actual.societyShareToolsSandbox>) => {
      recorded.sandboxes += 1;
      const sandbox = actual.societyShareToolsSandbox(...args);
      return { ...sandbox, run: (command: SandboxRunCommand) => { recorded.runs.push([command.command, ...(command.args ?? [])]); return sandbox.run(command); } };
    },
  };
});

// Resolved through the namespaces so this file still loads where they are missing (the red run at the base).
const { parseSocietyCapabilityMarkers } = core as unknown as {
  parseSocietyCapabilityMarkers?: (artifact: string, marker?: string) => readonly { toolName: string; code: string }[];
};
const { resolveSocietyShareTools, SOCIETY_FORGE_MARKER, OMEGA_SOCIETY_SHARE_TOOLS_ENV } = turn as unknown as {
  resolveSocietyShareTools?: (env: Record<string, string | undefined>) => boolean;
  SOCIETY_FORGE_MARKER?: string;
  OMEGA_SOCIETY_SHARE_TOOLS_ENV?: string;
};

const NEWLINE = String.fromCharCode(10);
const COUNT_ROWS_LINE = `FORGED_TOOL: ${JSON.stringify({
  name: "count_rows",
  description: "Count CSV rows",
  code: "function run(input){ return { rows: String(input.csv).trim().split(String.fromCharCode(10)).length }; }",
  tests: [{ name: "two rows", input: { csv: `a${NEWLINE}b` }, expected: { rows: 2 } }],
  publish: true,
})}`;

const textOf = (content: ModelRequest["messages"][number]["content"]): string =>
  typeof content === "string" ? content : content.map((part) => ("text" in part ? String(part.text) : "")).join("");

interface Log { readonly work: ModelRequest[]; readonly check: ModelRequest[] }

/** The planner returns two lanes; `work` writes the tool line, `check` calls count_rows when it has it. */
function scripted(log: Log): ModelProvider {
  return {
    id: "share-scripted",
    supports: ["text"],
    async generate(request) {
      if (request.agent.id === "society-goal-planner" || request.agent.id === "tb-decomposition-planner") {
        return { content: JSON.stringify({ mode: "society", subtasks: [
          { id: "work", objective: "Count the rows of sales.csv", role: "implement", dependsOn: [], successCriterion: "a count" },
          { id: "check", objective: "Count the rows of refunds.csv", role: "review", dependsOn: ["work"], successCriterion: "a count" },
        ], chainReason: "The second count reuses the counting tool the first member writes, so it waits for it." }) };
      }
      const sys = request.agent.instructions;
      if (/Complete subtask work/u.test(sys)) {
        log.work.push(request);
        return { content: `Sales has 2 rows.${NEWLINE}${COUNT_ROWS_LINE}` };
      }
      if (/Complete subtask check/u.test(sys)) {
        log.check.push(request);
        const results = request.messages.filter((m) => m.role === "tool").map((m) => textOf(m.content));
        if (results.length === 0 && request.tools.some((t) => t.name === "count_rows")) {
          return { content: "", toolCalls: [{ id: "call-rows", name: "count_rows", arguments: { csv: `r1${NEWLINE}r2${NEWLINE}r3` } }] };
        }
        return { content: `Refunds counted: ${results.length > 0 ? results.join(" ") : "no tool"}` };
      }
      return { content: "FINAL ANSWER: sales 2 rows, refunds 3 rows." };
    },
  };
}

const saved = process.env["OMEGA_SOCIETY_SHARE_TOOLS"];
beforeEach(() => {
  recorded.sandboxes = 0;
  recorded.runs.length = 0;
});
afterEach(() => {
  if (saved === undefined) delete process.env["OMEGA_SOCIETY_SHARE_TOOLS"];
  else process.env["OMEGA_SOCIETY_SHARE_TOOLS"] = saved;
});

describe("fixed-society chat turn: shareTools", () => {
  it("shares a tested FORGED_TOOL tool with the next member as a callable tool whose call asks approveTool", async () => {
    const log: Log = { work: [], check: [] };
    const approvals: string[] = [];
    await runSocietyChatTurn({
      text: "Count the rows of sales.csv and refunds.csv",
      provider: scripted(log),
      depth: 0,
      roles: ["implementer", "critic"],
      shareTools: { approveTool: async (request) => { approvals.push(request.toolName); return { approved: true }; } },
    } as Parameters<typeof runSocietyChatTurn>[0]);
    expect(log.work[0]?.agent.instructions).toContain("put it on its own line as FORGED_TOOL:");
    const check = log.check[0];
    expect(check?.tools.map((t) => t.name)).toContain("count_rows");
    expect(approvals).toEqual(["count_rows"]);
    const toolResult = log.check[1]?.messages.filter((m) => m.role === "tool").map((m) => textOf(m.content)).join(" ");
    expect(toolResult).toContain('"rows":3');
  }, 60_000);

  it("is off by default, on with OMEGA_SOCIETY_SHARE_TOOLS=1, and refuses any other value", async () => {
    const off: Log = { work: [], check: [] };
    delete process.env["OMEGA_SOCIETY_SHARE_TOOLS"];
    await runSocietyChatTurn({ text: "Count the rows", provider: scripted(off), depth: 0, roles: ["implementer", "critic"] });
    expect(off.work[0]?.agent.instructions).not.toContain("FORGED_TOOL:");
    expect(off.check[0]?.tools.map((t) => t.name) ?? []).not.toContain("count_rows");

    const on: Log = { work: [], check: [] };
    process.env["OMEGA_SOCIETY_SHARE_TOOLS"] = "1";
    await runSocietyChatTurn({ text: "Count the rows", provider: scripted(on), depth: 0, roles: ["implementer", "critic"] });
    expect(on.work[0]?.agent.instructions).toContain("put it on its own line as FORGED_TOOL:");
    expect(on.check[0]?.tools.map((t) => t.name)).toContain("count_rows");
    // No approveTool from the environment: the call is refused, and the member is told so in its tool result.
    expect(on.check[1]?.messages.filter((m) => m.role === "tool").map((m) => textOf(m.content)).join(" ")).not.toContain('"rows":3');

    expect(OMEGA_SOCIETY_SHARE_TOOLS_ENV).toBe("OMEGA_SOCIETY_SHARE_TOOLS");
    expect(resolveSocietyShareTools?.({ OMEGA_SOCIETY_SHARE_TOOLS: "0" })).toBe(false);
    expect(() => resolveSocietyShareTools?.({ OMEGA_SOCIETY_SHARE_TOOLS: "yes" })).toThrow(RangeError);
  }, 60_000);

  it("with OMEGA_SOCIETY_SHARE_TOOLS unset no member test runs; with 1 each runs in the confined share-tools sandbox", async () => {
    delete process.env["OMEGA_SOCIETY_SHARE_TOOLS"];
    const off: Log = { work: [], check: [] };
    await runSocietyChatTurn({ text: "Count the rows", provider: scripted(off), depth: 0, roles: ["implementer", "critic"] });
    expect(off.work[0]?.agent.instructions).toContain("Complete subtask work");
    expect(recorded).toEqual({ sandboxes: 0, runs: [] });

    process.env["OMEGA_SOCIETY_SHARE_TOOLS"] = "1";
    const on: Log = { work: [], check: [] };
    await runSocietyChatTurn({ text: "Count the rows", provider: scripted(on), depth: 0, roles: ["implementer", "critic"] });
    expect(on.check[0]?.tools.map((t) => t.name)).toContain("count_rows");
    expect(recorded.sandboxes).toBeGreaterThan(0);
    expect(recorded.runs.length).toBeGreaterThan(0);
    for (const run of recorded.runs) {
      if (run[3] === "-e") {
        expect(run).toEqual(["node", "--disallow-code-generation-from-strings", expect.stringMatching(/^--(?:no-expose-wasm|jitless)$/), "-e",
          "process.stdout.write(typeof WebAssembly + ',' + require('node:vm').runInNewContext('typeof WebAssembly'))"]);
      } else {
        expect(run).toEqual(["node", "--disallow-code-generation-from-strings",
          expect.stringMatching(/^--(?:no-expose-wasm|jitless)$/), expect.stringMatching(/^[^/\\]+$/)]);
      }
    }
  }, 60_000);

  it("runs members' tool code in the confined share-tools sandbox, never the --forge-tools sandbox", async () => {
    // A sandbox given in code is the one the plane uses, and no share-tools sandbox is built for it.
    const given: Sandbox = { mode: "local", run: async () => ({ exitCode: 0, stdout: "", stderr: "", timedOut: false }), readFile: async () => "", writeFile: async () => undefined, listFiles: async () => [] };
    expect(societyChatCapabilityPlane({ sandbox: given }).sandbox).toBe(given);
    expect(recorded.sandboxes).toBe(0);

    const sandbox = societyChatCapabilityPlane({}).sandbox as (Sandbox & { confinement?: () => Promise<{ readonly reads: string }> }) | undefined;
    expect(typeof sandbox?.confinement).toBe("function");
    expect((await sandbox?.confinement?.())?.reads).not.toBe("unconfined");
    await expect(sandbox?.run({ command: "node", args: ["-e", "1"] })).rejects.toThrow(/runs only node <script in its folder>/);
  }, 60_000);

  it("the chat's FORGED_TOOL line is the format the core capability plane reads, code included", () => {
    const example = SOCIETY_FORGE_GUIDANCE.split(NEWLINE).find((part) => part.startsWith("FORGED_TOOL:")) ?? "";
    expect(SOCIETY_FORGE_MARKER).toBe("FORGED_TOOL:");
    expect(parseSocietyCapabilityMarkers?.(example, SOCIETY_FORGE_MARKER)).toMatchObject([
      { toolName: "snake_case_name", code: "function run(input){ /* sync or async */ return /* JSON-serializable */; }" },
    ]);
  });
});
