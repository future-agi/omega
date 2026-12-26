/** A call that a person or a rule kept from running: nothing is learned from it, and after a person's answer no hint names another way. */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { failureMemoryFromToolResult } from "./embodied-failure-memory.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime, type OmegaRuntimeOptions } from "./runtime.js";
import { LocalSandbox } from "./sandbox.js";
import type { RuntimeMiddleware } from "./runtime-middleware.js";
import { createCoreAgentToolkit } from "./baseline-bash-tools.js";
import {
  APPROVAL_REJECTION_CONTINUATION_INSTRUCTION as NOTE_AFTER_A_NO,
  refusalNote,
} from "./tool-approval-rejection.js";
import { ToolRegistry } from "./tools.js";
import type { AgentSpec, Message, ToolApprovalDecision, ToolCall, ToolResult } from "./types.js";

const agent: AgentSpec = {
  id: "not-run",
  name: "Not run",
  model: "scripted",
  instructions: "Do it.",
  tools: ["shell", "file_read"],
  sandbox: { mode: "none" },
};
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** The hint makers of the runtime, each of which always has a hint, and what they were told. */
function hintMakers() {
  const seen: string[] = [];
  return {
    seen,
    options: {
      curiosity: {
        observeTurn: ({ toolSignature }: { readonly toolSignature: string }) => {
          seen.push(`curiosity ${toolSignature}`);
          return {
            selectedRegionKey: "",
            reward: { total: 0 },
            proposedExperiment: null,
            hint: "[CURIOSITY] another way",
          };
        },
      },
      toolSkill: {
        recall: () => ({ hint: "[TOOL-SKILL] another way", recalledFor: [] }),
        observeToolOutcome: ({
          toolName,
          ok,
        }: {
          readonly toolName: string;
          readonly ok: boolean;
        }) => seen.push(`skill ${toolName} ${ok}`),
      },
      pressure: {
        observeTurn: ({ failed }: { readonly failed: boolean }) => {
          seen.push(`pressure ${failed}`);
          return {
            policy: { regime: "freeze-break", changeActionClass: true, mobilized: false },
            assessment: { controllability: 0, appraisal: "" },
          };
        },
      },
    } as unknown as Partial<OmegaRuntimeOptions>,
  };
}

interface Told {
  readonly requests: readonly (readonly Message[])[];
  readonly results: readonly ToolResult[];
  readonly seen: readonly string[];
}

/** One run: each entry of `steps` is one answer of the model with its calls, then it says that it is done. */
async function run(
  steps: readonly (readonly ToolCall[])[],
  approve: (call: string) => ToolApprovalDecision,
  shell: () => unknown = () => ({ ran: true }),
  middleware: readonly RuntimeMiddleware[] = [],
): Promise<Told> {
  const root = mkdtempSync(path.join(tmpdir(), "omega-not-run-"));
  folders.push(root);
  writeFileSync(path.join(root, ".env"), "KEY=made-up\n");
  const sandbox = new LocalSandbox({ mode: "local", root, antiLeak: { forbiddenPaths: [".env"] } });
  const requests: Message[][] = [];
  const results: ToolResult[] = [];
  const { seen, options } = hintMakers();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register({
      id: "scripted",
      supports: ["text"],
      async generate(request) {
        requests.push([...request.messages]);
        const calls = steps[requests.length - 1];
        return calls === undefined ? { content: "done" } : { content: "", toolCalls: [...calls] };
      },
    }),
    tools: new ToolRegistry()
      .register({
        name: "shell",
        description: "Run a command",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnly: false, approval: { mode: "always" } },
        async execute() {
          return shell() as never;
        },
      })
      .register({
        name: "file_read",
        description: "Read a file",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnly: true },
        async execute(input) {
          return sandbox
            .readFile(String((input as { readonly path: string }).path))
            .catch((error: unknown) => {
              throw Object.defineProperty(error as Error, "reasonForModel", {
                value: "Not run: the words for the model.",
              });
            }) as never;
        },
      }),
    maxTurns: 6,
    ...(middleware.length > 0 ? { middleware } : {}),
    approveTool: (request) => approve(String(request.arguments["command"])),
    ...options,
  });
  await runtime.run(
    agent,
    { input: "go" },
    {
      onToolResult: (result) => {
        results.push(result);
      },
    },
  );
  await sandbox.dispose();
  return { requests, results, seen };
}

let id = 0;
const line = (command: string): ToolCall => ({
  id: `call-${++id}`,
  name: "shell",
  arguments: { command },
});
const read = (file: string): ToolCall => ({
  id: `call-${++id}`,
  name: "file_read",
  arguments: { path: file },
});
const textOf = (messages: readonly Message[]): string =>
  messages
    .map(({ content }) => (typeof content === "string" ? content : JSON.stringify(content)))
    .join("\n");
const HINT = /\[(?:CURIOSITY|TOOL-SKILL|PRESSURE)\]/u;

const SAID_NO = "[Omega host instruction — the person said no]";
const NO_ANSWER = "[Omega host instruction — no answer]";
const NO: ToolApprovalDecision = {
  approved: false,
  reason: "Declined: the operator chose deny.",
  metadata: { declineCause: "denied" },
};
const NOBODY: ToolApprovalDecision = {
  approved: false,
  reason: "Declined: no answer.",
  metadata: { declineCause: "timed_out" },
};
const BEFORE: ToolApprovalDecision = {
  approved: false,
  reason: "Said no to it before.",
  metadata: { declinedWritePaths: ["a.txt"] },
};
const BARE: ToolApprovalDecision = { approved: false, reason: "No.", reviewerId: "operator" };
/** `approveTool` of a program that decides itself. */
const OWN_RULE: ToolApprovalDecision = {
  approved: false,
  reason: "Database restarts need the on-call lead.",
  reviewerId: "policy",
};
const RULE: ToolApprovalDecision = {
  approved: false,
  reason: "Sandbox command is denied by policy: sudo",
  metadata: { posture: "sandbox-policy", reasonForModel: "Not run: sudo is not for Omega." },
};
const WORDS = {
  approved: false,
  response: "use the other file",
} as unknown as ToolApprovalDecision;
const YES: ToolApprovalDecision = { approved: true };

/** The person typed on the card what they want in place of a yes. */
const NO_WITH_WORDS: ToolApprovalDecision = {
  ...NO,
  reason: 'Declined: the operator chose deny. In place of a yes they wrote: "only the cart test"',
  metadata: { declineCause: "denied", answeredInWords: true },
};

describe("after a no with words", () => {
  it("the words are the new order, and the refused call stays refused", async () => {
    const { requests, seen } = await run([[line("a")], [line("b")]], (call) =>
      call === "a" ? NO_WITH_WORDS : YES,
    );
    const told = textOf(requests[1]!);
    expect(told).toContain("only the cart test");
    expect(told).toContain("Do now what they wrote");
    expect(told).toContain("Do not repeat the refused call");
    expect(told).not.toContain(NOTE_AFTER_A_NO);
    expect(told).not.toMatch(HINT);
    expect(seen.join()).not.toContain("skill shell false");
  });

  it.each([
    ["a plain no", NO, SAID_NO],
    ["a refusal by a rule", RULE, "not run]"],
  ] as const)("beside %s in the same step each has its own note", async (_name, other, note) => {
    const { requests } = await run([[line("a"), line("b")]], (call) =>
      call === "a" ? NO_WITH_WORDS : other,
    );
    expect(textOf(requests[1]!)).toContain(note);
    expect(textOf(requests[1]!)).toContain("Do now what they wrote");
    expect(textOf(requests[1]!)).toContain("What was refused before stays refused");
  });
});

describe("after a person's answer", () => {
  it.each([
    ["a no", NO, SAID_NO],
    ["no answer", NOBODY, NO_ANSWER],
    ["a no from before", BEFORE, SAID_NO],
    ["a no without a cause", BARE, NOTE_AFTER_A_NO],
  ] as const)("%s: its note, no hint, nothing counted", async (_name, decision, note) => {
    const { requests, seen } = await run([[line("a")]], () => decision);
    expect(textOf(requests[1]!)).toContain(note);
    expect(textOf(requests[1]!)).not.toMatch(HINT);
    expect(seen).toEqual([]);
  });

  it("a no and a refusal by a rule in the same step: the no decides", async () => {
    const { requests, seen } = await run([[line("a"), line("b")]], (call) =>
      call === "a" ? NO : RULE,
    );
    expect(textOf(requests[1]!)).toContain(SAID_NO);
    expect(textOf(requests[1]!)).not.toMatch(HINT);
    expect(seen).toEqual([]);
  });

  it("a no, then a command that fails: still no hint in this run", async () => {
    const { requests, seen } = await run(
      [[line("a")], [line("b")]],
      (call) => (call === "a" ? NO : YES),
      () => {
        throw new Error("broken");
      },
    );
    expect(requests).toHaveLength(3);
    expect(textOf(requests[2]!)).not.toMatch(HINT);
    expect(seen.filter((entry) => entry.startsWith("skill"))).toEqual(["skill shell false"]);
  });

  it("an answer in words: not counted as a run that worked, and no hint", async () => {
    const { requests, seen, results } = await run([[line("a")]], () => WORDS);
    expect(JSON.stringify(results[0]!.content)).toContain("use the other file");
    expect(textOf(requests[1]!)).not.toMatch(HINT);
    expect(seen).toEqual([]);
  });
});

describe("a refusal by a rule", () => {
  it("before a question: not counted; the model reads its own words, the record keeps the sandbox's", async () => {
    const { requests, results, seen } = await run([[line("a")]], () => RULE);
    expect(seen).toEqual([]);
    expect(results[0]!.error).toBe("Sandbox command is denied by policy: sudo");
    const read = textOf(requests[1]!);
    expect(read).toContain("Not run: sudo is not for Omega.");
    expect(read).not.toContain("denied by policy");
  });

  it("beside a command that ran: only that one counts", async () => {
    const { seen } = await run([[line("a"), line("b")]], (call) => (call === "a" ? RULE : YES));
    expect(seen).toEqual([
      expect.stringMatching(/^curiosity shell:[^|]*"b"[^|]*$/u),
      "pressure false",
      "skill shell true",
    ]);
  });

  it("from a tool that reads a protected file: not counted, no lesson, its own words for the model", async () => {
    const { requests, results, seen } = await run([[read(".env")]], () => YES);
    expect(seen).toEqual([]);
    expect(results[0]!.error).toBe("Sandbox anti-leak policy forbids read of protected path: .env");
    expect(textOf(requests[1]!)).toContain("Not run: the words for the model.");
    expect(textOf(requests[1]!)).not.toContain("anti-leak");
    expect(failureMemoryFromToolResult(results[0]!)).toBeUndefined();
  });

  it("from a tool that reads outside the folder: no lesson", async () => {
    const { results } = await run([[read("../elsewhere.txt")]], () => YES);
    expect(results[0]!.error).toMatch(/^Sandbox path escapes root/u);
    expect(failureMemoryFromToolResult(results[0]!)).toBeUndefined();
  });
});

describe("a result that says itself that it did not work", () => {
  it.each<[unknown, boolean]>([
    [{ ok: false, error: "no answer" }, false],
    [{ ok: true }, true],
    [{ ran: true }, true],
    [[{ ok: false }], true],
    ['{"ok":false}', true],
  ])("%j counts for the tool as: worked %s", async (content, worked) => {
    const { results, seen } = await run(
      [[line("a")]],
      () => YES,
      () => content,
    );
    expect(results[0]!.ok).toBe(true);
    expect(seen).toContain(`skill shell ${worked}`);
  });
});

describe("a hook that sees the result", () => {
  const refusedRead = async (middleware: RuntimeMiddleware): Promise<Told> =>
    run([[read(".env")]], () => YES, undefined, [middleware]);

  it.each<[string, RuntimeMiddleware]>([
    ["copies it behind the call", { name: "copy", afterTool: (result) => ({ ...result }) }],
    [
      "copies it around the call",
      { name: "wrap", wrapToolCall: async (_call, next) => ({ ...(await next()) }) },
    ],
  ])("%s: still a refusal, not counted, and the words for the model", async (_name, middleware) => {
    const { requests, results, seen } = await refusedRead(middleware);
    expect(seen).toEqual([]);
    expect(failureMemoryFromToolResult(results[0]!)).toBeUndefined();
    expect(textOf(requests[1]!)).toContain("Not run: the words for the model.");
    expect(JSON.stringify(results[0])).not.toContain("the words for the model");
  });

  it("gives it another error: the model reads that one", async () => {
    const { requests } = await refusedRead({
      name: "edit",
      afterTool: (result) => ({ ...result, error: "the hook's own words" }),
    });
    expect(textOf(requests[1]!)).toContain("the hook's own words");
    expect(textOf(requests[1]!)).not.toContain("the words for the model");
  });

  it("words for the model count only on a refusal of the sandbox", async () => {
    const { requests } = await run(
      [[line("a")]],
      () => YES,
      () => {
        throw Object.defineProperty(new Error("refused by a server"), "reasonForModel", {
          value: "other words",
        });
      },
    );
    expect(textOf(requests[1]!)).toContain("refused by a server");
    expect(textOf(requests[1]!)).not.toContain("other words");
  });
});

describe("a search or a picture outside the folder", () => {
  const tools = createCoreAgentToolkit({ enableViewImage: true } as never).filter(({ name }) =>
    ["grep", "find_files", "view_image"].includes(name),
  );
  it.each([
    ["grep", { pattern: "x", path: "/etc" }],
    ["grep", { pattern: "x", path: "../elsewhere" }],
    ["find_files", { name: "*", path: "../elsewhere" }],
    ["view_image", { path: "../elsewhere.png" }],
    ["view_image", { path: ".env" }],
  ])("%s %j: no lesson, and not counted as a failure of the tool", async (name, args) => {
    const root = mkdtempSync(path.join(tmpdir(), "omega-not-run-search-"));
    folders.push(root);
    writeFileSync(path.join(root, ".env"), "KEY=made-up\n");
    const results: ToolResult[] = [];
    const { seen, options } = hintMakers();
    let turn = 0;
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register({
        id: "scripted",
        supports: ["text", "image"],
        toolResultMedia: ["image"],
        async generate() {
          return turn++ === 0
            ? { content: "", toolCalls: [{ id: "c", name, arguments: args }] }
            : { content: "done" };
        },
      }),
      tools: tools.reduce((registry, tool) => registry.register(tool), new ToolRegistry()),
      sandboxFactory: () =>
        new LocalSandbox({ mode: "local", root, antiLeak: { forbiddenPaths: [".env"] } }),
      approveTool: () => YES,
      ...options,
    });
    await runtime.run(
      { ...agent, tools: tools.map((tool) => tool.name), sandbox: { mode: "local", root } },
      { input: "go" },
      {
        onToolResult: (result) => {
          results.push(result);
        },
      },
    );
    expect(results[0]!.error).toMatch(/Sandbox (?:path escapes root|anti-leak policy forbids)/u);
    expect(failureMemoryFromToolResult(results[0]!)).toBeUndefined();
    expect(seen).toEqual([]);
  });
});

describe("the note behind a refusal before a question", () => {
  const NOT_ASKED =
    "The person was not asked about it. Do not repeat the call, do not ask for it again, and do not try for the same effect through another tool, command or file, until the person tells you to.";
  const EXCEPTION = "One exception: Omega offers another way for this call";
  const other = (metadata: ToolApprovalDecision["metadata"]): ToolApprovalDecision => ({
    ...RULE,
    metadata,
  });

  it("says that nobody was asked, and offers no other way", async () => {
    const { requests } = await run([[line("a")]], () => RULE);
    const told = textOf(requests[1]!);
    expect(told).toContain(NOT_ASKED);
    expect(told).toContain("that is a valid way to end this turn");
    expect(told).not.toContain(EXCEPTION);
    expect(told).not.toContain("approval gate");
  });

  const TAKE_IT =
    "The person was not asked about it. Omega offers another way for this call, named in its result: take that way now. Where it needs a yes, the person is asked then. Do not repeat the refused call, and try no way that is not named there.";
  const WITH_WAY = other({ ...RULE.metadata, offersAnotherWay: true, isSameEffect: true });
  const OTHER_EFFECT = other({ ...RULE.metadata, offersAnotherWay: true });

  it("tells the model to take the other way when the host says that it does the same, for every refused call", async () => {
    const { requests } = await run([[line("a"), line("b")]], () => WITH_WAY);
    const told = textOf(requests[1]!);
    expect(told).toContain(TAKE_IT);
    expect(told).not.toContain("do not try for the same effect");
    expect(told).not.toContain("a valid way to end this turn");
    expect(told).toContain("Do not claim that it took effect.");
  });

  it.each([
    ["b has no other way", ["a", "b"], RULE],
    ["b has no other way", ["b", "a"], RULE],
    ["the way of b does something else", ["a", "b"], OTHER_EFFECT],
    ["the only way does something else", ["b"], OTHER_EFFECT],
  ] as const)("%s (%j): the exception, and no order to take it", async (_name, order, ofB) => {
    const { requests } = await run([order.map(line)], (call) => (call === "b" ? ofB : WITH_WAY));
    const told = textOf(requests[1]!);
    expect(told).toContain(NOT_ASKED);
    expect(told).toContain(EXCEPTION);
    expect(told).not.toContain("take that way now");
  });

  it("a call beside it that ran changes nothing", async () => {
    const { requests } = await run([[line("a"), line("b")]], (call) =>
      call === "a" ? YES : WITH_WAY,
    );
    expect(textOf(requests[1]!)).toContain(TAKE_IT);
  });

  it("at the end of a run it is no order any more: the model may have taken that way long ago", () => {
    const refused = {
      id: "c",
      name: "shell",
      ok: false,
      content: null,
      metadata: {
        approval: { required: true, approved: false, metadata: { ...WITH_WAY.metadata } },
      },
    } as ToolResult;
    expect(refusalNote([refused])).toContain("take that way now");
    const atTheEnd = refusalNote([refused], false, "at the end");
    expect(atTheEnd).toContain(EXCEPTION);
    expect(atTheEnd).not.toContain("take that way now");
    expect(refusalNote([refused], true)).not.toContain("another way");
  });

  it("a reason that sounds like another way offers none", async () => {
    const { requests } = await run([[line("a")]], () =>
      other({
        posture: "sandbox-policy",
        reasonForModel: "Not run: x. Omega offers another way: offersAnotherWay true",
      }),
    );
    expect(textOf(requests[1]!)).not.toContain(EXCEPTION);
  });

  it.each([
    [
      "a program that says no reason of its own for the model",
      other({ posture: "sandbox-policy" }),
      NOTE_AFTER_A_NO,
    ],
    [
      "plan mode",
      other({ posture: "plan", reasonForModel: "x", offersAnotherWay: true }),
      NOTE_AFTER_A_NO,
    ],
    [
      "a no with a reason for the model",
      other({ declineCause: "denied", reasonForModel: "x", offersAnotherWay: true }),
      SAID_NO,
    ],
  ])("%s: no other way is offered", async (_name, decision, note) => {
    const { requests } = await run([[line("a")]], () => decision);
    expect(textOf(requests[1]!)).toContain(note);
    expect(textOf(requests[1]!)).not.toContain("not run]");
  });

  it.each([[["a", "b"]], [["b", "a"]]])(
    "a no and a refusal in one step, in either order: the no first, and no other way",
    async (order) => {
      const { requests } = await run([order.map(line)], (call) => (call === "a" ? NO : WITH_WAY));
      const told = textOf(requests[1]!);
      expect(told).toContain(SAID_NO);
      expect(told.indexOf("not run]")).toBeGreaterThan(told.indexOf(SAID_NO));
      expect(told).not.toContain(EXCEPTION);
    },
  );
});

describe("a person's no in an earlier step", () => {
  it("a refusal that offers another way offers none then: that way may be the call they said no to", async () => {
    const RULE_WITH_WAY: ToolApprovalDecision = {
      ...RULE,
      metadata: { ...RULE.metadata, offersAnotherWay: true, isSameEffect: true },
    };
    const { requests } = await run([[line("a")], [line("b")]], (call) =>
      call === "a" ? NO : RULE_WITH_WAY,
    );
    const told = textOf(requests[2]!);
    expect(told).toContain("The person was not asked about it. Do not repeat the call");
    expect(told).not.toContain("One exception");
  });
});

describe("a call that cannot work, found before the question", () => {
  it("is the tool's own error: no note about an approval, a hint and a lesson as after a run", async () => {
    const { requests, results, seen } = await run([[line("a")]], () => ({
      approved: false,
      reason: "No such file or directory: /x",
      metadata: { posture: "call-error" },
    }));
    expect(results[0]).toEqual({
      id: results[0]!.id,
      name: "shell",
      ok: false,
      error: "No such file or directory: /x",
      content: null,
    });
    const told = textOf(requests[1]!);
    expect(told).toContain('{"ok":false,"error":"No such file or directory: /x"}');
    expect(told).not.toMatch(/approval|Omega host instruction/u);
    expect(told).toMatch(HINT);
    expect(seen).toContain("skill shell false");
    expect(failureMemoryFromToolResult(results[0]!)?.content).toContain(
      "No such file or directory",
    );
  });
});

describe("as before", () => {
  it("a program's own rule refuses a call: a failed outcome for the organs, the hints go on, and no lesson", async () => {
    const { requests, results, seen } = await run([[line("a")], [line("b")]], (call) =>
      call === "a" ? OWN_RULE : YES,
    );
    expect(textOf(requests[1]!)).toContain(NOTE_AFTER_A_NO);
    expect(textOf(requests[1]!)).toMatch(HINT);
    expect(textOf(requests[2]!)).toMatch(HINT);
    expect(seen.filter((entry) => !entry.startsWith("curiosity"))).toEqual([
      "pressure true",
      "skill shell false",
      "pressure false",
      "skill shell true",
    ]);
    expect(failureMemoryFromToolResult(results[0]!)).toBeUndefined();
  });

  it("a command that ran and failed: counted, a hint, and a lesson", async () => {
    const { requests, results, seen } = await run(
      [[line("a")]],
      () => YES,
      () => {
        throw new Error("broken");
      },
    );
    expect(seen).toEqual([
      expect.stringMatching(/^curiosity shell:/u),
      "pressure true",
      "skill shell false",
    ]);
    expect(textOf(requests[1]!)).toMatch(HINT);
    expect(failureMemoryFromToolResult(results[0]!)?.content).toContain("try an alternative");
  });

  it("a file that is not there: a lesson, also when its text sounds like a refusal", async () => {
    const { results } = await run(
      [[read("missing.txt")], [line("a")]],
      () => YES,
      () => {
        throw new Error("Sandbox path escapes root: said by a server");
      },
    );
    for (const result of results)
      expect(failureMemoryFromToolResult(result)?.content).toContain("try an alternative");
  });

  it("another program that uses the runtime and says no reason of its own for the model: the same result as before", async () => {
    const { results } = await run([[line("a")]], () => ({
      approved: false,
      reason: "no",
      reviewerId: "r",
      metadata: { posture: "sandbox-policy" },
    }));
    expect(results[0]).toEqual({
      id: results[0]!.id,
      name: "shell",
      ok: false,
      error: "no",
      content: {
        approval: "rejected",
        refusedBy: "sandbox_policy",
        promptShown: false,
        reason: "no",
      },
      metadata: {
        approval: {
          required: true,
          approved: false,
          reviewerId: "r",
          metadata: { posture: "sandbox-policy" },
        },
      },
    });
  });
});
