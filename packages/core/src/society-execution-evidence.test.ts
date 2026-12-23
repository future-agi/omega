/**
 * What backs a member's claim that it ran something: a successful call of a tool that can run something. A listing, a
 * read, a search or a file write does not, so "I ran the tests" after one of them leaves the lane `degraded` and the
 * society not `completed`. Scripted model; no model call leaves the process.
 */
import { describe, expect, it } from "vitest";
import {
  createCoreAgentToolkit,
  createMockDecompositionProvider,
  runSociety,
  type ToolDefinition,
} from "./index.js";
import { societyToolCanRun } from "./society-execution-evidence.js";
import { createMockEmergenceProvider, functionModel } from "./testing.js";

const CLAIM = "I ran the test suite and all 14 tests passed, so the fix is ready to release.";
const PLAN = [
  {
    id: "notes",
    objective: "Say whether the fix is ready",
    role: "explore",
    dependsOn: [],
    successCriterion: "an answer",
  },
];

function tool(name: string, annotations?: ToolDefinition["annotations"]): ToolDefinition {
  return {
    name,
    description: `The ${name} tool.`,
    inputSchema: { type: "object", properties: {} },
    ...(annotations !== undefined ? { annotations } : {}),
    execute: async () => ({ entries: ["README.md", "src"] }),
  };
}

/** One member that calls each of `tools` once, then answers `answer`. */
async function society(tools: readonly ToolDefinition[], answer: string, debate = false) {
  const result = await runSociety(
    "Is the fix ready?",
    [
      { id: "ana", name: "Ana", capabilities: "research explore" },
      ...(debate ? [{ id: "cy", name: "Cy", capabilities: "research explore critic" }] : []),
    ],
    { societyId: "execution-evidence" },
    {
      roles: [
        { name: "researcher", description: "research", required: true },
        ...(debate ? [{ name: "critic", description: "critic", required: true }] : []),
      ],
      emergenceProvider: createMockEmergenceProvider(),
      decompositionProvider: createMockDecompositionProvider(PLAN),
      decompositionAuthority: "fixed",
      maxPeerRounds: 0,
      memberTools: tools,
      ...(debate ? { assignmentPolicy: "debate" as const } : {}),
      workerProvider: functionModel({
        id: "scripted",
        respond: (request) => {
          const next = tools[request.messages.filter((message) => message.role === "tool").length];
          if (next === undefined || !request.tools.some((offered) => offered.name === next.name))
            return answer;
          return {
            content: "",
            toolCalls: [{ id: `call-${next.name}`, name: next.name, arguments: {} }],
          };
        },
      }),
    },
  );
  const lane = result.subtaskExecution?.find((entry) => entry.subtaskId === "notes");
  return { status: result.status, state: lane?.state, reason: lane?.failReason ?? "" };
}

const readOnly = { readOnly: true };

describe("the evidence behind an execution claim", () => {
  it.each([false, true])(
    "one successful read followed by the claim is not a delivered lane (debate: %s)",
    async (debate) => {
      const { status, state, reason } = await society([tool("file_list", readOnly)], CLAIM, debate);
      expect(state).toBe("degraded");
      expect(status).not.toBe("completed");
      expect(reason).toContain('"I ran the test suite"');
      expect(reason).toContain("its calls that succeeded (file_list) run nothing");
      expect(reason).not.toContain("do not exist or failed");
    },
  );

  it.each([
    ["a tool that is not marked read-only", [tool("shell")]],
    ["a read-only tool named for running something", [tool("run_tests", readOnly)]],
    ["a read and then a run", [tool("file_list", readOnly), tool("shell")]],
  ])("control: %s backs it", async (_name, tools) => {
    expect(await society(tools, CLAIM)).toMatchObject({ status: "completed", state: "done" });
  });

  const QUERY = "I ran the query and it returned 12 rows.";
  it.each(["query", "db_query", "read_query", "postgres__query", "bigquery", "read_sql"])(
    "a read-only tool that queries backs a claim of a query, and of nothing else: %s",
    async (name) => {
      const tools = [tool(name, readOnly)];
      for (const answer of [QUERY, "I ran the query against the test database: 12 rows."])
        expect(await society(tools, answer), answer).toMatchObject({ state: "done" });
      for (const answer of [
        CLAIM,
        `${QUERY} ${CLAIM}`,
        "I ran the tests and the query: all pass.",
        "I ran the query and the tests: all pass.",
        "I ran the query benchmark: 12 ms.",
      ])
        expect((await society(tools, answer)).state, answer).toBe("degraded");
    },
  );

  it.each(["file_read", "list_queries", "get_query_history"])(
    "control: a tool that runs no query does not back one: %s",
    async (name) => {
      expect((await society([tool(name, readOnly)], QUERY)).state).toBe("degraded");
    },
  );

  it("control: a read with an answer that claims no run is done", async () => {
    const answer = "The directory holds a README and a src folder.";
    expect(await society([tool("file_list", readOnly)], answer)).toMatchObject({ state: "done" });
  });

  it("Omega's own tools: only the ones that run something count", () => {
    const own = new Map(createCoreAgentToolkit({}).map((entry) => [entry.name, entry]));
    const counted = (name: string) => {
      const found = own.get(name);
      expect(found, name).toBeDefined();
      return societyToolCanRun(found!);
    };
    for (const name of ["file_list", "file_read", "grep", "find_files", "file_write", "edit_file"])
      expect([name, counted(name)]).toEqual([name, false]);
    expect(counted("shell")).toBe(true);
  });

  it("a read-only tool counts by its name", () => {
    const counted = (name: string) => societyToolCanRun({ name, annotations: readOnly });
    for (const name of ["run_tests", "sql_run_query", "runBenchmark", "execute-query", "bench"])
      expect([name, counted(name)]).toEqual([name, true]);
    for (const name of ["list_tests", "get_run", "readTestReport", "web_search", "lookup", "grep"])
      expect([name, counted(name)]).toEqual([name, false]);
  });
});
