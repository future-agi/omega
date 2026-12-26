import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { functionModel } from "@omega/core/testing";
import {
  LocalSandbox,
  modelContextWindow,
  withBuiltInToolIdentity,
  type JsonObject,
  type ToolDefinition,
  type ToolExecutionContext,
} from "@omega/core";
import { expect, it } from "vitest";
import {
  createCooperativeDelegateSocietyTool,
  createDelegateSocietyWiring,
  timeForParts,
  widthForParts,
} from "./delegate-society-wiring.js";
import { longestWait } from "./delegate-parts.js";
import { helpersOnlyRead, type SocietyMemberCopyTools } from "../society/tool-member-runner.js";

/** As a real model named them: one kind of work, "write" in each goal and the same words in each scope. */
const partFor = (name: string, role: string) => ({
  id: name,
  goal: `Research the laptop ${name}, and write a short summary of its price and weight.`,
  role,
  independent: true,
  scope: [name, "reputable current reviews"],
  successCriterion: `exactly "${name}"`,
});

it.each([
  ["explore"],
  // Its helpers hold the same tools, and none of them changes anything.
  ["implement"],
])(
  "puts five agents to work at the same time when the model names five parts of the kind %s",
  async (role) => {
    let now = 0;
    let most = 0;
    const provider = functionModel({
      id: "fixture",
      async respond() {
        now += 1;
        most = Math.max(most, now);
        await new Promise((done) => setTimeout(done, 30));
        now -= 1;
        return "The laptop weighs 1.2 kg.";
      },
    });
    const wiring = createDelegateSocietyWiring();
    const helpers = new Set<string>();
    wiring.attachSocietyStreamSink((event) => {
      if (event.kind === "agent.task.delegated") helpers.add(String(event.metadata?.["memberId"]));
    });
    const tool = createCooperativeDelegateSocietyTool({ provider, wiring });
    const names = ["Air", "XPS", "Carbon", "Spectre", "Zenbook"];
    const output = (await tool.execute!(
      {
        task: "Compare these five laptops: Air, XPS, Carbon, Spectre and Zenbook",
        children: names.map((name) => partFor(name, role)),
      } as unknown as JsonObject,
      {} as ToolExecutionContext,
    )) as JsonObject;
    expect(output["admission"]).toMatchObject({ concurrency: 5, admittedChildCount: 5 });
    // Five rows on the board.
    expect(helpers.size).toBe(5);
    expect(most).toBe(5);
  },
);

it("seats a team that the model gave roles without asking it who takes which", async () => {
  const asked: string[] = [];
  const provider = functionModel({
    id: "fixture",
    respond(request) {
      asked.push(JSON.stringify(request.messages));
      return "Done.";
    },
  });
  const helpers = new Set<string>();
  const wiring = createDelegateSocietyWiring();
  wiring.attachSocietyStreamSink((event) => {
    if (event.kind === "agent.task.delegated") helpers.add(String(event.metadata?.["memberId"]));
  });
  const tool = createCooperativeDelegateSocietyTool({ provider, wiring });
  const roles = ["Air", "XPS", "Carbon", "Spectre", "Zenbook"].map((name) => `${name} specialist`);
  await tool.execute!(
    {
      task: "Compare these five laptops for me and say which is best",
      roles,
    } as unknown as JsonObject,
    {} as ToolExecutionContext,
  );
  expect(helpers.size).toBeGreaterThan(1);
  expect(asked.filter((text) => text.includes("CANDIDATE:"))).toEqual([]);
});

it("takes the parts for the task when the model leaves the task out", async () => {
  const tool = createCooperativeDelegateSocietyTool({
    provider: functionModel({ id: "fixture", respond: () => "Done." }),
  });
  expect(tool.inputSchema["required"]).not.toContain("task");
  const call = async (input: unknown): Promise<JsonObject> =>
    (await tool.execute!(input as JsonObject, {} as ToolExecutionContext)) as JsonObject;
  const children = ["Air", "XPS"].map((name) => partFor(name, "explore"));
  expect((await call({ children }))["admission"]).toMatchObject({ executedChildCount: 2 });
  // A short task beside named parts is no small talk.
  expect((await call({ task: "Hi there", children }))["admission"]).toMatchObject({
    executedChildCount: 2,
  });
  expect(await call({ task: "Hi there" })).toMatchObject({
    ok: false,
    error: expect.stringContaining("conversational turn"),
  });
  expect(await call({})).toMatchObject({
    ok: false,
    message: expect.stringContaining("'task' is required"),
  });
});

it("keeps the usual width when the chat has a limit of money", async () => {
  const wiring = createDelegateSocietyWiring();
  const provider = functionModel({ id: "fixture", respond: () => "Done." });
  const tool = createCooperativeDelegateSocietyTool({ provider, wiring });
  const width = async (): Promise<unknown> => {
    const children = ["a1", "b2", "c3", "d4", "e5", "f6"].map((name) => partFor(name, "explore"));
    const output = (await tool.execute!(
      { task: "Compare these six laptops for me", children } as unknown as JsonObject,
      {} as ToolExecutionContext,
    )) as JsonObject;
    return (output["admission"] as JsonObject)["concurrency"];
  };
  expect(await width()).toBe(6);
  wiring.attachMoneyLimit(() => true);
  expect(await width()).toBe(4);
});

it("knows from the tools that a helper really holds whether it only reads", () => {
  const tool = (name: string, readOnly: boolean): ToolDefinition =>
    ({
      name,
      description: name,
      inputSchema: { type: "object" },
      annotations: withBuiltInToolIdentity(name, {
        readOnly,
        provenance: { kind: "local", source: "@omega/core" },
      }),
      execute: () => null,
    }) as unknown as ToolDefinition;
  const [reads, writes, team] = [
    tool("file_read", true),
    tool("file_write", false),
    tool("delegate_to_society", false),
  ];
  // A tool that writes is not handed on to a helper.
  expect(helpersOnlyRead({ tools: [reads, writes] })).toBe(true);
  expect(helpersOnlyRead({ tools: [reads], nesting: { tools: [team], depth: 2 } })).toBe(true);
  // With a copy of the folder it writes there.
  expect(helpersOnlyRead({ tools: [reads], memberCopies: {} as SocietyMemberCopyTools })).toBe(
    false,
  );
});

it("gives every named part its place up to the ceiling, and keeps a width that was set", () => {
  expect(widthForParts(0, false, {})).toBe(4);
  expect(widthForParts(5, false, {})).toBe(5);
  expect(widthForParts(80, false, {})).toBe(32);
  expect(widthForParts(5, false, { OMEGA_SOCIETY_FAN_OUT_CONCURRENCY: "2" })).toBe(2);
  // With --max-budget-usd: every call under way can go over the limit.
  expect(widthForParts(80, true, {})).toBe(4);
});

it("hands over the work of a hundred helpers with a page each in what the model can read, and keeps all of it in a file", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "omega-hundred-"));
  try {
    const provider = functionModel({
      id: "fixture",
      respond(request) {
        const shop =
          /exactly \\*"(shop \d+)\\*"/u.exec(JSON.stringify(request.messages))?.[1] ?? "";
        return Array.from(
          { length: 60 },
          (_, line) => `${shop}, line ${line}: ${"open from nine to five; ".repeat(4)}`,
        ).join("\n");
      },
    });
    const tool = createCooperativeDelegateSocietyTool({
      provider,
      wiring: createDelegateSocietyWiring(),
    });
    const shops = Array.from({ length: 100 }, (_, i) => `shop ${i}`);
    const output = (await tool.execute!(
      {
        task: "Find the opening hours of all shops",
        children: shops
          .map((shop) => partFor(shop, "explore"))
          .map((one) => ({ ...one, id: one.id.replace(" ", "-") })),
      } as unknown as JsonObject,
      { sandbox: new LocalSandbox({ mode: "local", root }) } as unknown as ToolExecutionContext,
    )) as JsonObject;
    expect(output["admission"]).toMatchObject({ executedChildCount: 100 });
    // The other three quarters of the window stay for the chat itself.
    expect(Buffer.byteLength(JSON.stringify(output))).toBeLessThan(
      Math.min(200_000, modelContextWindow(provider).tokens) * 1.05,
    );
    const answer = String(output["mergedArtifact"]);
    const file = /stand whole in (\S+): read there/u.exec(answer)![1]!;
    const whole = readFileSync(path.join(root, file), "utf8");
    for (const shop of shops) {
      expect(answer).toContain(`${shop}, line 0:`);
      expect(whole).toContain(`${shop}, line 59:`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 60_000);

it("gives a team whose parts work in rounds the time for every round", () => {
  const limits = { maxWallClockMs: 60, perSubtaskMs: 20 };
  expect(timeForParts(limits, 3)).toEqual(limits);
  expect(timeForParts(limits, 4)).toEqual({ maxWallClockMs: 80, perSubtaskMs: 20 });
  expect(timeForParts(undefined, 4)).toBeUndefined();
  const line = Array.from({ length: 3_000 }, (_, i) => ({
    id: `p${i}`,
    dependsOn: i === 0 ? [] : [`p${i - 1}`],
  }));
  expect(longestWait({ children: line })).toBe(3_000);
  const wide = [
    { id: "a" },
    { id: "b", dependsOn: ["a", "gone"] },
    { id: "c", dependsOn: ["a"] },
    { id: "d", dependsOn: ["b", "c"] },
  ];
  expect(longestWait({ children: wide })).toBe(3);
  expect(
    longestWait({
      children: [
        { id: "x", dependsOn: ["y"] },
        { id: "y", dependsOn: ["x"] },
      ],
    }),
  ).toBe(0);
  expect(longestWait({ task: "one" })).toBe(0);
});

it("says in plain words that one call names too many parts", async () => {
  const tool = createCooperativeDelegateSocietyTool({
    provider: functionModel({ id: "fixture", respond: () => "Done." }),
  });
  const children = Array.from({ length: 10_001 }, (_, i) => partFor(`shop-${i}`, "explore"));
  expect(
    await tool.execute!({ children } as unknown as JsonObject, {} as ToolExecutionContext),
  ).toEqual({
    ok: false,
    error:
      "One team takes up to 10,000 parts, and this call names 10,001. Give each team a share of them, one team after the other.",
  });
});
