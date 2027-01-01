import { expect, it } from "vitest";
import { functionModel } from "@omega/core/testing";
import type { JsonObject, ToolExecutionContext } from "@omega/core";
import {
  createCooperativeDelegateSocietyTool,
  createDelegateSocietyWiring,
} from "./delegate-society-wiring.js";
import {
  answersByPart,
  askedAtOnce,
  atOnceOfCall,
  autoDecomposeFanOutCall,
  detectFanOutIntent,
  extractFanOutTargets,
  manyAgentsInWords,
  theyRead,
  whatItIsFor,
  withoutGoodLists,
  withWholeParts,
} from "./named-parts.js";

const childrenOf = (call: JsonObject): JsonObject[] => call["children"] as JsonObject[];

it("fills in what a short part leaves out, and leaves a whole part as it is", () => {
  const whole = {
    id: "map",
    goal: "Look at the map",
    role: "review",
    independent: true,
    scope: ["src/map.ts"],
    successCriterion: 'exactly "createMap"',
  };
  const call = withWholeParts({
    task: "Look at the game",
    atOnce: 200,
    children: [{ goal: "Look at the cars" }, whole, { goal: "Sum up", dependsOn: ["map"] }],
  });
  expect(call).not.toHaveProperty("atOnce");
  expect(childrenOf(call)).toEqual([
    {
      id: "part-1",
      goal: "Look at the cars",
      role: "explore",
      independent: true,
      scope: ["part-1"],
      successCriterion: "answered",
    },
    whole,
    {
      id: "part-3",
      goal: "Sum up",
      dependsOn: ["map"],
      role: "explore",
      independent: false,
      scope: ["part-3"],
      successCriterion: "answered",
    },
  ]);
  expect(askedAtOnce({ atOnce: 200 })).toBe(200);
  for (const no of [undefined, 0, "200", Number.NaN])
    expect(askedAtOnce({ atOnce: no })).toBeUndefined();
});

it("says of a call how many of its agents will work at the same time", () => {
  const children = Array.from({ length: 200 }, (_, i) => ({ goal: `Look at ${i}` }));
  expect(atOnceOfCall({ children })).toEqual({ atOnce: 16, why: "usual" });
  expect(atOnceOfCall({ children, atOnce: 200 })).toEqual({ atOnce: 32, why: "most" });
  expect(atOnceOfCall({ children, atOnce: 200 }, { hasMoneyLimit: true })).toEqual({
    atOnce: 4,
    why: "money",
  });
  expect(atOnceOfCall({ children }, { isOnThisComputer: true })).toEqual({
    atOnce: 4,
    why: "computer",
  });
  expect(atOnceOfCall({ roles: ["a", "b"] })).toEqual({ atOnce: 2, why: "all" });
});

it("keeps the name that the call gives the team, and asks for it", () => {
  const call = withWholeParts({ name: "checkout", children: [{ goal: "A" }, { goal: "B" }] });
  expect(call["name"]).toBe("checkout");
  const tool = createCooperativeDelegateSocietyTool({
    provider: functionModel({ id: "fixture", respond: () => "Done." }),
  });
  const fields = tool.inputSchema["properties"] as Record<string, JsonObject>;
  expect(fields["name"]).toMatchObject({ type: "string" });
  expect((fields["children"]!["items"] as JsonObject)["required"]).toEqual(["goal"]);
  expect(tool.inputSchema["required"]).toEqual([]);
});

it("takes a goal in words into the part instead of sending the whole plan back", () => {
  const [part] = childrenOf(
    withWholeParts({
      children: [{ goal: "Look at the cars", successCriterion: "a thorough look" }],
    }),
  );
  expect(part).toMatchObject({
    goal: "Look at the cars\nIt is done when: a thorough look",
    successCriterion: "answered",
  });
});

it("gives a free name where the model has used one, and tells agents with one goal apart", () => {
  const parts = childrenOf(
    withWholeParts({
      children: [
        { goal: "Think of a name", id: "part-2" },
        { goal: "Propose a colour" },
        { goal: "Propose a colour" },
      ],
    }),
  );
  expect(parts.map((part) => part["id"])).toEqual(["part-2", "part-2-b", "part-3"]);
  expect(new Set(parts.map((part) => part["goal"])).size).toBe(3);
  expect(parts[2]!["goal"]).toContain("Agent 2 of 2 with this goal");
});

it("makes a writer of a part that names its files, and starts none where nobody can write", async () => {
  const children = [{ goal: "Look at the cars" }, { goal: "Write the map", files: ["src/map.ts"] }];
  expect(childrenOf(withWholeParts({ children }))[1]).toEqual({
    id: "part-2",
    goal: "Write the map",
    role: "implement",
    independent: true,
    scope: ["src/map.ts"],
    successCriterion: "answered",
  });
  const provider = functionModel({ id: "fixture", respond: () => "Done." });
  const tool = createCooperativeDelegateSocietyTool({ provider });
  expect(
    await tool.execute!({ children } as unknown as JsonObject, {} as ToolExecutionContext),
  ).toEqual({
    ok: false,
    agentsStarted: 0,
    error: expect.stringMatching(/^No agent was started\. /u),
  });
});

it("leaves what is no part to the check of the plan", () => {
  expect(withWholeParts({ task: "x" })).toEqual({ task: "x" });
  expect(childrenOf(withWholeParts({ children: ["Look", { goal: " " }, null] }))).toEqual([
    "Look",
    { goal: " " },
    null,
  ]);
});

it("runs 200 parts that say nothing but their goal, tells each what it is for, and names every answer", async () => {
  const seen: string[] = [];
  const provider = functionModel({
    id: "fixture",
    respond(request) {
      const text = JSON.stringify(request.messages);
      seen.push(text);
      return `Room ${/Look at room (\d+)/u.exec(text)?.[1] ?? "?"} is clean.`;
    },
  });
  const wiring = createDelegateSocietyWiring();
  wiring.attachMemberBinding({
    runtime: {
      run: async (_agent, input) =>
        ({
          content: String(
            (
              await provider.generate({
                messages: [{ role: "user", content: input.input }],
              } as never)
            ).content,
          ),
          toolResults: [],
        }) as never,
    },
    baseAgent: { id: "omega-chat", name: "Omega", instructions: "", model: "fixture" } as never,
    tools: [],
    sessionId: "s",
    workspaceId: "w",
  });
  const tool = createCooperativeDelegateSocietyTool({ provider, wiring });
  const result = (await tool.execute!(
    {
      task: "Say which rooms of the hotel are clean",
      children: Array.from({ length: 200 }, (_, i) => ({ goal: `Look at room ${i}` })),
    } as unknown as JsonObject,
    {} as ToolExecutionContext,
  )) as JsonObject;
  expect(result["ok"]).toBe(true);
  expect(result["admission"]).toMatchObject({ executedChildCount: 200, concurrency: 16 });
  const answers = String(result["mergedArtifact"]).split("\n---\n");
  expect(answers).toHaveLength(200);
  expect(answers[7]).toBe("[Part 8: Look at room 7]\nRoom 7 is clean.");
  expect(seen).toHaveLength(200);
  expect(seen.every((text) => text.includes("Say which rooms of the hotel are clean"))).toBe(true);
  expect(seen.every((text) => text.includes("You do only your own part of it"))).toBe(true);
  // Not the lists that say 200 times that all is well.
  expect(JSON.stringify(result).length).toBeLessThan(20_000);
}, 60_000);

it("keeps in a long list what did not go well", () => {
  const members = Array.from({ length: 100 }, (_, i) => ({
    subtaskId: `p${i}`,
    status: i === 60 ? "failed" : "succeeded",
  }));
  const long = {
    ok: true,
    completedMemberResults: members,
    admission: { admittedChildCount: 100, admittedChildIds: members.map((one) => one.subtaskId) },
  };
  expect(withoutGoodLists(long)).toEqual({
    ok: true,
    completedMemberResults: [{ subtaskId: "p60", status: "failed" }],
    admission: { admittedChildCount: 100 },
  });
  const short = { completedMemberResults: members.slice(0, 5) };
  expect(withoutGoodLists(short)).toEqual(short);
});

it("names only parts that have answered, and says what they are for only when the call does", () => {
  const input = withWholeParts({ children: [{ goal: "Look at A" }, { goal: "Look at B" }] });
  expect(answersByPart(input, new Map([["part-2", "B is well."]]))).toBe(
    "[Part 2: Look at B]\nB is well.",
  );
  expect(answersByPart(input, new Map())).toBeUndefined();
  expect(answersByPart({ task: "x" }, new Map([["a", "b"]]))).toBeUndefined();
  expect(whatItIsFor({ children: [{ goal: "Look at A" }, { goal: "Look at B" }] })).toBeUndefined();
  expect(whatItIsFor({ task: "Both", children: [{ goal: "A" }, { goal: "B" }] })).toBe("Both");
});

it("recognizes natural multi-agent fan-out phrases and minor typos without false positives", () => {
  for (const phrase of [
    "use 100s of agents to check everything",
    "spin up 100s of thme across inbox and docs",
    "run 100s on this",
    "launch swarms on the repo",
    "run swarmsn to audit our tools",
    "fanout across all services",
    "fan-out to check every module",
    "use dozens of agents to review",
    "dozens of thme in parallel",
    "use many agents to investigate",
    "launch 12 agnets to inspect",
    "spawn a swarm of 8 to compare",
  ]) {
    const intent = detectFanOutIntent(phrase);
    expect(intent?.requested, phrase).toBe(true);
  }
  expect(detectFanOutIntent("100s of thme")?.requestedCount).toBe(100);
  expect(detectFanOutIntent("dozens of agents")?.requestedCount).toBe(12);
  expect(detectFanOutIntent("use 14 agnets")?.requestedCount).toBe(14);

  for (const nonFanOut of [
    "What happened?",
    "build auth module",
    "fix typo in README.md",
    "she swam in the pool yesterday",
    "1990s music trivia",
    "wait 10s before retrying",
    "What is a swarm?",
  ]) {
    expect(detectFanOutIntent(nonFanOut), nonFanOut).toBeUndefined();
  }
});

it("auto-decomposes single-goal or 1-child fan-out calls into >= 4 concrete parallel workstreams", () => {
  const fromTask = autoDecomposeFanOutCall(
    { task: "Use swarmsn to audit superhuman-mail, notion-futureagi, github, and billing" },
    { mcpServers: ["superhuman-mail", "notion-futureagi", "github"] },
  );
  expect(fromTask.autoDecomposed).toBe(true);
  const taskParts = childrenOf(fromTask.call);
  expect(taskParts.length).toBeGreaterThanOrEqual(4);
  expect(new Set(taskParts.map((part) => part["id"])).size).toBe(taskParts.length);
  expect(new Set(taskParts.map((part) => part["goal"])).size).toBe(taskParts.length);

  // 1-child call with fan-out signal only in the user message never collapses to 1 agent.
  const fromSingleChild = autoDecomposeFanOutCall(
    { children: [{ goal: "Audit inbox and documentation" }] },
    {
      userMessage: "use dozens of agents in swarmsn to audit inbox and docs",
      mcpServers: ["superhuman-mail", "notion-futureagi"],
    },
  );
  expect(fromSingleChild.autoDecomposed).toBe(true);
  expect(childrenOf(fromSingleChild.call).length).toBe(12);
  expect(
    childrenOf(fromSingleChild.call).some((part) =>
      String(part["goal"]).includes("superhuman-mail"),
    ),
  ).toBe(true);

  // Concrete enumerated list produces one part per target.
  expect(extractFanOutTargets("fanout audit auth, billing, search, notifications, and checkout")).toEqual([
    "auth",
    "billing",
    "search",
    "notifications",
    "checkout",
  ]);
  const enumerated = autoDecomposeFanOutCall({
    task: "fanout audit auth, billing, search, notifications, and checkout",
  });
  expect(enumerated.autoDecomposed).toBe(true);
  expect(childrenOf(enumerated.call)).toHaveLength(5);

  // Ordinary non-fan-out tasks, calls with >=2 children, and writing calls are untouched.
  expect(autoDecomposeFanOutCall({ task: "build auth module" }).autoDecomposed).toBe(false);
  expect(
    autoDecomposeFanOutCall({
      task: "use swarms",
      children: [{ goal: "A" }, { goal: "B" }],
    }).autoDecomposed,
  ).toBe(false);
  expect(
    autoDecomposeFanOutCall({
      task: "use swarms",
      children: [{ goal: "Write A", files: ["src/a.ts"] }],
    }).autoDecomposed,
  ).toBe(false);

  // Tool description guidance mentions read-only MCP tools and exact receipt reporting.
  expect(theyRead()).toContain("read-only MCP tools");
  expect(manyAgentsInWords()).toContain("admittedAgents");
  expect(manyAgentsInWords()).toContain("activeConcurrency");
  expect(manyAgentsInWords()).toContain("readOnlyMcpTools");
});
